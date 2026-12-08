import SwiftUI

private func achievementText(_ key: String, _ args: CVarArg...) -> String {
    let value = NSLocalizedString(key, tableName: "Achievements", comment: "")
    return args.isEmpty ? value : String(format: value, locale: .current, arguments: args)
}

private struct MemberAchievement: Decodable, Identifiable {
    struct Team: Decodable {
        let name: String
        let count, target: Int
    }
    let id: String
    let count, target: Int
    let earned_ms: Double?
    let team: Team?

    var achieved: Bool { earned_ms != nil }
    var name: String { NSLocalizedString("badge." + id, tableName: "Growth", comment: "") }
    var symbol: String {
        switch id {
        case "first_treat": "fork.knife"
        case "ten_hours": "clock.fill"
        case "night_owl": "moon.stars.fill"
        case "wish_fulfilled": "gift.fill"
        case "all_quests": "checklist"
        case "team_pats": "hand.raised.fill"
        case "team_treats": "person.3.fill"
        case "care_days": "calendar"
        case "snapshot_collection": "camera.fill"
        default: "rosette"
        }
    }
    var requirement: String {
        if id == "care_days" || id == "snapshot_collection" {
            return achievementText("goal." + id, target)
        }
        return achievementText("goal." + id)
    }
    var progress: String {
        if id == "ten_hours" {
            return achievementText("time", count / 3600, (count / 60) % 60, count % 60)
        }
        return achievementText("progress", count, target)
    }
}

struct AchievementsView: View {
    @Environment(Park.self) private var park
    var body: some View {
        Group {
            if let owner = park.profile?.id {
                AchievementGallery(owner: owner).id(owner)
            } else {
                ContentUnavailableView("signInAgain", systemImage: "lock")
            }
        }
        .navigationTitle(achievementText("title"))
    }
}

private struct AchievementGallery: View {
    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var scene
    @State private var entries: [MemberAchievement] = []
    @State private var filter = "all"
    @State private var errorText: String?
    @State private var loading = true
    @State private var request = 0

    private var earned: Int { entries.filter(\.achieved).count }
    private var visible: [MemberAchievement] {
        entries.filter { filter == "all" || $0.achieved == (filter == "earned") }
    }
    var body: some View {
        List {
            if !entries.isEmpty {
                Section {
                    HStack(spacing: 14) {
                        Image(systemName: "rosette").font(.largeTitle).foregroundStyle(.orange)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 6) {
                            Text(achievementText("summary", earned, entries.count)).font(.title2.bold())
                            Text(achievementText("permanent")).font(.callout).foregroundStyle(.secondary)
                        }
                    }.padding(.vertical, 6)
                    Picker(achievementText("filter"), selection: $filter) {
                        ForEach(["all", "earned", "next"], id: \.self) { key in
                            Text(achievementText(key)).tag(key)
                        }
                    }.pickerStyle(.segmented)
                }
            }
            if let errorText {
                Section {
                    Text(errorText)
                    Button("retry") { Task { await load() } }
                }
            } else if loading && entries.isEmpty {
                ProgressView().frame(maxWidth: .infinity)
            } else if visible.isEmpty {
                ContentUnavailableView {
                    Label(achievementText(filter == "next" ? "allDone" : "empty"), systemImage: "rosette")
                } actions: {
                    if !entries.isEmpty { Button(achievementText("showAll")) { filter = "all" } }
                }
            } else {
                ForEach(visible) { item in AchievementTile(item: item) }
            }
        }
        .task(id: scene) { if scene == .active { await load() } }
        .refreshable { await load() }
    }

    private func load() async {
        request += 1
        let version = request
        loading = true
        defer { if request == version { loading = false } }
        guard await park.client.userID == owner, park.profile?.id == owner else { return }
        do {
            let page: Items<MemberAchievement> = try await park.client.request(.achievements)
            guard !Task.isCancelled, version == request,
                  await park.client.userID == owner, park.profile?.id == owner else { return }
            entries = page.items.filter { $0.id != "wish_fulfilled" || $0.achieved }
            errorText = nil
        } catch {
            guard !Task.isCancelled, version == request,
                  await park.client.userID == owner, park.profile?.id == owner else { return }
            if (error as? APIError)?.error.code == "SESSION_EXPIRED" {
                entries = []
                errorText = String(localized: "signInAgain")
                await park.load()
            } else { errorText = achievementText("loadError") }
        }
    }
}

private struct AchievementTile: View {
    let item: MemberAchievement
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: item.symbol)
                .font(.title2.weight(.semibold))
                .foregroundStyle(item.achieved ? Color.primary : Color.secondary)
                .frame(width: 48, height: 48)
                .background(item.achieved ? Color.yellow.opacity(0.48) : Color.secondary.opacity(0.12), in: .circle)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 7) {
                Text(item.name).font(.headline)
                Text(item.requirement).font(.subheadline).foregroundStyle(.secondary)
                if let ts = item.earned_ms {
                    Label {
                        Text(achievementText("date", Date(timeIntervalSince1970: ts / 1000).formatted(date: .abbreviated, time: .omitted)))
                    } icon: {
                        Image(systemName: "checkmark.seal.fill").foregroundStyle(.green)
                    }.font(.callout)
                } else if let team = item.team {
                    ProgressView(value: Double(team.count), total: Double(team.target))
                        .accessibilityHidden(true)
                    Text(achievementText("team", team.name, team.count, team.target)).font(.callout)
                } else {
                    ProgressView(value: Double(item.count), total: Double(item.target))
                        .accessibilityHidden(true)
                    Text(item.progress).font(.callout.monospacedDigit())
                }
            }
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }
}
