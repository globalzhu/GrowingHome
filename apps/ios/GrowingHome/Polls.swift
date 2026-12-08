import SwiftUI

private func pollText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Polls", comment: "")
}

private struct BallotOption: Identifiable, Decodable {
    let choice: Int
    let label: String
    let votes: Int?
    var id: Int { choice }
}

private struct FamilyPoll: Identifiable, Decodable {
    let id, pet, kind, title, status: String
    let starts_ms, ends_ms, now_ms: Double
    let options: [BallotOption]
    let mine, total: Int?
    let winners: [Int]?

    var icon: String {
        switch kind {
        case "naming": "tag"
        case "birthday": "birthday.cake"
        default: "gift"
        }
    }
    var nextChange: Double? {
        switch status {
        case "upcoming": (starts_ms - now_ms) / 1000
        case "open": (ends_ms - now_ms) / 1000
        default: nil
        }
    }
    var canVote: Bool { status == "open" && mine == nil }
}

struct PollsView: View {
    let pet: Resident
    @Environment(Park.self) private var park

    var body: some View {
        BallotScreen(resident: pet, pollID: nil)
            .id((park.profile?.id ?? "") + "/" + pet.id)
    }
}

struct PollDetail: View {
    let pollID: String
    @Environment(Park.self) private var park

    var body: some View {
        BallotScreen(resident: nil, pollID: pollID)
            .id((park.profile?.id ?? "") + "/" + pollID)
    }
}

private struct BallotScreen: View {
    let resident: Resident?
    let pollID: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var rows: [FamilyPoll] = []
    @State private var loaded = false
    @State private var revision = 0
    @State private var failure: String?
    @State private var posting = false
    @State private var selection: BallotOption?

    private func load() async {
        guard !posting, !park.offline, let owner = park.profile?.id, park.profile?.guest == false else { return }
        revision += 1
        let request = revision
        do {
            let fresh: [FamilyPoll]
            if let pollID {
                let detail: FamilyPoll = try await park.client.request(.pollDetail, id: pollID)
                fresh = [detail]
            } else if let resident {
                let page: Items<FamilyPoll> = try await park.client.request(.pollList, id: resident.id)
                fresh = page.items
            } else { return }
            guard !Task.isCancelled, revision == request, park.profile?.id == owner else { return }
            rows = fresh.filter { $0.kind != "wish" }
            if rows.first?.canVote != true { selection = nil }
            loaded = true
            failure = pollID != nil && rows.isEmpty ? pollText("empty") : nil
        } catch {
            guard !Task.isCancelled, revision == request, park.profile?.id == owner else { return }
            rows = []
            selection = nil
            failure = pollText((error as? APIError)?.error.code == "NOT_FOUND" ? "familyOnly" : "loadFailed")
        }
    }

    // Use server time for the next transition. The vote endpoint checks the
    // window and current adoption again even when the screen has gone stale.
    private func watch() async {
        guard phase == .active, !park.offline, park.profile?.guest == false else { return }
        while !Task.isCancelled {
            await load()
            if failure != nil || (pollID != nil && rows.first?.nextChange == nil) { return }
            let seconds = rows.compactMap(\.nextChange).min() ?? 60
            do { try await Task.sleep(for: .seconds(max(1, min(60, seconds + 0.2)))) }
            catch { return }
        }
    }

    private func vote(_ option: BallotOption) async {
        guard let pollID, !posting, !park.offline, rows.first?.canVote == true,
              let owner = park.profile?.id else { return }
        revision += 1
        posting = true
        defer { posting = false }
        do {
            let updated: FamilyPoll = try await park.client.request(
                .castVote, id: pollID, body: payload(["choice": option.choice]))
            guard park.profile?.id == owner, !Task.isCancelled else { return }
            rows = [updated]
            failure = nil
        } catch {
            guard park.profile?.id == owner, !Task.isCancelled else { return }
            let code = (error as? APIError)?.error.code ?? ""
            posting = false
            await load()
            guard park.profile?.id == owner, !Task.isCancelled else { return }
            if code == "POLL_ALREADY_VOTED" { park.banner = pollText("alreadyVoted") }
            else if rows.first?.canVote == true || failure != nil { park.banner = pollText("verifyVote") }
        }
    }

