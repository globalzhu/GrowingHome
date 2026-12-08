import SwiftUI
import ImageIO

func residentText(_ key: String, fallback: String = "") -> String {
    NSLocalizedString(key, tableName:"Residents", value:fallback, comment:"")
}
private func titleForZone(_ zone: String) -> String {
    NSLocalizedString(zone, value:zone, comment:"")
}
private func speciesName(_ pet: Resident) -> String {
    residentText("species." + pet.species, fallback:pet.species)
}
private func subtitle(_ pet: Resident, _ facts: ResidentFacts) -> String {
    var labels = [facts.breed.isEmpty ? speciesName(pet) : facts.breed]
    if facts.sex != "unknown" { labels.append(residentText(facts.sex)) }
    if let m = facts.age_months {
        let age = m < 12 ? String(format:residentText("months"),m) :
            String(format:residentText("yearsMonths"),m/12,m%12)
        labels.append(facts.age_estimated ? String(format:residentText("estimated"),age) : age)
    }
    return labels.joined(separator:" · ")
}
private struct Avatar: View {
    let id: String?
    let size: CGFloat
    @Environment(Park.self) private var park
    @State private var avatar: CGImage?
    @State private var shown: String?
    @Environment(\.scenePhase) private var phase
    private struct Photo: Decodable { let image_base64: String }
    var body: some View {
        Group {
            if shown == id,let avatar { Image(decorative:avatar,scale:1).resizable().scaledToFill() }
            else { Image(systemName:"pawprint.fill").font(.title2).foregroundStyle(.tint) }
        }
        .frame(width:size,height:size).background(.green.opacity(0.12)).clipShape(Circle()).accessibilityHidden(true)
        .task(id:(id ?? "") + String(phase == .active) + String(park.offline)) {
            avatar = nil; shown = nil
            guard let id,phase == .active,!park.offline,
                  let photo: Photo = try? await park.client.request(.residentAvatar,id:id,authenticated:false),
                  !Task.isCancelled, let data = Data(base64Encoded: photo.image_base64),
                  let src = CGImageSourceCreateWithData(data as CFData,nil),
                  let image = CGImageSourceCreateThumbnailAtIndex(src,0,[
                    kCGImageSourceCreateThumbnailFromImageAlways:true,
                    kCGImageSourceThumbnailMaxPixelSize:320,
                    kCGImageSourceCreateThumbnailWithTransform:true
                  ] as CFDictionary) else { return }
            avatar = image; shown = id
        }
    }
}

struct Directory: View {
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var list: [DirectoryEntry] = []
    @State private var query = ""
    @State private var zone = ""
    @State private var status = ""
    @State private var tag = ""
    @State private var least = false
    @State private var failure = false
    @State private var ready = false
    @State private var revision = UUID()
    private var filtered: [DirectoryEntry] {
        let rows = list.filter { row in
            let term = speciesName(row.pet).localizedCaseInsensitiveContains(query) ? "" : query
            return row.matches(search:term,zone:zone,status:status,tag:tag)
        }
        if !least { return rows }
        return rows.sorted { ($0.counts.adopter_count,$0.id) < ($1.counts.adopter_count,$1.id) }
    }
    private var filterActive: Bool { !query.isEmpty || !zone.isEmpty || !status.isEmpty || !tag.isEmpty || least }
    var body: some View {
        List {
            Section {
                Picker(residentText("zone"),selection:$zone) {
                    Text(residentText("all")).tag("")
                    ForEach(Set(list.map(\.pet.zone)).sorted(),id:\.self) { z in Text(titleForZone(z)).tag(z) }
                }
                Picker(residentText("state"),selection:$status) {
                    Text(residentText("all")).tag("")
                    ForEach(["live","quiet","resting","away","maintenance","offline","departed"],id:\.self) { state in
                        Text(residentText(state)).tag(state)
                    }
                }
                if list.contains(where:{ !$0.facts.tags.isEmpty }) {
                    Picker(residentText("tags"),selection:$tag) {
                        Text(residentText("all")).tag("")
                        ForEach(Set(list.flatMap(\.facts.tags)).sorted(),id:\.self) { t in Text(verbatim:t).tag(t) }
                    }
                }
                Toggle(residentText("least"),isOn:$least)
                if filterActive { Button(residentText("reset")) { query="";zone="";status="";tag="";least=false } }
            }
            if failure {
                Text(residentText("failed"));Button("retry") { Task { await load() } }
            } else if !ready { ProgressView() }
            else if filtered.isEmpty { Text(residentText("empty")) }
            ForEach(filtered) { row in
                NavigationLink { Room(pet:row.pet) } label: {
                    HStack(spacing:12) {
                        Avatar(id:row.facts.photo_id,size:58)
                        VStack(alignment:.leading,spacing:4) {
                            Text(verbatim:row.pet.name).font(.headline)
                            Text(subtitle(row.pet,row.facts)).font(.subheadline)
                            Text(residentText(row.state) + " · " + String(format:residentText("families"),row.counts.adopter_count))
                                .font(.footnote).foregroundStyle(.secondary)
                            if !row.facts.tags.isEmpty { Text(verbatim:row.facts.tags.joined(separator:" · ")).font(.footnote) }
                        }
                    }.padding(.vertical,4)
                }
            }
        }.navigationTitle("directory").searchable(text:$query)
        .task(id:String(phase == .active)+String(park.offline)) { if phase == .active { await load() } }
        .refreshable { await load() }
    }
    private func load() async {
        let key = UUID()
        revision = key
        do {
            let result: Items<DirectoryEntry> = try await park.client.request(.pets,authenticated:false)
            guard !Task.isCancelled,key == revision else { return }
            if !result.items.contains(where:{ $0.facts.tags.contains(tag) }) { tag = "" }
            if !result.items.contains(where:{ $0.pet.zone == zone }) { zone = "" }
            list = result.items; failure = false; ready = true
        } catch { if !Task.isCancelled,key == revision { list = []; failure = true } }
    }
}

