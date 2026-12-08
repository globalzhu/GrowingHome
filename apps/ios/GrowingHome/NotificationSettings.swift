import SwiftUI

private func notificationText(_ key:String)->String {
    NSLocalizedString(key,tableName:"NotificationSettings",comment:"")
}
private struct PushChoices: Codable {
    var transaction,relationship,activity:Bool
    var time_zone:String
    var quiet_start,quiet_end,daily_limit:Int
    var muted_pets:[String]
}
private struct DeliveryRow: Decodable, Identifiable {
    let id,kind,category,channel,state:String
    let pet,reason:String?
    let created_ms:Double
}
private struct DeliveryLog: View {
    @Environment(Park.self) var park
    @State private var rows:[DeliveryRow]=[]
    @State private var loading=true
    func load()async{
        defer{loading=false}
        await park.action{
            let page:Items<DeliveryRow>=try await park.client.request(.notificationDeliveries)
            rows=page.items.filter { companionNotice($0.kind) }
        }
    }
    var body:some View{
        List{
            Text(notificationText("simOnly")).font(.footnote).foregroundStyle(.secondary)
            if loading {ProgressView()}
            else if rows.isEmpty{Text(notificationText("empty"))}
            ForEach(rows){row in
                VStack(alignment:.leading,spacing:6){
                    HStack{
                        Text(notificationText(row.channel)).font(.headline)
                        Spacer()
                        Text(notificationText(row.state)).font(.subheadline)
                    }
                    Text(NSLocalizedString(row.kind,tableName:"NotificationSettings",value:NSLocalizedString(row.kind,comment:""),comment:""))
                    if let id=row.pet,let pet=park.pets.first(where:{$0.id==id}){Text(pet.name)}
                    if let reason=row.reason {Text(notificationText(reason)).foregroundStyle(.secondary)}
                    Text(Date(timeIntervalSince1970:row.created_ms/1000),format:.dateTime.year().month().day().hour().minute()).font(.caption).foregroundStyle(.secondary)
                }
            }
        }.navigationTitle(notificationText("deliveries")).task{await load()}.refreshable{await load()}
    }
}
struct NotificationSettings: View {
    @Environment(Park.self) var park
    @State private var value:PushChoices?
    @State private var busy=false
    @State private var loaded=false
    private func load()async {
        await park.action {value=try await park.client.request(.notificationSettings)}
        loaded=true
    }
    private func save(_ choices:PushChoices){
        busy=true
        Task{
            await park.action{
                let _:Empty=try await park.client.request(.updateNotificationSettings,body:JSONEncoder().encode(choices))
                park.banner=String(localized:"saved")
            }
            busy=false
        }
    }
    private func hours(_ key:String,_ binding:Binding<Int>)->some View{
        Picker(notificationText(key),selection:binding){
            ForEach(0..<24,id:\.self){hour in Text(String(format:"%02d:00",hour)).tag(hour)}
        }
    }
    private func enabled(_ id:String,_ choices:Binding<PushChoices>)->Binding<Bool>{
        Binding(get:{!choices.wrappedValue.muted_pets.contains(id)},set:{on in
            choices.wrappedValue.muted_pets.removeAll{$0==id}
            if !on{choices.wrappedValue.muted_pets.append(id)}
        })
    }
    var body:some View{
        Form{
            if let choices=Binding($value){
                Section(notificationText("types")){
                    Toggle(notificationText("transaction"),isOn:choices[dynamicMember:\.transaction])
                    Toggle(notificationText("relationship"),isOn:choices.relationship)
                    Toggle(notificationText("activity"),isOn:choices.activity)
                    Text(notificationText("channels")).font(.footnote).foregroundStyle(.secondary)
                }
                Section(notificationText("frequency")){
                    Stepper(value:choices.daily_limit,in:0...12){
                        Text(String(format:notificationText("limit"),choices.wrappedValue.daily_limit))
                    }
                    hours("start",choices.quiet_start)
                    hours("end",choices.quiet_end)
                    Picker(notificationText("zone"),selection:choices.time_zone){
                        ForEach(Array(Set([choices.wrappedValue.time_zone,TimeZone.current.identifier,"UTC"])).sorted(),id:\.self){zone in Text(zone).tag(zone)}
                    }
                    Text(notificationText("quietHelp")).font(.footnote).foregroundStyle(.secondary)
                }
                Section(notificationText("residents")){
                    ForEach(park.pets.filter { $0.health != "departed" }){pet in Toggle(pet.name,isOn:enabled(pet.id,choices))}
                }
                Button("save"){save(choices.wrappedValue)}.disabled(park.offline)
                #if DEBUG
                NavigationLink(notificationText("deliveries")){DeliveryLog()}
                #endif
            }else if loaded{
                Button(notificationText("retry")){Task{await load()}}
            }else{ProgressView()}
        }.disabled(busy).navigationTitle(notificationText("title")).task{if !loaded{await load()}}
    }
}
