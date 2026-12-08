import SwiftUI
struct Families:View {
    @Environment(Park.self) var park
    var body:some View{List{
        if park.profile?.guest==false && !park.offline { AdoptionQuotaLabel() }
        if let profile=park.profile,!profile.guest { NavigationLink { AquaticFollows(owner:profile.id) } label:{ Label(aquaticText("mine"),systemImage:"water.waves") } }
        Section("myResidents"){
            if park.certificates.isEmpty{Text("noAdoptions")}
            ForEach(park.certificates,id:\.pet){a in
                if let pet=park.pets.first(where:{$0.id==a.pet}), pet.aquatic==nil{NavigationLink{Room(pet:pet)}label:{Label(pet.name,systemImage:"heart.circle.fill")}}
                NavigationLink { FamilyCertificate(certificate:a) } label: {Label("certificate",systemImage:"seal.fill")}
            }
        }
        if park.profile?.guest==false{NavigationLink("familyCircles"){CircleDirectory()};NavigationLink("photoAlbum"){PhotoAlbum()}}
        Section("receipts"){ForEach(park.receipts){r in NavigationLink{ReceiptView(receipt:r)}label:{Label(r.isGroupObservation ? aquaticText("proof") : (park.pets.first(where:{$0.id==r.pet})?.name ?? r.pet),systemImage:r.isGroupObservation ? "fish" : "film")}};if park.receipts.isEmpty{Text("emptyReceipts")}}
    }.navigationTitle("myResidents").task{await load()}.refreshable{await load()}}
    func load()async{guard !park.offline else{return};await park.action{try await park.account()}}
}
struct SecurityView:View{
    @Environment(Park.self) var park
    @State private var password=""
    @State private var newPassword=""
    @State private var nickname=""
    @State private var newEmail=""
    @State private var code=""
    @State private var confirm=false
    func send(_ op:Operation,_ b:[String:Any]){Task{await park.action{let _:Empty=try await park.client.request(op,body:payload(b));park.banner=String(localized:"saved")}}}
    var body:some View{Form{Section("security"){NavigationLink("notificationPreferences"){NotificationSettings()};NavigationLink("twoStep"){AuthenticatorView()};NavigationLink("passkeys"){PasskeysView()};NavigationLink("devices"){SessionsView()}}
        Section("editProfile"){TextField("nickname",text:$nickname);Button("save"){Task{await park.action{let _:Empty=try await park.client.request(.profileEdit,body:payload(["nickname":nickname]));try await park.account();park.banner=String(localized:"saved")}}}}
        Section("changePassword"){SecureField("currentPassword",text:$password).textContentType(.password);SecureField("newPassword",text:$newPassword).textContentType(.newPassword);Button("changePassword"){Task{await park.action{let _:Empty=try await park.client.request(.changePassword,body:payload(["old_password":password,"password":newPassword]));password="";newPassword="";park.banner=String(localized:"saved")}}}}
        Section("emailChange"){SecureField("password",text:$password);TextField("email",text:$newEmail);Button("sendCode"){send(.emailStart,["email":newEmail,"password":password])};TextField("code",text:$code);Button("confirm"){send(.emailConfirm,["email":newEmail,"code":code])}}
        Section("privacy"){Button("export"){send(.exportMe,[:])};Button("deleteAccount",role:.destructive){confirm=true};Button("undoDeletion"){Task{await park.action{let _:Empty=try await park.client.request(.undoDeletion);park.banner=String(localized:"saved")}}}}
    }.navigationTitle("security").task{nickname=park.profile?.nickname ?? ""}.confirmationDialog("deleteWarning",isPresented:$confirm){Button("deleteAccount",role:.destructive){send(.deletion,["password":password])}}}
}
