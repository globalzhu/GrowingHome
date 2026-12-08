import Foundation
import CryptoKit
enum CheckError:Error{case failed(String)}
func verify(_ condition:Bool,_ reason:String)throws{if !condition{throw CheckError.failed(reason)}}
actor Gate {
    private var started=false
    private var caller:CheckedContinuation<Void,Never>?
    private var release:CheckedContinuation<Void,Never>?
    func waitForStart() async {if !started{await withCheckedContinuation{caller=$0}}}
    func hold() async {started=true;caller?.resume();await withCheckedContinuation{release=$0}}
    func open(){release?.resume()}
}
@main struct OfflineSmoke {
    static func main() async throws {
        let host=URL(string:"https://park.example.test")!, token=String(repeating:"a",count:43)
        try verify(ShareRoute.token(from:host.appendingPathComponent("/share/"+token),origin:host)==token,"valid share link")
        for path in ["https://other.example.test/share/"+token,"https://park.example.test/share/"+token+"/extra","https://park.example.test:8888/share/"+token,"https://park.example.test/share/%2F"+token] {try verify(ShareRoute.token(from:URL(string:path)!,origin:host)==nil,"unrecognized share link")}
        let postID=UUID().uuidString.lowercased()
        try verify(ShareRoute.post(id:postID)?.path=="/post/"+postID,"post share path")
        try verify(ShareRoute.post(id:"../share/"+token)==nil,"reject non-post path")
        try verify(ShareRoute.certificateLink(path:"/certificate/"+token)?.path=="/certificate/"+token,"certificate link")
        try verify(ShareRoute.certificateLink(path:"https://other.example.test/certificate/"+token)==nil,"certificate domain")
        let root=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer{try? FileManager.default.removeItem(at:root)}
        let data=Data("simulated artifact bytes".utf8)
        let fetch:OfflineLibrary.Downloader={_ in let u=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString);try data.write(to:u);return u}
        let r = Receipt(id: "clip", kind: "video", pet: "moss", sponsors: [],
                        media: ["landscape":URL(string:"https://example.invalid/media.mp4?sig=ephemeral")!], participants: 2)
        let another = Receipt(id:"clip2",kind:r.kind,pet:r.pet,sponsors:[],media:r.media,participants:1)
        let poster = Receipt(id:r.id,kind:"snapshot",pet:r.pet,sponsors:[],
                             media:["image":URL(string:"https://example.invalid/poster-moss.png")!],participants:2)
        let p=Profile(id:"user-a",nickname:"Alice",guest:false,adult:true)
        let certificate=Certificate(pet:"moss",certificate:"sample certificate")
        let old=root.appendingPathComponent("GrowingHomeLibrary-v1")
        let current=root.appendingPathComponent("GrowingHomeLibrary-v2")
        func digest(_ value:String)->String { SHA256.hash(data:Data(value.utf8)).map {String(format:"%02x",$0)}.joined() }
        let dir=old.appendingPathComponent(digest(p.id))
        let legacyMovie=dir.appendingPathComponent("media/"+digest(r.id)+".mp4")
        let fm=FileManager.default
        try fm.createDirectory(at:legacyMovie.deletingLastPathComponent(),withIntermediateDirectories:true)
        try data.write(to:legacyMovie)
        var legacy=Receipt(id:r.id,kind:r.kind,pet:r.pet,sponsors:["Alice"],media:r.media)
        legacy.messages=[Receipt.Note(nickname:"Alice",message:"private text")]
        let encoder=JSONEncoder()
        try encoder.encode(SavedLibrary(profile:p,receipts:[legacy],certificates:[certificate])).write(to:dir.appendingPathComponent("library.json"))
        try encoder.encode(Home(pets:[],simulation:true)).write(to:old.appendingPathComponent("home.json"))
        try encoder.encode([DiaryEntry(day:"2026-12-07",body:"Sunny day")]).write(to:old.appendingPathComponent("diary-"+digest("moss")+".json"))
        let lib=OfflineLibrary(root:current,byteLimit:data.count,fetch:fetch)
        await lib.activate(p.id)
        try verify(!fm.fileExists(atPath:old.path),"remove old signed media and indices")
        let migrated=await lib.load(p.id)
        try verify(migrated?.receipts.isEmpty == true && migrated?.certificates.first?.certificate==certificate.certificate,"offline upgrade excludes old receipts but retains certificates")
        try verify(await lib.cached(r,for:p.id) == nil,"v1 footage cannot be replayed")
        try verify(await lib.store(r,for:p.id) == nil,"a public link alone cannot populate the owner's offline album")
        await lib.save(p,[r,another,legacy],[certificate])
        try verify(await lib.store(legacy,for:p.id) == nil,"reject private media even with a matching id")
        guard let saved=await lib.store(r,for:p.id) else{throw CheckError.failed("download")}
        try verify(try Data(contentsOf:saved)==data,"cached bytes")
        let restarted=OfflineLibrary(root:current,byteLimit:data.count,fetch:fetch)
        await restarted.activate(p.id)
        let restored=await restarted.load(p.id)
        try verify(restored?.receipts.count==2 && restored?.receipts.first?.participants==2,"restore anonymous participation")
        try verify(restored?.receipts.first?.messages==nil && restored?.receipts.first?.sponsors.isEmpty==true,"receipt privacy")
        try verify(restored?.receipts.first?.media.isEmpty==true,"no signed URL persisted")
        try verify(restored?.certificates.first?.certificate==certificate.certificate,"certificate restart")
        try verify(await restarted.home()?.simulation==true,"home restart")
        try verify(await restarted.diary(pet:"moss").first?.body=="Sunny day","diary restart")
        try verify(await restarted.cached(r,for:p.id) != nil,"receipt restart")
        await restarted.store(another,for:p.id)
        try verify(await restarted.cached(r,for:p.id)==nil,"quota eviction")
        await restarted.store(r,for:p.id)
        await restarted.save(p,[poster],[certificate])
        try verify(!fm.fileExists(atPath:saved.path),"a poster downgrade erases the previous movie")
        try verify(await restarted.store(r,for:p.id)==nil,"a stale request cannot restore the movie")
        guard let image=await restarted.store(poster,for:p.id) else {throw CheckError.failed("cache illustration")}
        await restarted.save(p,[],[certificate])
        try verify(!fm.fileExists(atPath:image.path),"revoked illustration removed")
        await restarted.activate("user-b")
        try verify(await restarted.load(p.id)==nil,"identity isolation")
        await restarted.activate(p.id)
        try verify(await restarted.load(p.id)==nil,"erase previous owner on switch")
        for logout in [true,false] {
            let gate=Gate()
            let slow=OfflineLibrary(root:current,fetch:{url in await gate.hold();return try await fetch(url)})
            await slow.activate(p.id)
            await slow.save(p,[r],[])
            let task=Task{await slow.store(r,for:p.id)}
            await gate.waitForStart()
            if logout { await slow.activate(nil) } else { await slow.save(p,[poster],[]) }
            await gate.open()
            try verify(await task.value==nil,"late download discarded after logout or downgrade")
        }
        print("Offline migration, private-media removal, anonymous records, quota, revocation and account isolation passed.")
    }
}
