import SwiftUI

private struct StoryPoint: Decodable, Identifiable {
    let id, kind: String
    let at_ms: Double
    let grams: Int?
    var symbol: String {
        switch kind {
        case "arrival", "new_home": return "house.fill"
        case "first_climb": return "mountain.2.fill"
        case "weigh_in": return "scalemass.fill"
        case "adopted", "first_bond": return "heart.fill"
        case "first_meal", "first_snack": return "fork.knife"
        case "first_photo": return "camera.fill"
        case "diary": return "book.fill"
        default: return "leaf.fill"
        }
    }
}
private struct ResidentReport: Decodable {
    struct Measurement: Decodable { let grams: Int; let at_ms: Double }
    let month: String
    let meals, snacks, photos, bond_points, diaries_read, measurements: Int
    let first_weight, last_weight: Measurement?
    let weight_change_g: Int?
}
private func historyText(_ key: String) -> String {
    NSLocalizedString(key, tableName:"History", comment:"")
}
private enum HistoryClock {
    static var calendar: Calendar {
        var cal=Calendar(identifier:.gregorian)
        cal.timeZone=TimeZone(secondsFromGMT:0)!
        return cal
    }
    static func month(_ date: Date)->String {
        let c=calendar.dateComponents([.year,.month],from:date)
        return String(format:"%04d-%02d",c.year!,c.month!)
    }
    static func label(_ ms: Double)->String {
        let fmt=DateFormatter()
        fmt.calendar=calendar
        fmt.timeZone=calendar.timeZone
        fmt.setLocalizedDateFormatFromTemplate("yMMMd")
        return fmt.string(from:Date(timeIntervalSince1970:ms/1000))
    }
}

struct ResidentHistory: View {
    let pet: Resident
    @Environment(Park.self) var park
    @State private var points:[StoryPoint]=[]
    @State private var canLoadMore=false
    @State private var loading=false
    @State private var loadingMonth=false
    @State private var failedMonth:String?
    @State private var failedStoryPage:Bool?
    @State private var storyRevision=0
    @State private var reportRevision=0
    @State private var month=Date()
    @State private var report:ResidentReport?
    private var selected:String { HistoryClock.month(month) }
    private func cancelled(_ error:Error)->Bool {
        Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
    }
    private func loadStory(more:Bool=false)async {
        guard !Task.isCancelled, !more || !loading else{return}
        storyRevision += 1
        let revision=storyRevision
        loading=true
        failedStoryPage=nil
        defer {if storyRevision==revision {loading=false}}
        do {
            let q=more ? points.last.map{[URLQueryItem(name:"before",value:$0.id)]} ?? [] : []
            let page:Items<StoryPoint>=try await park.client.request(.timeline,id:pet.id,query:q)
            guard !Task.isCancelled, storyRevision==revision else{return}
            points=more ? points+page.items : page.items
            canLoadMore=page.items.count==60
        } catch {
            if storyRevision==revision && !cancelled(error) {failedStoryPage=more}
        }
    }
    private func loadMonth()async {
        guard !Task.isCancelled else{return}
        reportRevision += 1
        let revision=reportRevision, requested=selected
        loadingMonth=true
        failedMonth=nil
        defer {if reportRevision==revision {loadingMonth=false}}
        do {
            let data:ResidentReport=try await park.client.request(.monthlyReport,id:pet.id,query:[URLQueryItem(name:"month",value:requested)])
            if !Task.isCancelled && requested==selected && revision==reportRevision {report=data}
        } catch {
            if revision==reportRevision && requested==selected && !cancelled(error) {failedMonth=requested}
        }
    }
    private func shift(_ n:Int){
        if let date=HistoryClock.calendar.date(byAdding:.month,value:n,to:month){month=date}
    }
    private var reportSection:some View {
        Section(historyText("report")){
            HStack {
                Button{shift(-1)}label:{Image(systemName:"chevron.left")}.accessibilityLabel(historyText("previous")).disabled(selected<="1970-01")
                Spacer()
                Text(selected+" · UTC").monospacedDigit()
                Spacer()
                Button{shift(1)}label:{Image(systemName:"chevron.right")}.accessibilityLabel(historyText("next")).disabled(selected>=HistoryClock.month(Date()))
            }.buttonStyle(.borderless)
            if let r=report,r.month==selected {
                LabeledContent(historyText("meals"),value:String(r.meals))
                LabeledContent(historyText("snacks"),value:String(r.snacks))
                LabeledContent(historyText("photos"),value:String(r.photos))
                LabeledContent(historyText("diaries"),value:String(r.diaries_read))
                LabeledContent(historyText("bond"),value:"+\(r.bond_points)")
                if let first=r.first_weight,let last=r.last_weight,let delta=r.weight_change_g {
                    LabeledContent(historyText("change"),value:String(format:"%+d g",delta))
                    Text("\(HistoryClock.label(first.at_ms)) · \(first.grams) g → \(HistoryClock.label(last.at_ms)) · \(last.grams) g").font(.caption).foregroundStyle(.secondary)
                } else if let last=r.last_weight {
                    LabeledContent(historyText("singleWeight"),value:"\(last.grams) g")
                    Text(historyText("oneOnly")).font(.caption).foregroundStyle(.secondary)
                } else {
                    Text(historyText("noWeights")).font(.caption).foregroundStyle(.secondary)
                }
            } else if loadingMonth {ProgressView(historyText("loading"))}
            if failedMonth==selected {
                Text(historyText("reportFailed")).foregroundStyle(.secondary)
                Button(historyText("retry")){Task{await loadMonth()}}
            }
        }
    }
    private var storySection:some View {
        Section(historyText("timeline")){
            if points.isEmpty && !loading && failedStoryPage==nil {Text(historyText("empty")).foregroundStyle(.secondary)}
            ForEach(points){point in
                HStack(spacing:14){
                    ZStack{
                        Rectangle().fill(.green.opacity(0.25)).frame(width:3)
                        Image(systemName:point.symbol).font(.headline).foregroundStyle(.white)
                            .frame(width:36,height:36).background(.green,in:Circle())
                    }.frame(width:40).accessibilityHidden(true)
                    VStack(alignment:.leading,spacing:4){
                        Text(historyText(point.kind)).font(.headline)
                        Text(HistoryClock.label(point.at_ms)).font(.caption).foregroundStyle(.secondary)
                    }.padding(.vertical,14)
                    Spacer()
                    if let g=point.grams{Text("\(g) g").monospacedDigit()}
                }.listRowSeparator(.hidden).listRowInsets(.init(top:0,leading:16,bottom:0,trailing:16))
            }
            if loading {
                ProgressView(historyText("loadingStory"))
            } else if let more=failedStoryPage {
                Text(historyText("storyFailed")).foregroundStyle(.secondary)
                Button(historyText("retry")){Task{await loadStory(more:more)}}
            } else if canLoadMore {
                Button(historyText("more")){Task{await loadStory(more:true)}}
            }
        }
    }
    var body:some View {
        List {
            if let account = park.profile, !account.guest {
                NavigationLink {
                    CompanionWeekView(pet: pet, owner: account.id).id(account.id + "/" + pet.id)
                } label: {
                    Label(String(localized: "title", table: "CompanionWeek"), systemImage: "calendar")
                }
            }
            reportSection
            storySection
        }
            .navigationTitle(pet.name+" · "+historyText("timeline"))
            .task(id:selected){await loadMonth()}
            .task(id:pet.id){await loadStory()}
            .refreshable{await loadMonth();await loadStory()}
            .onDisappear{
                storyRevision += 1;reportRevision += 1
                loading=false;loadingMonth=false
            }
    }
}