    var body: some View {
        Group {
            if park.offline || park.profile?.guest != false {
                ContentUnavailableView(pollText(park.offline ? "offline" : "familyOnly"), systemImage: "lock")
            } else if let failure {
                ContentUnavailableView {
                    Label(failure, systemImage: "checklist")
                } actions: {
                    Button(pollText("retry")) { Task { await load() } }
                }
            } else if !loaded { ProgressView() }
            else {
                List {
                    if let resident {
                        Section(resident.name) {
                            if rows.isEmpty {
                                Text(pollText("empty")).foregroundStyle(.secondary)
                            }
                            ForEach(rows) { poll in
                                NavigationLink { PollDetail(pollID: poll.id) } label: {
                                    VStack(alignment: .leading, spacing: 7) {
                                        heading(poll)
                                        Text(poll.title).font(.headline)
                                        if poll.status == "open" || poll.status == "upcoming" {
                                            time(poll.status == "open" ? "ends" : "starts",
                                                 poll.status == "open" ? poll.ends_ms : poll.starts_ms)
                                        }
                                    }.padding(.vertical, 4)
                                }
                            }
                        }
                    } else if let poll = rows.first { detail(poll) }
                }
                .refreshable { await load() }
            }
        }
        .navigationTitle(pollText("polls"))
        .task(id: String(phase == .active) + String(park.offline)) { await watch() }
        .alert(pollText("confirmTitle"), isPresented: Binding(
            get: { selection != nil }, set: { if !$0 { selection = nil } }
        ), presenting: selection) { option in
            Button(pollText("confirm")) { Task { await vote(option) } }
            Button(pollText("cancel"), role: .cancel) {}
        } message: { option in
            Text(String(format: pollText("confirmBody"), option.label))
        }
    }

    private func heading(_ poll: FamilyPoll) -> some View {
        HStack {
            Label(pollText("kind." + poll.kind), systemImage: poll.icon)
            Spacer()
            Text(pollText(poll.status == "open" && poll.mine != nil ? "voted" : "state." + poll.status))
                .fontWeight(.semibold)
        }.font(.subheadline).foregroundStyle(.secondary)
    }

    private func time(_ label: String, _ ms: Double) -> some View {
        HStack {
            Text(pollText(label))
            Text(Date(timeIntervalSince1970: ms / 1000), format: .dateTime.year().month().day().hour().minute())
        }.font(.caption).foregroundStyle(.secondary)
    }

    @ViewBuilder private func detail(_ poll: FamilyPoll) -> some View {
        Section(park.pets.first(where: { $0.id == poll.pet })?.name ?? pollText("polls")) {
            heading(poll)
            Text(poll.title).font(.title3.bold())
            VStack(alignment: .leading, spacing: 6) {
                time("starts", poll.starts_ms)
                time("ends", poll.ends_ms)
            }
        }
        if poll.status == "cancelled" {
            Section { Text(pollText("cancelledInfo")) }
        } else {
            Section {
                ForEach(poll.options) { option in
                    if poll.canVote {
                        Button { selection = option } label: {
                            HStack {
                                Image(systemName: "circle")
                                Text(option.label).multilineTextAlignment(.leading)
                                Spacer()
                            }.contentShape(Rectangle())
                        }.disabled(posting)
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(option.label).font(.headline)
                            if poll.mine == option.choice {
                                Label(pollText("yourVote"), systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                            }
                            if let votes = option.votes, let total = poll.total {
                                let top = poll.winners?.contains(option.choice) == true
                                ProgressView(value: Double(votes), total: Double(max(1, total)))
                                    .tint(top ? .green : .secondary)
                                HStack {
                                    Text(String(format: pollText("votes"), votes))
                                    if top {
                                        Label(pollText(poll.winners?.count == 1 ? "winner" : "tie"), systemImage: "rosette")
                                    }
                                }.font(.caption)
                            }
                        }.padding(.vertical, 4)
                    }
                }
            } header: {
                Text(pollText(poll.status == "closed" ? "results" : "options"))
            } footer: {
                if let total = poll.total {
                    Text(total == 0 ? pollText("noVotes") : String(format: pollText("total"), total))
                } else {
                    Text(pollText(poll.mine == nil ? "rules" : "received"))
                }
            }
        }
    }
}
