import Foundation
import Security
struct AquaticScope: Codable, Hashable {
    let kind: String
    let active: Bool
    let observed_ms: Int64?
    let simulation: Bool?
}
struct Resident: Codable, Identifiable, Hashable {let id, name, species, habitat, zone, health: String; let available: Bool; var aquatic: AquaticScope? = nil}
struct Home: Codable {let pets: [Resident]; let simulation: Bool}
struct Tokens: Codable {let access_token, refresh_token, user_id: String; let device_token:String?}
struct APIError: Decodable, LocalizedError {
    struct Detail: Decodable {struct Fields:Decodable {let ticket:String?};let code, message: String;let details:Fields?}
    let error: Detail
    var errorDescription: String? { NSLocalizedString(error.code, comment: "") }
}
struct Empty: Decodable { }
struct Items<T:Decodable>: Decodable {let items:[T]}
#if GH_SUPPORT_CHECK
// Read-only history for the legacy support ticket regression.
struct Order: Decodable {
    let id, state: String
    let refunded_minor: Int?
}
#endif
struct Receipt: Codable, Identifiable {let id,kind,pet:String;let sponsors:[String];let media:[String:URL]
    struct Note: Codable { let nickname,message:String }
    var messages:[Note]? = nil
    var participants: Int? = nil
    var aquatic: AquaticScope? = nil
    var isGroupObservation: Bool {
        kind == "group_observation" && aquatic?.kind == "fish_group" && aquatic?.observed_ms != nil && media.isEmpty
    }

    // A pre-migration response can refer to staff-only footage or have
    // personal names embedded in the video. Do not play or cache it.
    var isCompanionReceipt: Bool {
        guard let participants, participants >= 0 else { return false }
        return (kind == "video" || kind == "snapshot" || isGroupObservation) && sponsors.isEmpty && messages?.isEmpty != false
    }
}
struct Playback: Decodable {struct Camera:Decodable,Identifiable {let camera:String;let url:URL;var id:String{camera}};let online:Bool;let poster:URL;let cameras:[Camera]}
struct Profile:Codable {let id,nickname:String;let guest,adult:Bool}
struct Certificate:Codable {
    let pet,certificate:String
    var started:Int64?
    var photo:URL?
    var family_count:Int?
    var style:String?
}
struct Shared:Decodable {let path:String}
struct Note: Decodable, Identifiable, Hashable {
    let id, kind, ref, category: String
    let pet: String?
    let date: Date
    var seen: Bool

    private enum CodingKeys: CodingKey { case id, kind, ref, category, pet, ts, seen }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: CodingKeys.self)
        id = try row.decode(String.self, forKey: .id)
        kind = try row.decode(String.self, forKey: .kind)
        ref = try row.decode(String.self, forKey: .ref)
        category = try row.decode(String.self, forKey: .category)
        pet = try row.decodeIfPresent(String.self, forKey: .pet)
        seen = try row.decode(Bool.self, forKey: .seen)
        // PostgreSQL sends bigint milliseconds as text, PGlite as a number.
        if let ms = try? row.decode(Int64.self, forKey: .ts) {
            date = Date(timeIntervalSince1970: Double(ms) / 1000)
        } else if let ms = Int64(try row.decode(String.self, forKey: .ts)) {
            date = Date(timeIntervalSince1970: Double(ms) / 1000)
        } else {
            throw DecodingError.dataCorruptedError(forKey: .ts, in: row, debugDescription: "Invalid timestamp")
        }
    }
}

