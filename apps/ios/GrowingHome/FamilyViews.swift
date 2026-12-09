import SwiftUI
import ImageIO

private func familyText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Family", comment: "")
}
private struct FamilyTotal: Decodable { let family_count: Int }
private struct AdoptionQuota: Decodable {
    let maximum, used, remaining: Int
    var description: String {
        String(format: familyText("places"), used, maximum, remaining)
    }
}

struct AdoptionQuotaLabel: View {
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var quota: AdoptionQuota?

    var body: some View {
        Group {
            if park.profile?.guest == false, !park.offline, let quota {
                Label(quota.description, systemImage: "heart.circle")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .task(id: "\(park.profile?.id ?? "")/\(park.certificates.map(\.certificate))/\(park.offline)/\(phase == .active)") {
            quota = nil
            guard !park.offline, park.profile?.guest == false, phase == .active else { return }
            let value: AdoptionQuota? = try? await park.client.request(.adoptionQuota)
            if !Task.isCancelled { quota = value }
        }
    }
}

struct AdoptionReleaseView: View {
    private struct Decision: Decodable {
        let pet, name, reason: String
        let started, ended_ms: Double
    }
    let certificate: String
    @Environment(Park.self) private var park
    @State private var decision: Decision?
    @State private var unavailable = false

    private func load() async {
        decision = nil
        unavailable = false
        guard let owner = park.profile?.id, !park.offline else { unavailable = true; return }
        let result: Decision? = try? await park.client.request(.adoptionRelease, id: certificate)
        guard !Task.isCancelled, park.profile?.id == owner else { return }
        decision = result
        unavailable = result == nil
    }
    var body: some View {
        Group {
            if let decision {
                List {
                    Section(decision.name) {
                        LabeledContent(familyText("signed")) {
                            Text(Date(timeIntervalSince1970: decision.started / 1000), format: .dateTime.year().month().day())
                        }
                        LabeledContent(familyText("ended")) {
                            Text(Date(timeIntervalSince1970: decision.ended_ms / 1000), format: .dateTime.year().month().day())
                        }
                        Text(certificate.uppercased()).font(.caption.monospaced()).textSelection(.enabled)
                    }
                    Section(familyText("staffReason")) { Text(decision.reason) }
                    Section { Text(familyText("releaseImpact")).foregroundStyle(.secondary) }
                }.refreshable { await load() }
            } else if unavailable {
                ContentUnavailableView {
                    Label(familyText("releaseUnavailable"), systemImage: "doc.text")
                } actions: { Button(familyText("checkAgain")) { Task { await load() } } }
            } else { ProgressView() }
        }
        .navigationTitle(familyText("adoption.released"))
        .task(id: "\(park.profile?.id ?? "")/\(certificate)/\(park.offline)") { await load() }
    }
}

struct FamilyAgreement: View {
    let pet: Resident
    @Environment(Park.self) var park
    @Environment(\.scenePhase) private var phase
    @State private var count: Int?
    @State private var quota: AdoptionQuota?
    @State private var signing = false
    @State private var busy = false
    @State private var showCertificate = false
    @State private var requestID = UUID().uuidString
    @State private var issue: String?
    private var existing: Certificate? { park.certificates.first { $0.pet == pet.id } }

    private func refresh() async {
        guard !park.offline, phase == .active else { return }
        let total: FamilyTotal? = try? await park.client.request(.familyCount, id: pet.id, authenticated: false)
        guard !Task.isCancelled else { return }
        count = total?.family_count
        guard park.profile?.guest == false else { quota = nil; return }
        let value: AdoptionQuota? = try? await park.client.request(.adoptionQuota)
        if !Task.isCancelled { quota = value }
    }
    private func sign() async {
        guard !busy, let owner = park.profile, !owner.guest else { return }
        busy = true
        issue = nil
        defer { busy = false }
        do {
            let c: Certificate = try await park.client.request(
                .adopt, id: pet.id, body: payload(["agreement": true]), key: requestID)
            guard park.profile?.id == owner.id else { return }
            park.certificates.removeAll { $0.pet == c.pet }
            park.certificates.append(c)
            await park.library.save(owner, park.receipts, park.certificates)
            signing = false
        } catch {
            guard park.profile?.id == owner.id else { return }
            let code = (error as? APIError)?.error.code
            if code == "ADOPTION_LIMIT" { issue = familyText("quotaFull") }
            else if code == "AGREEMENT_ENDED" || code == "PET_UNAVAILABLE" { issue = familyText("changed") }
            else { issue = error.localizedDescription }
            await refresh()
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let total = count ?? existing?.family_count {
                Text(String(format: familyText("familyTotal"), total)).font(.subheadline)
            }
            if park.profile?.guest == false {
                if let c = existing {
                    NavigationLink { FamilyCertificate(certificate: c) } label: {
                        Label("certificate", systemImage: "seal.fill")
                    }
                } else if pet.health != "departed" {
                    if let quota, !park.offline {
                        Text(quota.description).font(.subheadline).foregroundStyle(.secondary)
                    }
                    if quota?.remaining == 0 {
                        Text(familyText("quotaFull")).font(.footnote)
                        Button(familyText("checkAgain")) { Task { await refresh() } }.disabled(park.offline)
                    } else {
                        Button(familyText("adoptCall")) {
                            issue = nil
                            requestID = UUID().uuidString
                            signing = true
                        }.buttonStyle(.borderedProminent).disabled(park.offline)
                    }
                }
            }
        }
        .task(id: "\(park.profile?.id ?? "")/\(park.certificates.map(\.certificate))/\(park.offline)/\(phase == .active)") {
            await refresh()
        }
        .onChange(of: park.profile?.id) { _,_ in signing = false; quota = nil; issue = nil }
        .sheet(isPresented: $signing, onDismiss: { if existing != nil { showCertificate = true } }) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        Text(pet.name).font(.largeTitle.bold())
                        Label(familyText("pledgeHome"), systemImage: "house.fill")
                        Label(familyText("pledgeBond"), systemImage: "heart.fill")
                        Label(familyText("pledgeKind"), systemImage: "hand.thumbsup.fill")
                        if let quota { Text(quota.description).font(.subheadline).foregroundStyle(.secondary) }
                        if let issue { Text(issue).font(.footnote).foregroundStyle(.red) }
                        Button(familyText("pledgeConfirm")) { Task { await sign() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy || park.offline || quota?.remaining == 0)
                    }.padding(24)
                }.navigationTitle(familyText("pledgeTitle")).toolbar {
                    Button(familyText("pledgeBack")) { signing = false }.disabled(busy)
                }
            }.interactiveDismissDisabled(busy)
        }
        .sheet(isPresented: $showCertificate) {
            if let c = existing { NavigationStack { FamilyCertificate(certificate: c) } }
        }
    }
}
private struct FamilyCard:View {
    let certificate:Certificate
    let name:String
    let image:CGImage?
    var tint:Color {
        switch certificate.style {
        case "gold":return Color(red:0.61,green:0.36,blue:0.04)
        case "meadow":return Color(red:0.22,green:0.4,blue:0.13)
        default:return Color(red:0.10,green:0.32,blue:0.35)
        }
    }
    var body:some View{
        VStack(spacing:14){
            Label(String(localized: "brand.name"),systemImage:"leaf.fill").font(.headline)
            if let image{Image(decorative:image,scale:1).resizable().aspectRatio(contentMode:.fit).clipShape(.rect(cornerRadius:14)).accessibilityLabel(name)}
            Text(name).font(.largeTitle.bold())
            Text(String(localized:"certificateHeading",table:"Family")).font(.title3.bold())
            if let ms=certificate.started {Text(Date(timeIntervalSince1970:Double(ms)/1000),format:.dateTime.year().month().day())}
            Text(certificate.certificate.uppercased()).font(.caption2.monospaced()).textSelection(.enabled)
        }
        .padding(22).foregroundStyle(tint).frame(maxWidth:440)
        .background(tint.opacity(0.09),in:.rect(cornerRadius:22))
        .overlay(RoundedRectangle(cornerRadius:22).stroke(tint,lineWidth:2))
        .background(.white,in:.rect(cornerRadius:22)).environment(\.colorScheme,.light)
    }
}
struct FamilyCertificate:View {
    let certificate:Certificate
    @Environment(Park.self) var park
    @Environment(\.dismiss) var dismiss
    @State private var image:CGImage?
    @State private var exported:Image?
    @State private var publicLink:URL?
    @State private var confirmRevocation=false
    @State private var revoked=false
    @State private var confirming=false
    @State private var busy=false
    var name:String{park.pets.first{$0.id==certificate.pet}?.name ?? certificate.pet.capitalized}
    var card:some View {FamilyCard(certificate:certificate,name:name,image:image)}
    private var certificateQuery:[URLQueryItem] { [.init(name:"certificate",value:certificate.certificate)] }
    private var publicSharing:some View {
        VStack(spacing:12){
            Text(String(localized:"linkPrivacy",table:"Family"))
                .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
            if let publicLink {
                ShareLink(item:publicLink){Label(String(localized:"sendLink",table:"Family"),systemImage:"link")}
            } else {
                Button(String(localized:"createLink",table:"Family")){
                    busy=true
                    Task{
                        defer{busy=false}
                        await park.action{
                            let shared:Shared=try await park.client.request(.shareCertificate,id:certificate.pet,body:payload(),query:certificateQuery)
                            guard let url=ShareRoute.certificateLink(path:shared.path) else{throw URLError(.badURL)}
                            publicLink=url
                            revoked=false
                        }
                    }
                }.buttonStyle(.borderedProminent).disabled(busy || park.offline)
            }
            if revoked {Text(String(localized:"linkRevoked",table:"Family")).font(.footnote)}
            else{
                Button(String(localized:"revokeLink",table:"Family"),role:.destructive){confirmRevocation=true}
                .disabled(park.offline || busy)
                .confirmationDialog(String(localized:"revokeQuestion",table:"Family"),isPresented:$confirmRevocation,titleVisibility:.visible){
                    Button(String(localized:"revokeLink",table:"Family"),role:.destructive){
                        busy=true
                        Task{
                            defer{busy=false}
                            await park.action{
                                let _:Empty=try await park.client.request(.revokeCertificate,id:certificate.pet,query:certificateQuery)
                                publicLink=nil
                                revoked=true
                            }
                        }
                    }
                }
            }
        }
    }
    var body:some View{
        ScrollView{
            VStack(spacing:22){
                card
                if let exported {
                    ShareLink(item:exported,preview:SharePreview(String(localized: "brand.name"),image:exported)){Label(String(localized:"shareImage",table:"Family"),systemImage:"square.and.arrow.up")}
                }
                publicSharing
                Button(String(localized:"release",table:"Family"),role:.destructive){confirming=true}.disabled(park.offline || busy)
            }.padding()
        }.navigationTitle("certificate")
        .onChange(of:park.certificates.map(\.certificate)){_,current in if !current.contains(certificate.certificate){dismiss()}}
        .confirmationDialog(String(localized:"releaseQuestion",table:"Family"),isPresented:$confirming,titleVisibility:.visible){
            Button(String(localized:"release",table:"Family"),role:.destructive){
                busy=true
                Task{
                    await park.action{
                        let _:Empty=try await park.client.request(.unadopt,id:certificate.pet,query:certificateQuery)
                        park.certificates.removeAll{$0.certificate==certificate.certificate}
                        if let p=park.profile {await park.library.save(p,park.receipts,park.certificates)}
                        dismiss()
                    }
                    busy=false
                }
            }
        } message:{Text(String(localized:"releaseNote",table:"Family"))}
        .task(id:certificate.certificate){
            guard let owner=park.profile?.id else{return}
            let photo=Receipt(id:"family-"+certificate.certificate,kind:"image",pet:certificate.pet,sponsors:[],media:certificate.photo.map{["image":$0]} ?? [:])
            let cached=await park.library.cached(photo,for:owner)
            let url:URL?
            if let cached{url=cached}else if !park.offline{url=await park.library.store(photo,for:owner)}else{url=nil}
            guard let url,park.profile?.id==owner,!Task.isCancelled,
                  let src=CGImageSourceCreateWithURL(url as CFURL,nil),let photo=CGImageSourceCreateImageAtIndex(src,0,nil) else{return}
            image=photo
            let renderer=ImageRenderer(content:FamilyCard(certificate:certificate,name:name,image:photo).frame(width:380).padding(20).background(.white))
            renderer.scale=3
            if let cg=renderer.cgImage{exported=Image(decorative:cg,scale:1)}
        }
    }
}

