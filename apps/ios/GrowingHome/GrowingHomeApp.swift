import SwiftUI
import AVKit
import ImageIO
@MainActor @Observable final class Park {
    var onboardingPresented = false
    var celebrationRevision = 0
    var celebrated = Set<String>()
    var growth: ProgressData?
    var growthUnavailable = false
    private var growthRevision = 0
    private var growthUpdate: Task<Void,Never>?
    func resetGrowth() {
        celebrated.removeAll()
        growthRevision += 1
        growthUpdate?.cancel()
        growth = nil
        growthUnavailable = false
    }
    func refreshGrowth() async {
        guard let user = profile?.id, !offline else { return }
        growthRevision += 1
        let revision = growthRevision
        do {
            let data:ProgressData = try await client.request(.progress)
            guard profile?.id == user, revision == growthRevision, !Task.isCancelled else {return}
            growth = data
            celebrationRevision += 1
            growthUnavailable = false
        } catch {
            if !Task.isCancelled && growthRevision == revision { growthUnavailable = true }
        }
    }
    func scheduleGrowth() {
        growthUpdate?.cancel()
        growthUpdate = Task {
            try? await Task.sleep(for: .milliseconds(250))
            if !Task.isCancelled {await refreshGrowth()}
        }
    }
    func resetAtMidnight() async {
        if let data = growth {
            let date = ISO8601DateFormatter()
            date.formatOptions = [.withFullDate]
            date.timeZone = TimeZone(secondsFromGMT: 0)
            if data.day != date.string(from: Date()) { await refreshGrowth() }
        }
        while !Task.isCancelled {
            let delay = GrowthClock.secondsUntilReset(Date()) + 0.3
            do { try await Task.sleep(for: .seconds(delay)) } catch {return}
            await refreshGrowth()
        }
    }
    var pets:[Resident]=[]
    var simulated = true
    var profile:Profile?
    var receipts:[Receipt]=[]
    var banner:String?
    var offline=false
    var selectedTab=0
    var parkPath:[Resident]=[]
    var sharedReceipt: SharedReceiptLink?
    private var receiptRevision=0
    var certificates:[Certificate]=[]
    var expensiveNetwork=true
    let client=Client.shared
    let library=OfflineLibrary()
    private var restored=false
    private var loading=false
    private var mediaTask:Task<Void,Never>?
    func load() async {
        guard !loading else{return};loading=true;defer{loading=false}
        if !restored{
            restored=true;await client.restore();await library.activate(await client.userID)
            if let h=await library.home(){pets=h.pets;simulated=h.simulation}
            if let id=await client.userID {if let saved=await library.load(id){profile=saved.profile;receipts=saved.receipts;certificates=saved.certificates}}
        }
        do{
            let h:Home=try await client.request(.home,authenticated:false);pets=h.pets;simulated=h.simulation;await library.saveHome(h)
            try await client.guestIfNeeded();try await account();offline=false
        }catch let err as URLError where [.notConnectedToInternet,.networkConnectionLost,.cannotConnectToHost,.cannotFindHost,.timedOut,.dnsLookupFailed].contains(err.code){offline=true}
        catch let err as APIError where err.error.code=="SESSION_EXPIRED"{
            await clearAccount();try? await client.save(nil);banner=String(localized:"signInAgain")
        }catch{banner=error.localizedDescription}
    }
    func clearAccount()async {
        resetGrowth();mediaTask?.cancel();profile=nil;receipts=[];certificates=[];await library.activate(nil)
    }
    func account() async throws {
        let p:Profile=try await client.request(.me)
        guard await client.userID==p.id else{return}
        if profile?.id != p.id {resetGrowth();mediaTask?.cancel();receipts=[];certificates=[]}
        await library.activate(p.id);profile=p
        if !p.guest{let r:Items<Certificate>=try await client.request(.adoptions);guard profile?.id==p.id else{return};certificates=r.items}
        try await reloadReceipts()
    }
    func reloadReceipts() async throws {
        guard let p=profile else{return}
        receiptRevision += 1
        let revision = receiptRevision
        let result:Items<Receipt>=try await client.request(.receipts, owner:p.id)
        guard await client.userID==p.id,profile?.id==p.id,receiptRevision==revision else{return}
        receipts=result.items.filter(\.isCompanionReceipt)
        await library.save(p,receipts,certificates)
        guard profile?.id==p.id, receiptRevision==revision else{return}
        if !expensiveNetwork && !ProcessInfo.processInfo.isLowPowerModeEnabled{
            let recent=Array(receipts.prefix(3));mediaTask?.cancel();mediaTask=Task{for r in recent{if Task.isCancelled{return};await library.store(r,for:p.id)}}
        }
    }
    func open(_ url: URL) {
        guard let route = SharedReceiptLink(url: url) else { return }
        sharedReceipt = route
    }
    func watchNetwork() async {
        var last:Bool?
        for await path in Connectivity.updates(){
            expensiveNetwork=path.expensive
            if !path.online{offline=true}
            else if last==false || offline{await load()}
            last=path.online
        }
    }
    func action(_ f:@escaping @MainActor () async throws -> Void)async {do{try await f()}catch{banner=error.localizedDescription}}
}
@main struct GrowingHomeApp:App {
    #if DEBUG
    init() { PetPlaybackProbe.appStart = ProcessInfo.processInfo.systemUptime }
    #endif
    var body:some Scene {WindowGroup {
        if HomeTrialState.localMode {
            HomeTrialView()
        } else if Bundle.main.object(forInfoDictionaryKey: "GHAPIOrigin") as? String == PetService.origin {
            PetAppearanceRoot()
        } else {
            ConnectedParkHome()
        }
    }}
}
private struct ConnectedParkHome: View {
    @State private var park=Park()
    @Environment(\.scenePhase) private var phase
    var body: some View {
        GrowingHomeRoot().environment(park).onOpenURL{url in park.open(url)}.onContinueUserActivity(NSUserActivityTypeBrowsingWeb){activity in if let url=activity.webpageURL{park.open(url)}}.task{await park.load()}.task{await park.watchNetwork()}.task(id:phase){if phase == .active {await park.resetAtMidnight()}}.task(id:(park.profile?.id ?? "")+String(phase == .active)){
        guard phase == .active,park.profile != nil else{return}
        while !Task.isCancelled {
            do{let _:Profile=try await park.client.request(.me);try await park.client.events{event in
                if event=="community.changed"{await MainActor.run{NotificationCenter.default.post(name:Notification.Name("ghCommunityChanged"),object:nil)}}
                if event=="resident.departed"{await park.load()}
                if event=="adoption.released"{try? await park.account()}
                if event=="receipt.ready" || event=="aquatic.observed"{try? await park.reloadReceipts()}
                if ["growth.changed","bond.level","badge.earned"].contains(event){await park.scheduleGrowth()}
            }}catch{if Task.isCancelled{return};try? await Task.sleep(for:.seconds(3))}
        }
    }}
}
struct Tabs:View{
    @Environment(Park.self) var park
    var body:some View{@Bindable var model=park
        TabView(selection:$model.selectedTab){NavigationStack(path:$model.parkPath){ScrollView{VStack(alignment:.leading,spacing:16){Text("fieldNotes").font(.caption.bold()).foregroundStyle(.secondary);Text("greeting").font(.largeTitle.bold());Text("promise").foregroundStyle(.secondary)
            OnboardingResume()
            GrowthHome()
            if !park.offline { HighlightsLink() }
            ForEach(park.pets){pet in NavigationLink(value:pet){HStack{Image(systemName:pet.species=="turtle" ? "tortoise.fill" : (pet.species=="fish" ? "fish.fill":"hare.fill")).font(.largeTitle).padding().background(.green.opacity(0.12),in:.rect(cornerRadius:18));VStack(alignment:.leading){Text(pet.name).font(.title2.bold());if let scope=pet.aquatic { Text(aquaticText(scope.active ? scope.kind : "closed")).foregroundStyle(.secondary) } else { Text(LocalizedStringKey(pet.zone)).foregroundStyle(.secondary) }};Spacer();Image(systemName:"chevron.right")}.padding().background(.quaternary,in:.rect(cornerRadius:22))}.buttonStyle(.plain)}

        }.padding()}.refreshable{await park.load();await park.refreshGrowth()}.navigationDestination(for:Resident.self){Room(pet:$0)}.navigationTitle("park").toolbar{NavigationLink{MessageCenter()}label:{Label("messages",systemImage:"bell")}}}
        .tabItem{Label("park",systemImage:"leaf")}.tag(0)
        NavigationStack{Directory()}.tabItem{Label("directory",systemImage:"magnifyingglass")}.tag(1)
        NavigationStack{Families()}.tabItem{Label("myResidents",systemImage:"heart")}.tag(2)
        NavigationStack{CommunityView()}.tabItem{Label("community",systemImage:"bubble.left.and.bubble.right")}.tag(3)
        NavigationStack{AccountView()}.tabItem{Label("profile",systemImage:"person.crop.circle")}.tag(4)}
        .modifier(GrowthMilestones())
        .modifier(OnboardingHost())
        .safeAreaInset(edge:.top){if park.offline{HStack{Label("offlineLibrary",systemImage:"wifi.slash");Spacer();Button("retry"){Task{await park.load()}}}.font(.callout).padding(.horizontal).padding(.vertical,6).background(.background)}}
        .tint(Color(red:0.71,green:0.29,blue:0.05)).alert("notice",isPresented:Binding(get:{model.banner != nil},set:{if !$0{model.banner=nil}})){Button("ok"){model.banner=nil}}message:{Text(model.banner ?? "")}
    }
}
struct PlayBudget:Decodable{let daily_seconds,used_seconds:Int;let available:Bool;let reason:String?;let server_ms:Int64;let retry_at:Int64?}
struct Room:View{
    let pet:Resident
    @Environment(Park.self) var park
    @State private var patCount:Int?
    @State private var livePet:Resident?
    @State private var record:ResidentRecord?
    @State private var playBudget:PlayBudget?
    @State private var ownsSeat=false
    func refreshBudget()async throws{
        guard current.health == "active", ["cat","dog"].contains(current.species) else{playBudget=nil;ownsSeat=false;return}
        playBudget=try await park.client.request(.playBudget,id:pet.id,authenticated:false)
        if park.profile?.guest==false{let s:SeatStatus=try await park.client.request(.queueState,id:current.habitat);ownsSeat=["queued","active"].contains(s.state)}else{ownsSeat=false}
    }
    @State private var camera="wide"
    @State private var video:Playback?
    @State private var player:AVPlayer?
    @State private var companion=false
    @State private var planRevision=0
    @Environment(\.scenePhase) var phase
    func play(_ url:URL){player?.pause();player=AVPlayer(url:url);player?.isMuted=true;player?.play()}
    private var current:Resident {livePet ?? pet}
    @MainActor private func syncRoom(restart:Bool) async throws {
        let detail:ResidentRecord=try await park.client.request(.pet,id:pet.id,authenticated:false)
        let updated=detail.pet
        guard !Task.isCancelled else{return}
        let moved = updated.habitat != current.habitat
        if moved {
            player?.pause();player=nil;video=nil;playBudget=nil;ownsSeat=false;patCount=nil
            camera="wide";companion=false
        }
        livePet=updated;record=detail
        if let idx=park.pets.firstIndex(where:{$0.id==updated.id}){park.pets[idx]=updated}
        planRevision += 1
        if updated.health == "departed" || updated.aquatic?.active == false {
            player?.pause();player=nil;video=nil;playBudget=nil;ownsSeat=false;patCount=nil;companion=false
            return
        }
        if moved { return } // The new room identity starts a fresh playback request and subscription.
        if updated.health != "active"{player?.pause();player=nil;video=nil;playBudget=nil;ownsSeat=false;companion=false;return}
        let v:Playback=try await park.client.request(.playback,id:current.habitat,authenticated:false)
        guard !Task.isCancelled,phase == .active,!park.offline else{return}
        video=v
        if !v.online {player?.pause();player=nil}
        else if restart || player==nil,let cam=v.cameras.first(where:{$0.camera==camera}) ?? v.cameras.first {camera=cam.camera;play(cam.url)}
        try await refreshBudget()
    }
    private func monitorRoom() async {
        guard phase == .active,!park.offline else{player?.pause();player=nil;return}
        do {try await syncRoom(restart:true)}catch{if !Task.isCancelled{park.banner=error.localizedDescription}}
        while !Task.isCancelled && current.health != "departed" {
            do {try await park.client.events(habitat:current.habitat,onPat:{count in await MainActor.run{patCount=count}}){type in
                if type=="chat.changed" || type=="community.changed" || type=="subscribed" {await MainActor.run {NotificationCenter.default.post(name:Notification.Name("ghChatChanged"),object:nil)}}
                if type=="control.queue"{try? await refreshBudget()}
                if ["state","subscribed","feeding.finished"].contains(type){try? await syncRoom(restart:false)}
            }} catch{if Task.isCancelled{return};try? await Task.sleep(for:.seconds(2))}
        }
    }
    var body:some View{ScrollView{VStack(alignment:.leading,spacing:18){
        if current.health=="departed" {
            ResidentMemorial(petID:current.id)
        } else if current.aquatic?.active == false {
            Text(current.name).font(.title.bold())
            Label(aquaticText("closed"),systemImage:"water.waves")
        } else {
        if let v=video,v.online,let player{if !companion {VideoPlayer(player:player).aspectRatio(16/9,contentMode:.fit).clipShape(.rect(cornerRadius:16))};HStack{ForEach(v.cameras){cam in Button(LocalizedStringKey(cam.camera)){camera=cam.camera;play(cam.url)}}}}
        else{VStack{if let poster=video?.poster {AsyncImage(url:poster){im in im.resizable().scaledToFit()}placeholder:{ProgressView()}};Label(LocalizedStringKey(current.health=="active" ? "signalRest" : "room."+current.health),systemImage:"video.slash")}}
        Text("demoHabitat").font(.caption);Text(current.name).font(.largeTitle.bold())
        if let record, !park.offline {
            ResidentCard(record:record)
        }
        if current.aquatic != nil, let owner=park.profile?.id {
            AquaticObservation(owner:owner,pet:current,revision:planRevision).id(owner + current.id)
        }
        Text("promise")
        if ["dog","cat"].contains(current.species),let b=playBudget{Text(String(format:String(localized:"playBudget"),b.used_seconds,b.daily_seconds)).font(.caption);if let r=b.reason{Text(LocalizedStringKey(r)).font(.caption)};if park.profile?.guest==false{NavigationLink("playTitle"){PlaySeatView(pet:current)}.disabled(park.offline || (!ownsSeat && !b.available))}}
        if park.profile?.guest==false && current.available && (record?.welfare.voice_per_hour ?? 0) > 0 && !park.offline && ["dog","cat","parrot"].contains(current.species){NavigationLink("voiceNote"){VoiceNoteView(pet:current)}}
        if park.profile?.guest==false,video?.online==true,current.health=="active"{InstantCamera(pet:current,camera:camera,player:player)}
        CompanionButton(isPresented: $companion).disabled(current.health != "active" || video?.online != true || player == nil || park.offline)
        if current.aquatic == nil && !park.offline && park.certificates.contains(where:{$0.pet==pet.id}) {
            NavigationLink(String(localized:"polls",table:"Polls")) { PollsView(pet:current) }
        }
        }
        if current.health != "departed", current.aquatic == nil, !park.offline { ButlerLink(pet:current) }
        if park.profile?.guest==false && !park.offline {
            NavigationLink(String(localized:"anniversaries",table:"Anniversaries")){AnniversaryCards(pet:current)}
        }
        NavigationLink("diary"){DiaryView(pet:current)}
        if park.profile?.guest==false && !park.offline{NavigationLink("historyEntry"){ResidentHistory(pet:current).id(park.profile?.id)}}
        if current.health != "departed" && current.health != "maintenance" && current.aquatic?.active != false {
        RoomGrowth(pet:current,player:player,covered:false,count:$patCount)
        if !park.offline { RoomChat(pet:current).id(current.habitat + String(park.profile?.guest == true)) }
        }
        if current.health != "departed", current.aquatic?.active != false, let owner=park.profile?.id {
            PlannedMeals(pet:current,owner:owner,revision:planRevision)
                .id(owner + "/" + current.id)
        }
        if current.health != "departed", current.aquatic == nil, !park.offline && park.certificates.contains(where:{$0.pet==pet.id}){NavigationLink("familyCircles"){CircleView(pet:current)}}
        if current.aquatic == nil { FamilyAgreement(pet:current) }
        else if current.aquatic?.active == false, let profile=park.profile, !profile.guest {
            NavigationLink(aquaticText("mine")){AquaticFollows(owner:profile.id)}
        }
    }.padding()}.task(id:current.habitat + "/" + current.health + "/" + String(phase == .active) + String(park.offline)){await monitorRoom()}.task(id:playBudget?.retry_at){if let b=playBudget,let t=b.retry_at,t>b.server_ms{try? await Task.sleep(for:.milliseconds(t-b.server_ms+100));if !Task.isCancelled,phase == .active{try? await refreshBudget()}}}.onDisappear{player?.pause();player=nil}

    .companionMode(isPresented: $companion, pet: current, player: player, online: video?.online == true && !park.offline)
    }
}
struct ReceiptView:View {
    let receipt:Receipt
    var source: String? = nil
    @State private var player:AVPlayer?
    @State private var link:URL?
    @State private var revoke = false
    @State private var revoked = false
    @State private var image:CGImage?
    @State private var remoteImage:URL?
    @State private var live:Receipt?
    @State private var loading=true
    @Environment(Park.self) var park
    @Environment(\.scenePhase) var phase
    private var playbackKey: String {
        let kind = park.receipts.first(where: { $0.id == receipt.id && $0.pet == receipt.pet })?.kind ?? "unavailable"
        return "\(park.profile?.id ?? "")/\(park.offline)/\(phase == .active)/\(kind)"
    }
    private func stopPlayback() {
        player?.pause()
        player?.replaceCurrentItem(with:nil)
        player=nil
    }
    var body:some View{
        ScrollView { VStack(spacing:15) {
            if let shown = live ?? (park.offline ? park.receipts.first(where: { $0.id == receipt.id && $0.pet == receipt.pet }) : nil) {
                ReceiptCaption(receipt: shown, source: source)
            }
            if (live ?? (park.offline ? receipt : nil))?.isGroupObservation == true { EmptyView() }
            else if let player {
                VideoPlayer(player:player)
                    .aspectRatio(16/9,contentMode:.fit)
            }
            else if let image {Image(decorative:image,scale:1).resizable().scaledToFit().accessibilityLabel("receipts")}
            else if let remoteImage{AsyncImage(url:remoteImage){im in im.resizable().scaledToFit()}placeholder:{ProgressView()}}
            else if loading{ProgressView()}else{ContentUnavailableView("receiptNotCached",systemImage:"externaldrive")}
            if let active = live, let owner = park.profile?.id, !park.offline {
                if let link { ShareLink(item: link) }
                else {
                    Button("share") {
                        Task { await park.action {
                            let shared: Shared = try await park.client.request(.share,
                                body: payload(["receipt_id":active.id]), owner:owner)
                            guard park.profile?.id == owner, live?.id == active.id else { return }
                            link = ShareRoute.link(path:shared.path);revoked=false
                        }}
                    }
                }
                if revoked { Text(aquaticText("revoked")).font(.footnote) }
                else {
                    Button(aquaticText("revoke"),role:.destructive){revoke=true}
                      .confirmationDialog(aquaticText("confirm"),isPresented:$revoke,titleVisibility:.visible) {
                          Button(aquaticText("revoke"),role:.destructive){
                              Task { await park.action {
                                 let _:Empty=try await park.client.request(.revokeReceiptShare,id:active.id,owner:owner)
                                 guard park.profile?.id==owner,live?.id==active.id else{return}
                                 link=nil;revoked=true
                              }}
                          }
                      }
                }
            }
        }.padding() }.task(id:playbackKey){
            revoked=false;revoke=false
            live=nil;link=nil;stopPlayback();remoteImage=nil;image=nil;loading=true;defer{if !Task.isCancelled{loading=false}}
            guard phase == .active,let owner=park.profile?.id else{return}
            if !park.offline {
                do { try await park.reloadReceipts() } catch { return }
                guard !Task.isCancelled,park.profile?.id==owner else{return}
                live=park.receipts.first{$0.id==receipt.id && $0.pet==receipt.pet}
            }
            let saved = park.offline ? park.receipts.first { $0.id == receipt.id && $0.pet == receipt.pet } : nil
            guard let current = live ?? saved, current.pet == receipt.pet else { return }
            guard !current.isGroupObservation else{return}
            let disk=await park.library.cached(current,for:owner)
            guard !Task.isCancelled,park.profile?.id==owner else{return}
            if current.kind=="video",let url=disk ?? (park.offline ? nil : current.media["landscape"]){player=AVPlayer(url:url)}
            else if let disk {
                let decoded = await Task.detached { CGImageSourceCreateWithURL(disk as CFURL,nil).flatMap { CGImageSourceCreateImageAtIndex($0,0,nil) } }.value
                guard !Task.isCancelled, park.profile?.id == owner else { return }
                image = decoded
            }
            else if !park.offline{remoteImage=current.media["image"]}
            if !park.offline && disk==nil {await park.library.store(current,for:owner)}
        }.onDisappear{stopPlayback()}
    }
}
struct DiaryView:View {
    let pet:Resident
    @Environment(Park.self) var park
    @State private var entries:[DiaryEntry]=[]
    var body:some View{List{ForEach(entries){entry in NavigationLink {FamilyDiary(pet:pet,entry:entry)} label:{VStack(alignment:.leading,spacing:8){Text(entry.day).font(.caption);Text(entry.localizedBody).lineLimit(2)}}};if entries.isEmpty{Text("emptyDiary")}}.navigationTitle("diary").task(id:park.offline){await refresh()}.refreshable{await refresh()}}
    func refresh()async{entries=await park.library.diary(pet:pet.id);guard !park.offline else{return};await park.action{let r:Items<DiaryEntry>=try await park.client.request(.diary,id:pet.id,authenticated:false);entries=r.items;await park.library.saveDiary(pet:pet.id,entries:r.items)}}
}
