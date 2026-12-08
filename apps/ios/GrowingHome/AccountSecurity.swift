import SwiftUI
import CoreImage
import CoreImage.CIFilterBuiltins

private struct FactorStatus:Decodable {let enabled:Bool;let recovery_remaining:Int}
private struct SetupInfo:Decodable {let secret,uri:String}
private struct BackupCodes:Decodable {let recovery_codes:[String]}
private struct DeviceSession:Identifiable,Decodable {let id,device_label:String;let current:Bool;let last_active_at:String?}

struct AuthenticatorView:View{
    @Environment(Park.self) private var park
    @State private var status:FactorStatus?
    @State private var setup:SetupInfo?
    @State private var backup:[String]=[]
    @State private var password=""
    @State private var factor=""
    @State private var busy=false
    @State private var qr:CGImage?
    private func load() async throws {status=try await park.client.request(.factorStatus)}
    var body:some View{
        Form {
            if !backup.isEmpty{
                Section("recoveryCodes"){Text("storeRecoveryOffline");ForEach(backup,id:\.self){Text($0).font(.body.monospaced()).textSelection(.enabled).privacySensitive()};Button("storedCodes"){backup=[]}}
            }else if let setup{
                Section("addAuthenticator"){
                    Text("scanAuthenticator");if let qr{Image(decorative:qr,scale:1).interpolation(.none).accessibilityHidden(true).privacySensitive()}
                    Text(setup.secret).font(.body.monospaced()).textSelection(.enabled).privacySensitive()
                    TextField("authenticatorCode",text:$factor).textContentType(.oneTimeCode)
                    Button("confirm"){perform{let r:BackupCodes=try await park.client.request(.factorVerify,body:payload(["code":factor]));backup=r.recovery_codes;self.setup=nil;qr=nil;factor="";try await load()}}
                }
            }else if let status{
                Section {LabeledContent("twoStep",value:status.enabled ? String(localized:"enabled") : String(localized:"disabled"));SecureField("currentPassword",text:$password).textContentType(.password)
                    if status.enabled{
                        LabeledContent("codesRemaining",value:"\(status.recovery_remaining)");SecureField("factorOrRecovery",text:$factor).textContentType(.oneTimeCode)
                        Button("disableAuthenticator",role:.destructive){perform{let _:Empty=try await park.client.request(.factorRemove,body:payload(["password":password,"factor":factor]));password="";factor="";try await load()}}
                    }else{
                        Button("addAuthenticator"){perform{let r:SetupInfo=try await park.client.request(.factorSetup,body:payload(["password":password]));password="";setup=r
                            let filter=CIFilter.qrCodeGenerator();filter.message=Data(r.uri.utf8);if let out=filter.outputImage {let img=out.transformed(by:CGAffineTransform(scaleX:4,y:4));qr=CIContext().createCGImage(img,from:img.extent)}
                        }}
                    }
                }
            }else{ProgressView()}
        }.disabled(busy).navigationTitle("twoStep").task{await park.action{try await load()}}
    }
    private func perform(_ work:@escaping @MainActor () async throws->Void){guard !busy else{return};busy=true;Task{await park.action(work);busy=false}}
}
struct SessionsView:View {
    @Environment(Park.self) private var park
    @State private var devices:[DeviceSession]=[]
    @State private var confirm=false
    @State private var busy=false
    private func load() async throws{let r:Items<DeviceSession>=try await park.client.request(.sessions);devices=r.items}
    var body:some View {List{ForEach(devices){d in VStack(alignment:.leading){Text(d.device_label).font(.headline);if let iso=d.last_active_at,let date=Date.ISO8601FormatStyle(includingFractionalSeconds:true).parseDate(iso){Text(date.formatted()).font(.caption)}
        if d.current{Label("thisDevice",systemImage:"checkmark.circle")}else{Button("revokeDevice",role:.destructive){perform{let _:Empty=try await park.client.request(.revokeSession,id:d.id);try await load()}}}
    }};Button("revokeAllDevices",role:.destructive){confirm=true}}.disabled(busy).navigationTitle("devices").task{await park.action{try await load()}}
        .confirmationDialog("revokeAllWarning",isPresented:$confirm){Button("revokeAllDevices",role:.destructive){perform{let _:Empty=try await park.client.request(.revokeAll);try await park.client.save(nil);await park.clearAccount();try await park.client.guestIfNeeded();try await park.account()}}}
    }
    private func perform(_ action:@escaping @MainActor () async throws->Void){guard !busy else{return};busy=true;Task{await park.action(action);busy=false}}
}
private extension Date.ISO8601FormatStyle {func parseDate(_ value:String)->Date? {try? parse(value)}}
