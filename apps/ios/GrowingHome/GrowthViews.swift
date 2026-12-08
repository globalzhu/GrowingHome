import SwiftUI

enum GrowthText {
    static func name(_ key: String) -> String {
        Bundle.main.localizedString(forKey: key, value: nil, table: "Growth")
    }
    static func format(_ key: String, _ args: CVarArg...) -> String {
        String(format: name(key), locale: Locale.current, arguments: args)
    }
    static func reward(_ reward: GrowthPrize) -> String {
        switch reward.kind {
        case "hearts": format("prize.hearts", reward.hearts)
        case "snack": name("yourReward")
        default: name("prize." + reward.value)
        }
    }
}
private typealias G = GrowthText
private let gold = Color(red: 1, green: 0.77, blue: 0.19)

private struct WeeklySummary: View {
    let progress: ProgressData
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack { days; Spacer(); balance }
                VStack(alignment: .leading) { days; balance }
            }.font(.headline)
            HStack {
                ForEach(Array(progress.week.enumerated()), id: \.offset) { i, visited in
                    VStack(spacing: 5) {
                        Image(systemName: visited ? "checkmark.circle.fill" : "circle")
                            .font(.title3)
                            .foregroundStyle(visited ? Color.green : Color.secondary)
                        Text(G.name("day\(i)")).font(.caption)
                    }.frame(maxWidth: .infinity)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(G.name("day\(i)"))
                        .accessibilityValue(G.name(visited ? "visited" : "notVisited"))
                }
            }
            Text(G.name("rest")).font(.footnote).foregroundStyle(.secondary)
        }
    }
    private var days: some View {
        Label { Text(G.format("companionship", progress.days)) }
        icon: { Image(systemName: "sun.max.fill").foregroundStyle(.orange) }
    }
    private var balance: some View {
        Label { Text(G.format("hearts", progress.hearts)) }
        icon: { Image(systemName: "heart.fill").foregroundStyle(.pink) }
    }
}

struct GrowthHome: View {
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var busy = false
    @State private var reward: GrowthPrize?
    @State private var claimed: String?
    @State private var chooser: GrowthQuest?
    @Environment(\.accessibilityReduceMotion) private var lowMotion

