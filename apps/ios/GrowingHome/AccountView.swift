import SwiftUI
import AuthenticationServices

private enum AccountMode:String,CaseIterable { case login,register,reset }
struct AccountView:View{
    @Environment(Park.self) private var park
    @Environment(\.authorizationController) private var controller
    @State private var supportsPasskeys=false
    @State private var email=""
    @State private var code=""
    @State private var password=""
    @State private var nickname=""
    @State private var age=""
    @State private var terms=false
    @State private var mode=AccountMode.login
    @State private var passwordLogin=true
    @State private var challengeEmail=false
    @State private var ticket:String?
    @State private var factor=""
    @State private var busy=false

    var body:some View {
        Form {
            if park.profile?.guest != false {
                NavigationLink(supportText("help")) { SupportHome(owner:nil) }
                if ticket != nil {
                    Section("twoStep"){
                        SecureField("factorOrRecovery",text:$factor).textContentType(.oneTimeCode)
                        Button("confirm"){run{let t:Tokens=try await park.client.request(.factorLogin,body:payload(["ticket":ticket ?? "","factor":factor]),authenticated:false)
                            try await finish(t)}}.disabled(factor.isEmpty)
                        Button("backToLogin"){ticket=nil;factor="";code=""}
                    }
                } else {
                    Section{
                        Picker("account",selection:$mode){Text("signIn").tag(AccountMode.login);Text("register").tag(AccountMode.register);Text("resetPassword").tag(AccountMode.reset)}.pickerStyle(.segmented)
                        TextField("email",text:$email).textContentType(.emailAddress).autocorrectionDisabled()
                        if mode == .login {
                            Picker("signInMethod",selection:$passwordLogin){Text("passwordMethod").tag(true);Text("emailCodeMethod").tag(false)}
                        }
                        if mode != .login || passwordLogin {
                            SecureField("password",text:$password).textContentType(mode == .login ? .password : .newPassword)
                        }
                        if mode != .login || !passwordLogin || challengeEmail {
                            TextField("code",text:$code).textContentType(.oneTimeCode)
                            Button("sendCode"){run{try await sendCode()}}
                        }
                        if mode == .register {
                            TextField("nickname",text:$nickname);TextField("age",text:$age);Toggle("terms",isOn:$terms)
                        }
                        Button(actionTitle){run{try await submit()}}
                        if mode == .login && supportsPasskeys {Button("usePasskey"){run{
                            do{try await finish(NativePasskeys.login(client:park.client,controller:controller))}
                            catch let err as APIError{if err.error.code=="SECOND_FACTOR_REQUIRED",let issued=err.error.details?.ticket{ticket=issued;return};throw err}
                        }}}

                    }
                }
            }else{
                Section("profile"){Text(park.profile?.nickname ?? "");if let progress=park.growth{LabeledContent("days",value:"\(progress.days)");LabeledContent("hearts",value:"\(progress.hearts)")}}
                if let owner = park.profile?.id {
                    NavigationLink(aquaticText("mine")) { AquaticFollows(owner:owner).id(owner) }
                    NavigationLink(supportText("help")) { SupportHome(owner:owner).id(owner) }
                }
                NavigationLink(GrowthText.name("dashboard")){GrowthDetails()}
                NavigationLink("security"){SecurityView()}
                Button("signOut"){run{let _:Empty=try await park.client.request(.logout,body:payload());try await park.client.save(nil);await park.clearAccount();try await park.client.guestIfNeeded();try await park.account()}}
            }
        }.disabled(busy).navigationTitle("profile")
        .task {let m:LoginMethods?=try? await park.client.request(.authMethods,authenticated:false);supportsPasskeys=m?.passkeys ?? false}
        .onChange(of:mode){_,_ in resetForm()}.onChange(of:passwordLogin){_,_ in resetForm()}
        .task(id:park.profile?.id){await park.refreshGrowth()}
    }
    private var actionTitle:LocalizedStringKey {switch mode{case .login:return "signIn";case .reset:return "resetPassword";case .register:return "register"}}
    private func resetForm(){password="";code="";factor="";ticket=nil;challengeEmail=false}
    private func sendCode()async throws{
        let _:Empty=try await park.client.request(.sendCode,body:payload(["email":email,"purpose":mode.rawValue]),authenticated:false)
        park.banner=String(localized:"codeSent")
    }
    private func finish(_ t:Tokens) async throws {try await park.client.save(t);try await park.account();resetForm()}
    private func submit()async throws{
        if mode == .reset{let _:Empty=try await park.client.request(.reset,body:payload(["email":email,"code":code,"password":password]),authenticated:false);mode = .login;park.banner=String(localized:"passwordResetDone");return}
        if mode == .register{let t:Tokens=try await park.client.request(.register,body:payload(["email":email,"code":code,"password":password,"nickname":nickname,"age":Int(age) ?? 0,"terms":terms]));try await finish(t);return}
        do {
            var data=["email":email];if passwordLogin{data["password"]=password};if !code.isEmpty{data["code"]=code}
            let t:Tokens=try await park.client.request(passwordLogin ? .login : .loginCode,body:payload(data),authenticated:false);try await finish(t)
        }catch let err as APIError {
            if err.error.code=="SECOND_FACTOR_REQUIRED",let issued=err.error.details?.ticket {ticket=issued;code="";password="";return}
            if err.error.code=="EMAIL_CHALLENGE_REQUIRED"{challengeEmail=true;try await sendCode();return}
            throw err
        }
    }
    private func run(_ action:@escaping @MainActor ()async throws->Void){guard !busy else{return};busy=true;Task{await park.action(action);busy=false}}
}
