import Foundation
import CryptoKit

struct DiaryEntry: Codable, Identifiable {
    let day,body:String
    var body_en:String?
    var photos:[String]?
    var generated_by:String?
    var reviewed_by:String?
    var id:String {day}
}
struct SavedLibrary: Codable {
    let profile:Profile
    let receipts:[Receipt]
    let certificates:[Certificate]
}

// Actor isolation serializes index writes and file eviction off the main actor.
// Account IDs never come from a cached profile. The Keychain session selects the directory.
actor OfflineLibrary {
    typealias Downloader = @Sendable (URL) async throws -> URL
    private let root:URL
    private let limit:Int
    private let fetch:Downloader
    private var owner:String?
    private var generation=0
    private var pending=Set<String>()
    private var approved=Set<String>()
    private var legacyRoot: URL?
    private let fm=FileManager.default
    init(root:URL=FileManager.default.urls(for:.cachesDirectory,in:.userDomainMask)[0].appendingPathComponent("GrowingHomeLibrary-v2"),byteLimit:Int=64*1024*1024,fetch:@escaping Downloader=OfflineLibrary.download) {
        self.root=root;self.limit=byteLimit;self.fetch=fetch
        if root.lastPathComponent == "GrowingHomeLibrary-v2" {
            legacyRoot = root.deletingLastPathComponent().appendingPathComponent("GrowingHomeLibrary-v1")
        }
    }
    static let download:Downloader={ url in
        let (file,response)=try await URLSession.shared.download(from:url)
        guard let http=response as? HTTPURLResponse,http.statusCode==200 else{try? FileManager.default.removeItem(at:file);throw URLError(.badServerResponse)}
        return file
    }
    private func key(_ s:String)->String{SHA256.hash(data:Data(s.utf8)).map{String(format:"%02x",$0)}.joined()}
    private func directory(_ id:String)->URL{root.appendingPathComponent(key(id),isDirectory:true)}
    private func prepare(_ dir:URL)throws{
        try fm.createDirectory(at:dir,withIntermediateDirectories:true)
        #if os(iOS)
        try fm.setAttributes([.protectionKey:FileProtectionType.completeUntilFirstUserAuthentication],ofItemAtPath:dir.path)
        #endif
    }
    private func write<T:Encodable>(_ value:T,_ file:URL)throws{
        try prepare(file.deletingLastPathComponent())
        try JSONEncoder().encode(value).write(to:file,options:.atomic)
    }
    // Older MP4s can include private evidence and names burned into the frames.
    // Keep the active account's certificates and public text, never the v1
    // receipt index, signed URLs or media. A failed deletion cannot grant access.
    private func migrate(_ id: String?) {
        guard let old = legacyRoot else { return }
        legacyRoot = nil
        guard fm.fileExists(atPath: old.path) else { return }
        defer { try? fm.removeItem(at: old) }
        if let files = try? fm.contentsOfDirectory(at: old, includingPropertiesForKeys: nil) {
            try? prepare(root)
            for file in files {
                let name = file.lastPathComponent
                guard name == "home.json" || name.range(of: "^diary-[a-f0-9]{64}[.]json$", options: .regularExpression) != nil else { continue }
                try? fm.copyItem(at: file, to: root.appendingPathComponent(name))
            }
        }
        guard let id else { return }
        let target = directory(id).appendingPathComponent("library.json")
        let source = old.appendingPathComponent(key(id)).appendingPathComponent("library.json")
        guard !fm.fileExists(atPath: target.path),
              let data = try? Data(contentsOf: source),
              let saved = try? JSONDecoder().decode(SavedLibrary.self, from: data),
              saved.profile.id == id else { return }
        let certificates = saved.certificates.map { var record = $0; record.photo = nil; return record }
        try? write(SavedLibrary(profile: saved.profile, receipts: [], certificates: certificates), target)
    }
    func activate(_ id:String?) {
        migrate(id)
        if owner != id {
            generation += 1; pending.removeAll(); approved.removeAll()
            if let old=owner { try? fm.removeItem(at:directory(old)) }
            owner=id
            if let id, let saved=load(id) {
                approved=Set(saved.receipts.map { file($0, owner:id).lastPathComponent })
            }
        }
    }
    func home()->Home?{try? JSONDecoder().decode(Home.self,from:Data(contentsOf:root.appendingPathComponent("home.json")))}
    func saveHome(_ home:Home){try? write(home,root.appendingPathComponent("home.json"))}
    func load(_ id:String)->SavedLibrary? {
        guard owner==id,let value=try? JSONDecoder().decode(SavedLibrary.self,from:Data(contentsOf:directory(id).appendingPathComponent("library.json"))),value.profile.id==id else{return nil}
        return SavedLibrary(profile:value.profile,receipts:value.receipts.filter(\.isCompanionReceipt),certificates:value.certificates)
    }
    func save(_ profile:Profile,_ receipts:[Receipt],_ certificates:[Certificate]){
        guard owner == profile.id else { return }
        let eligible = receipts.filter(\.isCompanionReceipt)
        let next = Set(eligible.map { file($0, owner:profile.id).lastPathComponent })
        if !approved.isSubset(of:next) { generation += 1; pending.removeAll() }
        approved = next
        // Remove revoked or downgraded videos before publishing the new index.
        let media = directory(profile.id).appendingPathComponent("media")
        if let files = try? fm.contentsOfDirectory(at:media,includingPropertiesForKeys:nil) {
            for f in files where f.lastPathComponent.hasPrefix("receipt-") && !next.contains(f.lastPathComponent) {
                try? fm.removeItem(at:f)
            }
        }
        let safe=eligible.prefix(100).map { Receipt(id:$0.id,kind:$0.kind,pet:$0.pet,sponsors:[],media:[:],participants:$0.participants,aquatic:$0.aquatic) }
        let index=directory(profile.id).appendingPathComponent("library.json")
        do {
            try write(SavedLibrary(profile:profile,receipts:safe,certificates:certificates.map{var saved=$0;saved.photo=nil;return saved}), index)
        } catch { try? fm.removeItem(at:index) }
    }
    func diary(pet:String)->[DiaryEntry]{(try? JSONDecoder().decode([DiaryEntry].self,from:Data(contentsOf:root.appendingPathComponent("diary-"+key(pet)+".json")))) ?? []}
    func saveDiary(pet:String,entries:[DiaryEntry]){try? write(Array(entries.prefix(30)),root.appendingPathComponent("diary-"+key(pet)+".json"))}
    private func file(_ receipt:Receipt,owner:String)->URL{
        let prefix = receipt.kind == "image" ? "certificate-" : "receipt-"
        let name = prefix + key(receipt.pet + "/" + receipt.id) + (receipt.kind == "video" ? ".mp4" : ".png")
        return directory(owner).appendingPathComponent("media",isDirectory:true).appendingPathComponent(name)
    }
    private func allowed(_ receipt:Receipt, owner id:String) -> Bool {
        guard owner == id else { return false }
        if receipt.kind == "image" { return receipt.id.hasPrefix("family-") }
        return receipt.isCompanionReceipt && approved.contains(file(receipt,owner:id).lastPathComponent)
    }
    func cached(_ receipt:Receipt,for id:String)->URL?{
        guard allowed(receipt,owner:id) else{return nil};let url=file(receipt,owner:id)
        guard fm.fileExists(atPath:url.path) else{return nil}
        try? fm.setAttributes([.modificationDate:Date()],ofItemAtPath:url.path);return url
    }
    @discardableResult func store(_ receipt:Receipt,for id:String)async->URL?{
        guard allowed(receipt,owner:id) else{return nil}
        if let old=cached(receipt,for:id){return old}
        let stamp=generation,tag=id+"/"+receipt.id
        guard !pending.contains(tag),let url=receipt.media[receipt.kind=="video" ? "landscape":"image"] else{return nil}
        pending.insert(tag);defer{if stamp==generation{pending.remove(tag)}}
        do{
            let temp=try await fetch(url);defer{try? fm.removeItem(at:temp)}
            guard allowed(receipt,owner:id),generation==stamp,!Task.isCancelled else{return nil}
            let bytes=try temp.resourceValues(forKeys:[.fileSizeKey]).fileSize ?? 0
            guard bytes>0,bytes<=limit else{return nil}
            let target=file(receipt,owner:id),dir=target.deletingLastPathComponent()
            try prepare(dir)
            var files=try fm.contentsOfDirectory(at:dir,includingPropertiesForKeys:[.fileSizeKey,.contentModificationDateKey]).map{url in (url,try url.resourceValues(forKeys:[.fileSizeKey,.contentModificationDateKey]))}
            files.sort{($0.1.contentModificationDate ?? .distantPast)<($1.1.contentModificationDate ?? .distantPast)}
            var total=files.reduce(bytes){$0+($1.1.fileSize ?? 0)}
            for (f,attrs) in files where total>limit{try fm.removeItem(at:f);total-=attrs.fileSize ?? 0}
            try fm.moveItem(at:temp,to:target)
            #if os(iOS)
            try fm.setAttributes([.protectionKey:FileProtectionType.completeUntilFirstUserAuthentication],ofItemAtPath:target.path)
            #endif
            return target
        }catch{return nil}
    }
}
