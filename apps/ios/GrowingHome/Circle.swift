import SwiftUI

private func circleText(_ key:String.LocalizationValue)->String{ String(localized:key,table:"Circle") }
private struct CirclePerson:Decodable,Identifiable {let id,nickname:String}
private struct CircleMember:Decodable,Identifiable {
    let id,nickname:String
    let following,follows_me,mine:Bool
}
private struct CircleFriend:Decodable,Identifiable {let id,nickname:String;let pets:[String]}
private struct CirclePage:Decodable {
    struct Welcome:Decodable {let nickname:String;let joined_ms:Double}
    struct Pinned:Decodable{let body,actor:String;let updated_ms:Double}
    struct Goal:Decodable{let week:String;let kind:String?;let count,target:Int;let completed:Bool;let friends:[CirclePerson]}
    let members:[CircleMember]
    let welcomes:[Welcome]
    let announcement:Pinned?
    let goal:Goal
}
private struct CircleLine:Decodable,Identifiable{let id,body,nickname:String;let mine:Bool;let ts:Double}
private struct CircleHistory:Decodable{let items:[CircleLine];let next_cursor:String?}
private struct CircleRanking:Decodable{
    struct Entry:Decodable{let rank,score:Int;let nickname:String?}
    let visibility,week:String
    let items:[Entry]
}
private struct CirclePost:Decodable{let state:String}

