import SwiftUI

private func weekText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "CompanionWeek", comment: "")
}

struct CompanionWeekView: View {
    let pet: Resident
    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var report: CompanionWeek?
    @State private var entries: [DiaryEntry] = []
    @State private var clips: [Receipt] = []
    @State private var failed = false
    @State private var revision = UUID()

    private var active: Bool { park.profile?.id == owner && park.profile?.guest == false }
    var body: some View {
        ScrollViewReader { proxy in
            reportBody(proxy)
        }
    }
    private func reportBody(_ proxy: ScrollViewProxy) -> some View {
        List {
            if !active { Text("signInAgain") }
            else if park.offline || failed {
                Text(weekText("failed"))
                Button("retry") { Task { await load() } }.disabled(park.offline)
            } else if let report {
                Section {
                    Text(report.name).font(.title2.bold())
                    Text(report.from_day + " – " + report.to_day + " · UTC").font(.callout)
                    LabeledContent(weekText("asOf")) {
                        Text(Date(timeIntervalSince1970: Double(report.as_of_ms)/1000),
                             format: .dateTime.month().day().hour().minute())
                    }
                    if report.simulation { Text(weekText("simulation")).foregroundStyle(.secondary) }
                }
                Section {
                    if report.summary.isEmpty { Text(weekText("emptySummary")) }
                    ForEach(report.summary) { line in
                        let facts = report.citations(for:line)
                        if !facts.isEmpty && facts.count == line.sources.count {
                            DisclosureGroup {
                                ForEach(facts) { fact in
                                    Button { proxy.scrollTo(fact.id, anchor:.center) } label: {
                                        Label(weekText(fact.kind) + " · " + fact.day + " " + utcTime(fact.at_ms), systemImage:fact.symbol)
                                    }.buttonStyle(.borderless)
                                }
                            } label: {
                                VStack(alignment:.leading, spacing:6) {
                                    Text(Locale.current.language.languageCode?.identifier == "zh" ? line.text : line.text_en)
                                    Text(String(format:weekText("sources"),facts.count)).font(.caption).foregroundStyle(.secondary)
                                }.padding(.vertical,4)
                            }
                        }
                    }
                } header: { Text(weekText("summary")) } footer: { Text(weekText("extract")) }
                ForEach(report.items) { item in
                    Section(item.day + " · UTC") {
                        Label(weekText(item.kind), systemImage: item.symbol).font(.headline).id(item.id)
                        if let grams = item.grams { Text("\(grams) g").monospacedDigit() }
                        if let outcome = item.outcome { Text(weekText("outcome." + outcome)) }
                        Text(weekText(item.origin)).font(.caption).foregroundStyle(.secondary)
                        source(item)
                    }
                }
                if !report.missing.isEmpty {
                    Section(weekText("missing")) {
                        ForEach(report.missing, id: \.self) { kind in
                            Text(weekText("missing." + kind)).font(.callout).foregroundStyle(.secondary)
                        }
                    }
                }
            } else { ProgressView() }
        }
        .navigationTitle(weekText("title"))
        .task(id: "\(active)/\(park.offline)/\(phase == .active)") {
            guard active, !park.offline, phase == .active else {
                revision = UUID(); report = nil; entries = []; clips = []; return
            }
            await load()
        }.refreshable { await load() }
    }

