import SwiftUI

struct ShopOption: Decodable, Identifiable {
    let sku,kind,value:String
    let cost:Int
    let owned,selected:Bool
    var id:String { sku }
}
struct GrowthFrame:ViewModifier {
    @Environment(Park.self) var park
    func body(content:Content)->some View {
        content.padding(5).overlay {
            if let frame=park.growth?.avatar_frame {
                Circle().stroke(frame=="mint" ? Color.mint : Color.pink,lineWidth:4)
            }
        }
    }
}
struct RewardShop:View {
    @Environment(Park.self) var park
    @State private var rows:[ShopOption]=[]
    @State private var busy=false
    @State private var pending:ShopOption?
    @State private var keys:[String:String]=[:]
    func load()async throws{
        let r:Items<ShopOption>=try await park.client.request(.growthShop)
        rows=r.items.filter { ["avatar_frame","frame","sticker","certificate"].contains($0.kind) }
    }
    func change(_ row:ShopOption){
        guard !busy else{return};busy=true
        Task {
            await park.action{
                if row.owned {
                    let _:Empty=try await park.client.request(.wear,body:payload(["sku":row.sku,"enabled":!row.selected]))
                } else {
                    let key=keys[row.sku] ?? UUID().uuidString;keys[row.sku]=key
                    let _:Empty=try await park.client.request(.exchange,body:payload(["sku":row.sku]),key:key)
                    keys[row.sku]=nil
                }
                await park.refreshGrowth()
                try await load()
                if row.kind=="certificate" {try await park.account()}
                park.banner=String(localized:"saved")
            }
            busy=false
        }
    }
    var body:some View{
        List{
            Section{Label(String(park.growth?.hearts ?? 0),systemImage:"heart.fill").foregroundStyle(.pink)
                Text("shopHelp").font(.caption)}
            ForEach(rows){row in
                HStack {
                    Text(LocalizedStringKey("item."+row.sku))
                    Spacer()
                    Button{if row.owned {change(row)}else{pending=row}}label:{
                        if row.owned{Text(row.selected ? "removeStyle":"useStyle")}
                        else {Label(String(row.cost),systemImage:"heart")}
                    }.buttonStyle(.bordered).disabled(busy || park.offline || (!row.owned && (park.growth?.hearts ?? 0)<row.cost))
                }
            }
        }.navigationTitle("heartShop").task{await park.action{try await load()}}
        .confirmationDialog("confirmExchange",isPresented:Binding(get:{pending != nil},set:{if !$0{pending=nil}}),presenting:pending){row in
            Button(String(format:String(localized:"spendHearts"),row.cost)){change(row)}
        }message:{row in Text(LocalizedStringKey("item."+row.sku))}
    }
}
