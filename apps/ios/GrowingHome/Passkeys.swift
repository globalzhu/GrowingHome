import SwiftUI
import AuthenticationServices

struct LoginMethods:Decodable {let passkeys:Bool}
private struct PasskeyEnvelope:Decodable {
    struct Options:Decodable{
        struct RelyingParty:Decodable{let id:String}
        struct User:Decodable {let id,name:String}
        struct Excluded:Decodable {let id:String}
        let rp:RelyingParty?
        let rpId:String?
        let user:User?
        let challenge:String
        let excludeCredentials:[Excluded]?
    }
    let request_id:String
    let options:Options
}
private extension Data {
    var base64url:String {base64EncodedString().replacingOccurrences(of:"=",with:"").replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_")}
    init(webBase64:String)throws{let b=webBase64.replacingOccurrences(of:"-",with:"+").replacingOccurrences(of:"_",with:"/");guard let data=Data(base64Encoded:b+String(repeating:"=",count:(4-b.count%4)%4)) else{throw URLError(.cannotDecodeContentData)};self=data}
}
@MainActor
enum NativePasskeys {
    static func register(client:Client,controller:AuthorizationController,password:String,name:String) async throws {
        let envelope:PasskeyEnvelope=try await client.request(.passkeySetup,body:payload(["password":password]))
        guard let rp=envelope.options.rp,let u=envelope.options.user else{throw URLError(.cannotParseResponse)}
        let provider=ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier:rp.id)
        let req=provider.createCredentialRegistrationRequest(challenge:try Data(webBase64:envelope.options.challenge),name:u.name,userID:try Data(webBase64:u.id))
        req.userVerificationPreference = .required
        req.excludedCredentials=try (envelope.options.excludeCredentials ?? []).map{try ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID:Data(webBase64:$0.id))}
        guard case .passkeyRegistration(let result)=try await controller.performRequest(req),let attestation=result.rawAttestationObject else{throw URLError(.userCancelledAuthentication)}
        let cred:[String:Any]=["id":result.credentialID.base64url,"rawId":result.credentialID.base64url,"type":"public-key","clientExtensionResults":[:],"response":["clientDataJSON":result.rawClientDataJSON.base64url,"attestationObject":attestation.base64url]]
        let _:Empty=try await client.request(.passkeyAdd,body:payload(["request_id":envelope.request_id,"name":name,"credential":cred]))
    }
    static func login(client:Client,controller:AuthorizationController) async throws->Tokens{
        let envelope:PasskeyEnvelope=try await client.request(.passkeyOptions,body:payload(),authenticated:false)
        guard let rp=envelope.options.rpId else{throw URLError(.cannotParseResponse)}
        let req=ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier:rp).createCredentialAssertionRequest(challenge:try Data(webBase64:envelope.options.challenge))
        req.userVerificationPreference = .required
        guard case .passkeyAssertion(let result)=try await controller.performRequest(req) else{throw URLError(.userCancelledAuthentication)}
        let cred:[String:Any]=["id":result.credentialID.base64url,"rawId":result.credentialID.base64url,"type":"public-key","clientExtensionResults":[:],"response":["clientDataJSON":result.rawClientDataJSON.base64url,"authenticatorData":result.rawAuthenticatorData.base64url,"signature":result.signature.base64url,"userHandle":result.userID.base64url]]
        return try await client.request(.passkeyLogin,body:payload(["request_id":envelope.request_id,"credential":cred]),authenticated:false)
    }
}
struct PasskeysView:View{
    struct Key:Decodable,Identifiable {let id,name:String}
    @Environment(Park.self) private var park
    @Environment(\.authorizationController) private var controller
    @State private var rows:[Key]=[]
    @State private var enabled=false
    @State private var busy=false
    @State private var password=""
    @State private var name=""
    func load()async throws{let m:LoginMethods=try await park.client.request(.authMethods,authenticated:false);enabled=m.passkeys;let list:Items<Key>=try await park.client.request(.passkeyList);rows=list.items}
    var body:some View{Form{
        Section("passkeys"){if rows.isEmpty {Text("noPasskeys")};SecureField("currentPassword",text:$password).textContentType(.password)
            ForEach(rows){row in LabeledContent(row.name){Button("removeKey",role:.destructive){work{let _:Empty=try await park.client.request(.passkeyDelete,id:row.id,body:payload(["password":password]));password="";try await load()}}.disabled(password.isEmpty)}}
        }
        if enabled {Section("addKey"){TextField("keyName",text:$name);Button("addKey"){work{try await NativePasskeys.register(client:park.client,controller:controller,password:password,name:name);password="";name="";try await load()}}.disabled(name.isEmpty || password.isEmpty)}}else{Text("PASSKEY_UNAVAILABLE")}
    }.navigationTitle("passkeys").disabled(busy).task{await park.action{try await load()}}}
    func work(_ doWork:@escaping @MainActor ()async throws->Void){guard !busy else{return};busy=true;Task{await park.action(doWork);busy=false}}
}