    private func diary(_ fact: CompanionWeek.Fact) -> DiaryEntry? {
        guard var entry = entries.first(where: { $0.day == fact.source_id && $0.day == fact.day }) else { return nil }
        entry.photos = (entry.photos ?? []).filter { fact.photo_ids.contains($0) }
        return entry
    }
    @ViewBuilder private func source(_ fact: CompanionWeek.Fact) -> some View {
        if fact.kind == "diary" {
            if let entry = diary(fact) {
                NavigationLink(weekText("diaryLink")) { FamilyDiary(pet: pet, entry: entry) }
            } else { Text(weekText("unavailable")) }
        } else if fact.kind == "anniversary" {
            NavigationLink(weekText("cardLink")) { AnniversaryDetail(id: fact.source_id) }
        } else if fact.kind == "receipt" {
            if fact.hasMedia || fact.media_kind == "group_observation", let clip = clips.first(where: { $0.id == fact.source_id && $0.pet == pet.id }) {
                NavigationLink(fact.media_kind == "group_observation" ? aquaticText("proof") : weekText("clipLink")) { ReceiptView(receipt: clip, source: fact.origin == "simulation" ? "archive" : "verified") }
            } else { Text(weekText("unavailable")) }
        } else {
            NavigationLink(weekText(fact.kind == "witness" ? "planLink" : "recordLink")) {
                WeekSourceView(fact:fact, pet:pet.id, owner:owner)
            }
        }
    }

    private func load() async {
        guard active, !park.offline, phase == .active else { return }
        let key = UUID()
        revision = key
        failed = false
        do {
            let result: CompanionWeek = try await park.client.request(.companionWeek, id: pet.id, owner: owner)
            guard !Task.isCancelled, active, revision == key else { return }
            guard result.pet == pet.id else { failed = true; return }
            var diaries: [DiaryEntry] = [], receipts: [Receipt] = []
            if result.items.contains(where: { $0.kind == "diary" }) {
                let list: Items<DiaryEntry>? = try? await park.client.request(.diary, id: pet.id, authenticated: false)
                diaries = list?.items ?? []
            }
            if result.items.contains(where: { $0.hasMedia || $0.media_kind == "group_observation" }) {
                let list: Items<Receipt>? = try? await park.client.request(.receipts, owner: owner)
                receipts = list?.items ?? []
            }
            guard !Task.isCancelled, active, revision == key else { return }
            report = result; entries = diaries; clips = receipts
        } catch {
            if !Task.isCancelled && active && revision == key { failed = true; report = nil }
        }
    }
}


private func utcTime(_ ms: Int64) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier:"en_US_POSIX")
    formatter.timeZone = .gmt
    formatter.dateFormat = "HH:mm"
    return formatter.string(from:Date(timeIntervalSince1970:Double(ms)/1000)) + " UTC"
}

private struct WeekSourceView: View {
    let fact: CompanionWeek.Fact
    let pet, owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var result: WeekSource?
    @State private var unavailable = false
    @State private var retry = 0
    private var active: Bool { phase == .active && !park.offline && park.profile?.id == owner && park.profile?.guest == false }

    var body: some View {
        List {
            if !active || unavailable {
                Text(weekText("unavailable"))
                Button("retry") { retry += 1 }.disabled(!active)
            } else if let result {
                switch result {
                case .meal(let item, let meal):
                    Section(weekText("plan")) {
                        row(item)
                        Text(weekText("scheduled")).font(.caption)
                        Text(meal.date,format:.dateTime.year().month().day().hour().minute())
                        Text(String(localized: String.LocalizationValue("state." + meal.status), table:"PlannedMeals"))
                        Text(String(format:String(localized:"count",table:"PlannedMeals"),meal.participants))
                    }
                case .milestone(let item):
                    Section(weekText("record")) {
                        row(item)
                        if let grams=item.grams { Text("\(grams) g").monospacedDigit() }
                    }
                }
            } else { ProgressView() }
        }
        .navigationTitle(weekText(fact.kind))
        .task(id:"\(active)/\(retry)") {
            result=nil; unavailable=false
            guard active else { return }
            let value = try? await WeekSource.read(fact,pet:pet,owner:owner,client:park.client)
            guard !Task.isCancelled, active else { return }
            result=value; unavailable=value == nil
        }
    }

    private func row(_ item: CompanionWeek.Fact) -> some View {
        VStack(alignment:.leading, spacing:6) {
            Label(weekText(item.kind),systemImage:item.symbol).font(.headline)
            Text(item.day + " " + utcTime(item.at_ms))
            Text(weekText(item.origin)).font(.caption).foregroundStyle(.secondary)
        }
    }
}