actor Client {
    static let shared = Client()
    let origin: URL
    private var tokens: Tokens?
    private var deviceToken:String?
    private var refreshTask: Task<Tokens, Error>?
    private var identityVersion=0
    init() {
        #if DEBUG
        let fallback="http://127.0.0.1:4100"
        #else
        let fallback="https://api.growinghome.invalid"
        #endif
        if let setting=Bundle.main.object(forInfoDictionaryKey:"GHAPIOrigin") as? String,let url=URL(string:setting),url.scheme=="https",url.host != nil{origin=url}
        else{origin=URL(string:fallback)!}
    }
    #if GH_COMPANION_CHECK || GH_SUPPORT_CHECK || GH_RESIDENT_CHECK
    // The integration test uses a disposable loopback identity and never writes to Keychain.
    init(testOrigin: URL, testIdentity: Tokens) {
        precondition(testOrigin.host == "127.0.0.1")
        origin = testOrigin
        tokens = testIdentity
    }
    #endif
    private let key:[String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:"growinghome.session",kSecAttrAccount as String:"default"]
    private var deviceKey:[String:Any] {var q=key;q[kSecAttrAccount as String]="trusted-device";return q}
    func restore() {
        var lookup=deviceKey;lookup[kSecReturnData as String]=true;var device:CFTypeRef?
        if SecItemCopyMatching(lookup as CFDictionary,&device)==errSecSuccess,let bytes=device as? Data {deviceToken=String(data:bytes,encoding:.utf8)}

        var q=key;q[kSecReturnData as String]=true
        var result:CFTypeRef?
        if SecItemCopyMatching(q as CFDictionary,&result)==errSecSuccess,let d=result as? Data{tokens=try? JSONDecoder().decode(Tokens.self,from:d)}
    }
    func save(_ value:Tokens?) throws {
        try persist(value)
        identityVersion+=1;refreshTask?.cancel();refreshTask=nil
    }
    private func persist(_ value:Tokens?) throws {
        if let value {let data=try JSONEncoder().encode(value);let status=SecItemUpdate(key as CFDictionary,[kSecValueData as String:data] as CFDictionary)
            if status==errSecItemNotFound {var q=key;q[kSecValueData as String]=data;q[kSecAttrAccessible as String]=kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                guard SecItemAdd(q as CFDictionary,nil)==errSecSuccess else{throw URLError(.cannotCreateFile)}}
            else if status != errSecSuccess{throw URLError(.cannotWriteToFile)}
        }else{SecItemDelete(key as CFDictionary)}
        if let trusted=value?.device_token {
            let data=Data(trusted.utf8);let match=deviceKey
            let status=SecItemUpdate(match as CFDictionary,[kSecValueData as String:data] as CFDictionary)
            if status==errSecItemNotFound {var q=match;q[kSecValueData as String]=data;q[kSecAttrAccessible as String]=kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;_ = SecItemAdd(q as CFDictionary,nil)}
            deviceToken=trusted
        }
        tokens=value
    }
    func guestIfNeeded() async throws {if tokens==nil{let version=identityVersion;let t:Tokens=try await request(.guest,body:Data("{}".utf8),authenticated:false);if version==identityVersion && tokens==nil{try save(t)}}}
    var userID:String? { tokens?.user_id }
    func events(habitat:String?=nil,onPat:(@Sendable (Int) async->Void)?=nil,onEvent:@escaping @Sendable (String) async->Void) async throws {
        var components=URLComponents(url:origin,resolvingAgainstBaseURL:false)!
        components.scheme=origin.scheme=="https" ? "wss" : "ws"
        components.path="/api/v1/realtime"
        let socket=URLSession.shared.webSocketTask(with:components.url!)
        var subscription=["op":"subscribe"]
        if let habitat {subscription["habitat"]=habitat}
        if let tokens {subscription["access_token"]=tokens.access_token}
        guard subscription.count>1 else{return}
        socket.resume()
        defer{socket.cancel(with:.goingAway,reason:nil)}
        try await withTaskCancellationHandler {
            try await socket.send(.string(String(decoding:try JSONEncoder().encode(subscription),as:UTF8.self)))
            while !Task.isCancelled {
                let message=try await socket.receive()
                let data:Data
                switch message {case .string(let s):data=Data(s.utf8);case .data(let d):data=d;@unknown default:continue}
                if let object=try JSONSerialization.jsonObject(with:data) as? [String:Any],let type=object["type"] as? String{
                    if type=="pat.count",let detail=object["data"] as? [String:Any],let count=detail["count"] as? Int{await onPat?(count)}
                    await onEvent(type)
                }
            }
        } onCancel:{socket.cancel(with:.goingAway,reason:nil)}
    }
    func request<T:Decodable>(_ op:Operation,id:String="",body:Data?=nil,key:String?=nil,authenticated:Bool=true,retry:Bool=true,query:[URLQueryItem]=[],owner:String?=nil) async throws -> T {
        if let owner, tokens?.user_id != owner { throw CancellationError() }
        let (method,path)=op.spec;let safe=id.addingPercentEncoding(withAllowedCharacters:.alphanumerics.union(CharacterSet(charactersIn:"-._~"))) ?? ""
        var components=URLComponents(url:origin,resolvingAgainstBaseURL:false)!
        components.percentEncodedPath=path.replacingOccurrences(of:"{id}",with:safe).replacingOccurrences(of:"{token}",with:safe)
        if !query.isEmpty {components.queryItems=query}
        var r=URLRequest(url:components.url!);r.httpMethod=method;r.httpBody=body;r.timeoutInterval=15;r.setValue("application/json",forHTTPHeaderField:"Content-Type");r.setValue("0.1",forHTTPHeaderField:"X-App-Version")
        let version=identityVersion, sent=tokens
        if [.login,.loginCode,.register,.factorLogin,.passkeyLogin].contains(op),let deviceToken {r.setValue(deviceToken,forHTTPHeaderField:"X-Device-Token")}
        r.setValue("GrowingHome for iPhone",forHTTPHeaderField:"X-Device-Name")
        if authenticated,let tokens{r.setValue("Bearer "+tokens.access_token,forHTTPHeaderField:"Authorization")}
        if let key{r.setValue(key,forHTTPHeaderField:"Idempotency-Key")}
        let (data,response)=try await URLSession.shared.data(for:r)
        if authenticated,version != identityVersion{throw CancellationError()}
        guard let http=response as? HTTPURLResponse else{throw URLError(.badServerResponse)}
        let failure=(200..<300).contains(http.statusCode) ? nil : try? JSONDecoder().decode(APIError.self,from:data)
        if http.statusCode==401,failure?.error.code=="SESSION_EXPIRED",retry,authenticated,let t=sent {
            if t.refresh_token==tokens?.refresh_token{
                if refreshTask==nil{refreshTask=Task {try await self.request(.refresh,body:try JSONEncoder().encode(["refresh_token":t.refresh_token]),authenticated:false,retry:false)}}
                guard let task=refreshTask else{throw CancellationError()}
                do{
                    let v=try await task.value
                    guard version==identityVersion,v.user_id==t.user_id else{throw CancellationError()}
                    if tokens?.refresh_token==t.refresh_token {try persist(v);refreshTask=nil}
                }catch{
                    if version==identityVersion && tokens?.refresh_token==t.refresh_token{refreshTask=nil};throw error
                }
            }
            return try await request(op,id:id,body:body,key:key,authenticated:authenticated,retry:false,query:query,owner:owner)
        }
        guard (200..<300).contains(http.statusCode) else{throw failure as Error? ?? URLError(.badServerResponse)}
        return try JSONDecoder().decode(T.self,from:data)
    }
}
func payload(_ dict:[String:Any]=[:]) throws -> Data {try JSONSerialization.data(withJSONObject:dict)}