extension DiaryEntry {
    var localizedBody:String{Locale.current.language.languageCode?.identifier=="zh" ? body : body_en ?? body}
}
private struct DiaryImage:Decodable {let png_base64:String}
private struct FamilyMoment:View {
    let id:String
    @Environment(Park.self) var park
    @State private var image:CGImage?
    var body:some View{
        Group{if let image{Image(decorative:image,scale:1).resizable().scaledToFit().accessibilityLabel(String(localized:"dailyPhoto",table:"Family"))}}
            .task(id:park.offline){
                guard !park.offline,let response:DiaryImage=try? await park.client.request(.diaryPhoto,id:id,authenticated:false),let buffer=Data(base64Encoded:response.png_base64),let src=CGImageSourceCreateWithData(buffer as CFData,nil) else{return}
                image=CGImageSourceCreateImageAtIndex(src,0,nil)
            }
    }
}
struct FamilyDiary:View {
    let pet:Resident
    let entry:DiaryEntry
    @Environment(Park.self) var park
    var body:some View {
        ScrollView {
            VStack(alignment:.leading,spacing:18){
                Text(entry.day).font(.headline)
                Text(entry.localizedBody).font(.title3)
                Text(String(localized:entry.reviewed_by == nil ? "demoAuthor":"keeperEdited",table:"Family")).font(.caption).foregroundStyle(.secondary)
                ForEach(entry.photos ?? [],id:\.self){ref in FamilyMoment(id:ref)}
            }.frame(maxWidth:.infinity,alignment:.leading).padding()
        }.navigationTitle(pet.name)
        .task(id:park.offline){
            guard !park.offline,park.profile?.guest==false else{return}
            if let _:Empty=try? await park.client.request(.readDiary,id:pet.id,body:payload(["day":entry.day])) {park.scheduleGrowth()}
        }
    }
}