struct ResidentCard: View {
    let record: ResidentRecord
    var body: some View {
        VStack(alignment:.leading,spacing:12) {
            NavigationLink {
                ResidentDetails(id:record.pet.id)
            } label: {
                HStack(spacing:12) {
                    Avatar(id:record.facts.photo_id,size:64)
                    VStack(alignment:.leading,spacing:5) {
                        Text(subtitle(record.pet,record.facts)).font(.headline)
                        if !record.facts.tags.isEmpty { Text(verbatim:record.facts.tags.joined(separator:" · ")).font(.callout) }
                        Text(residentText("profile")).foregroundStyle(.tint).font(.subheadline.bold())
                    }
                    Spacer()
                    Image(systemName:"chevron.right").foregroundStyle(.secondary)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            if !record.welfare.public_note.isEmpty { Text(verbatim:record.welfare.public_note) }
            if let end = record.welfare.return_ms,record.pet.health == "away" {
                Text(String(format:residentText("return"),Date(timeIntervalSince1970:Double(end)/1000).formatted(date:.abbreviated,time:.shortened))).font(.callout)
            }
        }.padding().background(.quaternary,in:.rect(cornerRadius:18))
    }
}

private struct ResidentDetails: View {
    let id: String
    @State private var detail: ResidentRecord?
    @State private var failed = false
    @State private var sequence = UUID()
    @State private var watching: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    var body: some View {
        List {
            if let detail {
                if detail.pet.health == "departed" { ResidentMemorial(petID:id) }
                else {
                    Section {
                        HStack {
                            Avatar(id:detail.facts.photo_id,size:80)
                            VStack(alignment:.leading) {
                                Text(verbatim:detail.pet.name).font(.title2.bold())
                                Text(subtitle(detail.pet,detail.facts))
                            }
                        }
                        if let arrival = detail.facts.arrival { LabeledContent(residentText("arrival"),value:arrival) }
                        if !detail.facts.intro.isEmpty { Text(verbatim:detail.facts.intro) }
                        if !detail.welfare.public_note.isEmpty { Text(verbatim:detail.welfare.public_note) }
                    }
                    BudgetDetails(b:detail.welfare)
                    Section(residentText("health")) {
                        if detail.health.isEmpty { Text(residentText("noHealth")) }
                        ForEach(Array(detail.health.enumerated()),id:\.offset) { _,item in
                            VStack(alignment:.leading,spacing:4) {
                                Text(residentText(item.kind)).font(.headline)
                                Text(item.day + " · " + residentText(item.public_summary)).font(.footnote)
                                if let g = item.grams { Text(String(format:residentText("grams"),g)) }
                            }
                        }
                    }
                }
            } else if failed {
                Text(residentText("failed"))
                Button("retry"){Task { await load() }}
            } else { ProgressView() }
        }.navigationTitle(residentText("profile"))
        .task(id:String(phase == .active)+String(park.offline)) {
            if phase == .active { await load() } else { detail = nil; watching = nil }
        }
        .task(id:watching) {
            guard let habitat = watching else { return }
            while !Task.isCancelled {
                do {
                    try await park.client.events(habitat:habitat) { event in
                        if ["state","subscribed","feeding.finished"].contains(event) { await load() }
                    }
                } catch { if !Task.isCancelled { try? await Task.sleep(for:.seconds(3)) } }
            }
        }
        .refreshable { await load() }
    }
    private func load() async {
        let key=UUID();sequence=key
        do {
            let value:ResidentRecord = try await park.client.request(.pet,id:id,authenticated:false)
            guard !Task.isCancelled,key == sequence,value.pet.id == id else {return}
            detail=value;failed=false;watching=value.pet.habitat
        } catch { if !Task.isCancelled,key == sequence { detail=nil;failed=true } }
    }
}

private struct BudgetDetails: View {
    let b: ResidentRecord.Budget
    private func line(_ key:String,_ used:Int,_ limit:Int) -> some View {
        VStack(alignment:.leading,spacing:6){
            LabeledContent(residentText(key),value:"\(used) / \(limit)")
            if limit > 0 { ProgressView(value:Double(min(used,limit)),total:Double(limit)) }
        }.accessibilityElement(children:.combine)
    }
    var body: some View {
        Section {
            LabeledContent(residentText("meals"),value:String(b.usage.meals))
            line("snacks",b.usage.snacks,b.usage.limit)
            if b.play_daily_seconds > 0 || b.usage.play_seconds > 0 { line("play",b.usage.play_seconds,b.play_daily_seconds) }
            if b.voice_per_hour > 0 || b.usage.voice_hour > 0 { line("voice",b.usage.voice_hour,b.voice_per_hour) }
            if b.quiet_start != b.quiet_end {
                LabeledContent(residentText("hours"),value:String(format:"%02d:00 – %02d:00 UTC",b.quiet_start,b.quiet_end))
            }
        } header: { Text(residentText("budget")) } footer: { Text(residentText("utc")) }
        Section {
            if b.ledger.isEmpty { Text(residentText("noServings")) }
            ForEach(Array(b.ledger.enumerated()),id:\.offset) { _,entry in
                HStack {
                    Text(residentText(entry.kind))
                    Spacer()
                    if let g=entry.grams { Text(String(format:residentText("grams"),g)) }
                    Text(Date(timeIntervalSince1970:Double(entry.served_ms)/1000),style:.time)
                }
            }
        } header: {Text(residentText("ledger"))} footer:{Text(residentText("ledgerNote"))}
    }
}