struct CircleDirectory: View {
    @Environment(Park.self) private var park
    @State private var friends:[CircleFriend]=[]
    private func reload() async{
        guard !park.offline,park.profile?.guest==false else{friends=[];return}
        await park.action{
            let result:Items<CircleFriend>=try await park.client.request(.circleFriends)
            friends=result.items
        }
    }
    var body:some View{
        List{
            Section(circleText("myCircles")){
                if park.certificates.isEmpty{Text(circleText("noCircle")).foregroundStyle(.secondary)}
                ForEach(park.certificates,id:\.pet){c in
                    if let p=park.pets.first(where:{$0.id==c.pet}){
                        NavigationLink{CircleView(pet:p)}label:{Label(p.name,systemImage:"person.3.fill")}
                    }
                }
            }
            Section(circleText("following")){
                if friends.isEmpty{Text(circleText("noFriends")).foregroundStyle(.secondary)}
                ForEach(friends){f in
                    NavigationLink{CommunityGarden(authorID:f.id)}label:{
                        VStack(alignment:.leading,spacing:6){
                            Text(f.nickname).font(.headline)
                            let names=f.pets.compactMap{id in park.pets.first(where:{$0.id==id})?.name}
                            if !names.isEmpty{Text(names.joined(separator:" · ")).font(.subheadline).foregroundStyle(.secondary)}
                        }
                    }
                }
            }
        }.navigationTitle(circleText("circleTitle")).task{await reload()}.refreshable{await reload()}
    }
}
struct CircleView:View {
    let pet:Resident
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var page:CirclePage?
    @State private var board:CircleRanking?
    @State private var lines:[CircleLine]=[]
    @State private var cursor:String?
    @State private var loadingOlder=false
    @State private var tab=0
    @State private var draft=""
    @State private var busy=false
    @State private var revision=0
    @State private var unavailable=false
    @State private var offlineMessage=false
    private func reload() async throws{
        revision+=1
        let request=revision
        guard !park.offline,park.profile?.guest==false else{page=nil;lines=[];board=nil;return}
        do{
            let fresh:CirclePage=try await park.client.request(.circle,id:pet.id)
            let ranking:CircleRanking=try await park.client.request(.circleLeaderboard,id:pet.id)
            let messages:CircleHistory=try await park.client.request(.familyMessages,id:pet.id)
            guard !Task.isCancelled,request==revision else{return}
            page=fresh;board=ranking;lines=messages.items;cursor=messages.next_cursor;unavailable=false;offlineMessage=false
        }catch{
            guard request==revision,!Task.isCancelled else{return}
            page=nil;lines=[];board=nil
            if let error=error as? APIError,error.error.code=="NOT_FOUND"{unavailable=true;return}
            offlineMessage=true;throw error
        }
    }
    private func loadOlder() async{
        guard let cursor,!loadingOlder else{return}
        let request=revision
        loadingOlder=true
        defer{loadingOlder=false}
        await park.action{
            let result:CircleHistory=try await park.client.request(.familyMessages,id:pet.id,query:[.init(name:"cursor",value:cursor)])
            guard request==revision,!Task.isCancelled else{return}
            var seen=Set(lines.map(\.id))
            lines+=result.items.filter{seen.insert($0.id).inserted}
            self.cursor=result.next_cursor
        }
    }
    private func watch() async{
        guard phase == .active,!park.offline,park.profile?.guest==false else{return}
        await park.action{try await reload()}
        while !Task.isCancelled && !unavailable{
            do{try await park.client.events(habitat:pet.habitat){type in
                if ["subscribed","family.changed","community.changed"].contains(type) {try? await reload()}
                if type=="feeding.finished" || type=="pat.count" {
                    await scheduleProgress()
                }
            }} catch{if Task.isCancelled{return};try? await Task.sleep(for:.seconds(2))}
        }
    }
    @State private var scheduledRefresh:Task<Void,Never>?
    private func scheduleProgress() {
        guard scheduledRefresh==nil else{return}
        scheduledRefresh=Task {
            defer{scheduledRefresh=nil}
            // Group multiple live reactions into one fetch, even during continuous tapping.
            try? await Task.sleep(for:.seconds(2))
            guard !Task.isCancelled, phase == .active, !unavailable,!park.offline else{return}
            try? await reload()
        }
    }
    private func perform(_ f:@escaping @MainActor ()async throws->Void){
        if busy{return};busy=true
        Task{
            defer{busy=false}
            await park.action{try await f();try await reload()}
        }
    }
    private func send(){
        let original=draft
        let body=original.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !body.isEmpty,body.utf16.count<=300 else{return}
        perform{
            let sent:CirclePost=try await park.client.request(.familyMessage,id:pet.id,body:payload(["body":body]))
            if sent.state=="pending"{park.banner=String(localized:"reviewPending")}
            if draft==original{draft=""}
        }
    }
    private func updatePrivacy(_ choice:String){
        guard choice != board?.visibility else{return}
        perform{let _:Empty=try await park.client.request(.circlePrivacy,id:pet.id,body:payload(["visibility":choice]))}
    }
    @ViewBuilder private func summary(_ data:CirclePage)->some View{
        if let a=data.announcement{
            Section{
                Label(a.actor=="keeper" ? circleText("keeper"):circleText("official"),systemImage:"pin.fill").font(.caption.bold())
                Text(a.body)
                Text(Date(timeIntervalSince1970:a.updated_ms/1000),format:.dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
            }
        }
        Section(circleText("weekGoal")){
            VStack(alignment:.leading,spacing:8){
                Text(String(format:data.goal.kind=="treat" ? circleText("togetherTreats"):circleText("together"),data.goal.count,data.goal.target)).font(.headline)
                ProgressView(value:min(Double(data.goal.count),Double(data.goal.target)),total:Double(data.goal.target))
                if data.goal.kind=="treat"{Text(circleText("treatRule")).font(.caption).foregroundStyle(.secondary)}
                if data.goal.completed{Label(circleText("achieved"),systemImage:"medal.fill")}
                if !data.goal.friends.isEmpty{
                    Text(circleText("withFriends")+" · "+data.goal.friends.map(\.nickname).joined(separator:" · ")).font(.caption)
                }
            }
        }
    }
    @ViewBuilder private func conversation(_ data:CirclePage)->some View{
        if !data.welcomes.isEmpty {
            Section(circleText("newMembers")){
                ForEach(Array(data.welcomes.enumerated()),id:\.offset){_,item in
                    Label(String(format:circleText("welcome"),item.nickname),systemImage:"hand.wave.fill").font(.subheadline)
                }
            }
        }
        Section(circleText("messages")){
            HStack{
                TextField(circleText("compose"),text:$draft,axis:.vertical).lineLimit(1...5)
                Button(circleText("send"),action:send).disabled(busy || draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || draft.trimmingCharacters(in:.whitespacesAndNewlines).utf16.count>300)
            }.disabled(park.offline)
            if lines.isEmpty {Text(circleText("emptyMessages")).foregroundStyle(.secondary)}
            ForEach(lines){message in
                VStack(alignment:.leading,spacing:6){
                    HStack{
                        Text(message.nickname).font(.headline)
                        Spacer()
                        Text(Date(timeIntervalSince1970:message.ts/1000),format:.dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
                        if !message.mine{
                            Menu{
                                Button("report"){
                                    perform{
                                        let _:Empty=try await park.client.request(.report,body:payload(["post_id":message.id,"reason":"Family member requested review"]))
                                        park.banner=String(localized:"reviewPending")
                                    }
                                }
                                Button(circleText("block"),role:.destructive){
                                    perform{let _:Empty=try await park.client.request(.hideAuthor,id:message.id,body:payload())}
                                }
                            }label:{Image(systemName:"ellipsis.circle").accessibilityLabel(circleText("moderation"))}
                        }
                    }
                    Text(message.body)
                }
            }
            if cursor != nil{
                Button(circleText("older")){Task{await loadOlder()}}.disabled(loadingOlder)
            }
        }
    }
    @ViewBuilder private func memberList(_ data:CirclePage)->some View{
        Section(circleText("members")){
            ForEach(data.members){m in
                HStack{
                    if m.mine{Label(m.nickname,systemImage:"person.crop.circle.fill")}
                    else{
                        NavigationLink{CommunityGarden(authorID:m.id)}label:{Text(m.nickname)}
                        Button(m.following ? circleText("unfollow"):circleText("follow")){
                            perform{
                                let _:Empty=try await park.client.request(m.following ? .unfollowUser:.followUser,id:m.id,body:m.following ? nil:payload())
                            }
                        }.buttonStyle(.bordered).disabled(busy)
                    }
                }
            }
        }
    }
    @ViewBuilder private func ranking(_ b:CircleRanking)->some View{
        Section{
            Picker(circleText("myVisibility"),selection:Binding(get:{b.visibility},set:updatePrivacy)){
                Text(circleText("named")).tag("named")
                Text(circleText("anonymous")).tag("anonymous")
                Text(circleText("off")).tag("off")
            }.disabled(busy)
            Text(circleText("scoring")).font(.caption).foregroundStyle(.secondary)
        }
        Section(circleText("leaderboard")+" · "+b.week){
            if b.items.isEmpty{Text(circleText("emptyBoard")).foregroundStyle(.secondary)}
            ForEach(Array(b.items.enumerated()),id:\.offset){_,row in
                HStack{
                    Text("#\(row.rank)").monospacedDigit().foregroundStyle(.secondary)
                    Text(row.nickname ?? circleText("anonymousMember"))
                    Spacer()
                    Text(String(row.score)).bold().monospacedDigit()
                }
            }
        }
    }
    var body:some View {
        List{
            if unavailable {Text(circleText("noCircle"))}
            else if park.offline || offlineMessage{Text(circleText("unavailable"))}
            else if let page,let board {
                summary(page)
                Picker(circleText("circleTitle"),selection:$tab){
                    Text(circleText("messages")).tag(0)
                    Text(circleText("members")).tag(1)
                    Text(circleText("leaderboard")).tag(2)
                }.pickerStyle(.segmented)
                switch tab{
                case 1:memberList(page)
                case 2:ranking(board)
                default:conversation(page)
                }
            }else{ProgressView()}
        }
        .navigationTitle(pet.name+" · "+circleText("circleTitle"))
        .onDisappear { scheduledRefresh?.cancel() }
        .onChange(of:park.profile?.id){_,_ in
            revision+=1
            page=nil;board=nil;lines=[];cursor=nil;draft=""
        }
        .task(id:String(phase == .active)+String(park.offline)+(park.profile?.id ?? "")){await watch()}
        .refreshable{await park.action{try await reload()}}
    }
}