    var body: some View {
        Group {
            if let p = park.growth {
                VStack(alignment: .leading, spacing: 14) {
                    NavigationLink { GrowthDetails() } label: {
                        WeeklySummary(progress: p)
                    }.buttonStyle(.plain).accessibilityHint(G.name("viewAll"))
                    if let current = p.bonds.first(where: { $0.active }) {
                        FamilyWeekGoal(bond: current)
                    }
                    if !p.quests.isEmpty {
                        Divider()
                        Text(G.name("today")).font(.headline)
                        ForEach(p.quests) { quest in row(quest) }
                        if park.profile?.guest == true {
                            Button(G.name("signIn")) { park.selectedTab = 4 }
                        } else {
                            Button { openChest() } label: {
                                Label(G.name(p.chest_open ? "chestOpened" : "chest"),
                                      systemImage: p.chest_open ? "checkmark.seal.fill" : "gift.fill")
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .font(.headline).foregroundStyle(p.readyToOpen ? Color.black : Color.secondary)
                                .background(p.readyToOpen ? gold : Color.secondary.opacity(0.09), in: .rect(cornerRadius: 16))
                            }.disabled(!p.readyToOpen || busy || park.offline)
                            if !p.chest_open {
                                Text(p.readyToOpen ? G.name("ready") : G.name("chestWaiting"))
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }.padding(16).background(.quaternary.opacity(0.45), in: .rect(cornerRadius: 20))
            } else if !park.offline && park.profile != nil {
                if park.growthUnavailable {
                    Button(G.name("retry")) { Task { await park.refreshGrowth() } }
                } else { ProgressView(G.name("loading")) }
            }
        }
        .task(id: "\(park.profile?.id ?? "")/\(park.profile?.guest == true)/\(phase == .active)/\(park.offline)") {
            guard phase == .active, !park.offline else { return }
            await park.refreshGrowth()
        }
        .sheet(item: $chooser) { quest in
            NavigationStack {
                List(park.pets) { pet in
                    Button {
                        chooser = nil
                        park.parkPath = [pet]
                    } label: {
                        Label(pet.name, systemImage: pet.species == "turtle" ? "tortoise.fill" : "pawprint.fill")
                    }
                }.navigationTitle(G.name("select"))
                .safeAreaInset(edge: .top) { Text(G.name("quest." + quest.id)).font(.callout).padding(10) }
            }.presentationDetents([.medium, .large])
        }
        #if os(iOS)
        .fullScreenCover(item: $reward) { prize in GrowthCelebration(prize: prize) }
        #else
        .sheet(item: $reward) { prize in GrowthCelebration(prize: prize) }
        #endif
    }

    @ViewBuilder private func row(_ quest: GrowthQuest) -> some View {
        HStack(spacing: 10) {
            Image(systemName: quest.claimed ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(quest.claimed ? Color.green : Color.secondary)
                .symbolEffect(.bounce, value: !lowMotion && claimed == quest.id)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(G.name("quest." + quest.id)).font(.subheadline.weight(.medium))
                HStack(spacing: 6) {
                    Text("\(quest.displayedCount)/\(quest.target)").monospacedDigit()
                    Label(G.name("heart"), systemImage: "heart.fill").foregroundStyle(.pink)
                }.font(.caption)
            }
            Spacer(minLength: 0)
            if quest.claimed {
                Text(G.name("claimed")).font(.caption).foregroundStyle(.secondary)
            } else if quest.canClaim {
                Button(G.name("claim")) {
                    if park.profile?.guest == true { park.selectedTab = 4 }
                    else { claim(quest) }
                }.buttonStyle(.borderedProminent).disabled(busy || park.offline)
            } else {
                Button { chooser = quest } label: {
                    Image(systemName: "chevron.right").frame(width: 44, height: 44)
                }.accessibilityLabel(G.name("quest." + quest.id)).disabled(park.offline)
            }
        }
    }

    private func claim(_ quest: GrowthQuest) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            await park.action {
                let _: Empty = try await park.client.request(.claim, id: quest.id, body: payload())
                claimed = quest.id
            }
            await park.refreshGrowth()
        }
    }

    private func openChest() {
        guard !busy, park.growth?.readyToOpen == true else { return }
        busy = true
        Task {
            defer { busy = false }
            await park.action {
                let gift: GrowthPrize = try await park.client.request(.chest, body: payload())
                reward = gift
            }
            await park.refreshGrowth()
        }
    }
}

private struct GrowthCelebration: View {
    let prize: GrowthPrize
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var lowMotion
    @State private var revealed = false
    var body: some View {
        VStack(spacing: 24) {
            Image(systemName: "gift.fill")
                .font(.system(size: 88)).foregroundStyle(.orange)
                .symbolEffect(.bounce, value: revealed && !lowMotion)
                .padding(32).background(gold.opacity(0.18), in: .circle)
                .accessibilityHidden(true)
            Text(G.name("yourReward")).font(.title.bold())
            Text(G.reward(prize)).font(.title2.weight(.medium))
            ShareLink(item: G.format("growthShare", G.reward(prize))) {
                Label(G.name("share"), systemImage: "square.and.arrow.up")
            }
            Button(G.name("close")) { dismiss() }.buttonStyle(.borderedProminent)
        }.padding(28).multilineTextAlignment(.center).onAppear { revealed = true }
    }
}

struct GrowthDetails: View {
    @Environment(Park.self) private var park
    var body: some View {
        List {
            if let p = park.growth {
                Section {
                    HStack(spacing: 16) {
                        Image(systemName: "person.fill")
                            .font(.title).frame(width: 56, height: 56)
                            .background(gold.opacity(0.20), in: .circle)
                            .modifier(GrowthFrame())
                        VStack(alignment: .leading) {
                            Text(G.name("keeper\(p.keeper_level)")).font(.headline)
                            Text(G.format("points", p.totalBond)).foregroundStyle(.secondary)
                        }
                    }
                    WeeklySummary(progress: p)
                    NavigationLink(String(localized:"title", table:"Achievements")) { AchievementsView() }
                    if park.profile?.guest == false {
                        NavigationLink(G.name("shop")) { RewardShop() }
                    }
                }
                Section(G.name("bonds")) {
                    if p.bonds.isEmpty { Text(G.name("noBonds")).foregroundStyle(.secondary) }
                    ForEach(p.bonds) { b in
                        let title = park.pets.first(where: { $0.id == b.pet })?.name ?? b.pet.capitalized
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(title).font(.headline)
                                if b.active { Text(G.name("adopted")).font(.caption).foregroundStyle(.secondary) }
                            }
                            Text(G.format("level", b.level, G.name("bond\(b.level)")))
                            Text(G.format("points", b.points)).font(.subheadline)
                            if let next = b.next_points, next > 0 {
                                ProgressView(value: min(1, Double(b.points) / Double(next)))
                                    .tint(.pink).accessibilityLabel(title)
                                Text(G.format("next", max(0, next - b.points))).font(.caption)
                            }
                        }.padding(.vertical, 4)
                    }
                }
                if p.bonds.contains(where: { $0.active }) {
                    Section(G.name("team")) {
                        ForEach(p.bonds.filter(\.active)) { bond in FamilyWeekGoal(bond: bond) }
                    }
                }
                if !p.badges.isEmpty {
                    Section(G.name("badges")) {
                        ForEach(p.badges, id: \.self) { code in
                            Label(G.name("badge." + code), systemImage: "rosette")
                        }
                    }
                }
            } else if park.growthUnavailable {
                Button(G.name("retry")) { Task { await park.refreshGrowth() } }
            } else if !park.offline { ProgressView() }
        }.navigationTitle(G.name("dashboard"))
            .task { await park.refreshGrowth() }
            .refreshable { await park.refreshGrowth() }
    }
}

private struct FamilyWeekGoal: View {
    private struct Goal: Decodable { let week: String; let kind: String?; let target, count: Int; let completed: Bool }
    let bond: GrowthBond
    @State private var goal: Goal?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    var body: some View {
        Group {
            if let goal, goal.target > 0 {
                let resident = park.pets.first(where: { $0.id == bond.pet })?.name ?? bond.pet.capitalized
                VStack(alignment: .leading, spacing: 6) {
                    Label(G.format(goal.kind == "treat" ? "weeklyTreats" : "weeklyPats", resident), systemImage: goal.completed ? "rosette" : "person.2.fill")
                        .font(.subheadline.bold())
                    ProgressView(value: min(1, Double(goal.count) / Double(goal.target)))
                        .tint(.green).accessibilityLabel(G.name("team"))
                    Text(G.format(goal.kind == "treat" ? "goalTreatCount" : "goalCount", goal.count, goal.target)).font(.footnote).foregroundStyle(.secondary)
                }
            } else {
                Color.clear.frame(height: 1).accessibilityHidden(true)
            }
        }
        .task(id: "\(park.profile?.id ?? "")/\(bond.pet)/\(bond.points)/\(park.growth?.day ?? "")/\(phase == .active)/\(park.offline)") {
            guard !park.offline, phase == .active, park.profile?.guest == false else { return }
            let r: Goal? = try? await park.client.request(.familyGoal, id: bond.pet)
            if !Task.isCancelled { goal = r }
        }
    }
}
