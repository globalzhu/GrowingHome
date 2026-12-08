import SwiftUI

private struct ChatLine:Decodable,Identifiable {
    let id,nickname,body:String
    let mine:Bool?
}
private struct BlockedName:Decodable,Identifiable {let id,nickname:String}
private struct SendResult:Decodable {let id,state:String}
struct RoomChat:View {
    let pet:Resident
    @Environment(Park.self) var park
    @State private var lines:[ChatLine]=[]
    @State private var hidden:[BlockedName]=[]
    @State private var draft=""
    @State private var sending=false
    @State private var expanded=false
    @State private var revision=0
    var member:Bool{park.profile?.guest==false}
    func load()async throws{
        guard expanded,!park.offline else{return}
        revision+=1;let key=revision
        let r:Items<ChatLine>=try await park.client.request(member ? .roomMessages:.chat,id:pet.habitat,authenticated:member)
        if revision==key{lines=r.items}
    }
    func blocked()async throws{
        guard member else{return}
        let r:Items<BlockedName>=try await park.client.request(.blockedAuthors)
        hidden=r.items
    }
    func submit(_ action:@escaping @MainActor ()async throws->Void){
        guard !sending else{return};sending=true
        Task{await park.action{try await action();try await load()};sending=false}
    }
    var body:some View{
        DisclosureGroup("roomMessages",isExpanded:$expanded){
            if member{
                HStack{
                    TextField("chatPrompt",text:$draft)
                    Button("sendChat"){
                        let message = draft
                        submit{
                            let r:SendResult=try await park.client.request(.say,id:pet.habitat,body:payload(["body":message]))
                            if r.state=="pending"{park.banner=String(localized:"reviewPending")}
                            if draft == message { draft="" }
                        }
                    }.disabled(sending || draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || draft.utf16.count>140 || park.offline)
                }
                Text("chatSlow").font(.caption)
            }
            ForEach(lines){m in
                HStack{Text(m.nickname).bold();Text(m.body);Spacer()
                    if member && m.mine != true{
                        Menu{
                            Button("blockChat"){submit{let _:Empty=try await park.client.request(.hideAuthor,id:m.id,body:payload());try await blocked()}}
                            Button("report"){submit{let _:Empty=try await park.client.request(.report,body:payload(["post_id":m.id,"reason":"Chat review"]));park.banner=String(localized:"reviewPending")}}
                        }label:{Image(systemName:"ellipsis.circle")}
                    }
                }
            }
            ForEach(hidden){h in Button{submit{let _:Empty=try await park.client.request(.unblockAuthor,id:h.id);try await blocked()}}label:{Label(h.nickname,systemImage:"person.crop.circle.badge.plus")}.accessibilityHint("unblockChat")}
        }.task(id:expanded){if expanded{await park.action{try await load();try await blocked()}}}
        .onReceive(NotificationCenter.default.publisher(for:Notification.Name("ghChatChanged"))){_ in if expanded{Task{try? await load()}}}
    }
}
