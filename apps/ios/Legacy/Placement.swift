import SwiftUI

private func placementText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Placement", comment: "")
}

private struct PlacementApplication: Decodable, Identifiable {
    let id, state: String
    let ts: Double
    let reviewed_ms, completed_ms: Double?
    let reason: String?
    var pending: Bool { state == "submitted" || state == "approved" }
}

private struct PlacementStatus: Decodable {
    let simulation, enabled, guardian: Bool
    let blocker: String?
    let applications: [PlacementApplication]
    var pending: Bool { applications.contains { $0.pending } }
}

struct PlacementView: View {
    let pet: Resident
    @Environment(Park.self) private var park

    var body: some View {
        if let owner = park.profile?.id, park.profile?.guest == false {
            PlacementForm(pet: pet, owner: owner).id(owner + "/" + pet.id)
        } else {
            ContentUnavailableView("signInAgain", systemImage: "person.crop.circle")
        }
    }
}

private struct PlacementForm: View {
    let pet: Resident
    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var status: PlacementStatus?
    @State private var agreed = false
    @State private var busy = false
    @State private var failed = false
    @State private var revision = 0
    @State private var withdrawal: PlacementApplication?
    @State private var issue: String?

    private func load() async {
        revision += 1
        let current = revision
        guard park.profile?.id == owner, !park.offline else { status = nil; return }
        do {
            let fresh: PlacementStatus = try await park.client.request(.placementStatus, id: pet.id)
            guard !Task.isCancelled, park.profile?.id == owner, revision == current else { return }
            status = fresh
            failed = false
            if fresh.blocker != nil || fresh.pending { agreed = false }
        } catch {
            guard !Task.isCancelled, park.profile?.id == owner, revision == current else { return }
            status = nil
            failed = true
        }
    }

    private func submit(withdrawal: String? = nil) async {
        guard !busy, !park.offline, park.profile?.id == owner else { return }
        busy = true
        revision += 1
        issue = nil
        defer { busy = false }
        do {
            if let withdrawal {
                let _: Empty = try await park.client.request(.withdrawPlacement, id: withdrawal, body: payload())
            } else {
                guard agreed, status?.blocker == nil, status?.pending == false else { return }
                let _: Empty = try await park.client.request(.applyAdoption, id: pet.id, body: payload(["agreement": true]))
            }
            agreed = false
        } catch {
            issue = placementText("refreshStatus")
        }
        await load()
    }

    private func date(_ key: String, _ ms: Double) -> some View {
        LabeledContent(placementText(key)) {
            Text(Date(timeIntervalSince1970: ms / 1000), format: .dateTime.year().month().day().hour().minute())
        }.font(.footnote)
    }

    @ViewBuilder private func application(_ row: PlacementApplication) -> some View {
        Section(placementText("state." + row.state)) {
            date("submittedAt", row.ts)
            if let reviewed = row.reviewed_ms { date("reviewedAt", reviewed) }
            if let completed = row.completed_ms { date("completedAt", completed) }
            if let reason = row.reason { Text(reason) }
            if row.state == "approved" { Text(placementText("handoffInfo")).font(.footnote) }
            if row.pending {
                Button(placementText("withdraw"), role: .destructive) { withdrawal = row }
                    .disabled(busy || park.offline)
            }
        }
    }

    var body: some View {
        Group {
            if park.offline || failed {
                ContentUnavailableView {
                    Label(placementText("unavailable"), systemImage: "wifi.exclamationmark")
                } actions: {
                    Button(placementText("retry")) { Task { await load() } }.disabled(park.offline)
                }
            } else if let status {
                List {
                    Section(pet.name) {
                        Label(placementText("demo"), systemImage: "info.circle").font(.headline)
                        Text(placementText("rules")).font(.subheadline)
                        if status.guardian {
                            Label(placementText("priority"), systemImage: "heart.circle.fill")
                        }
                        if let blocker = status.blocker, blocker != "PLACEMENT_RESERVED" || !status.pending {
                            Text(placementText(blocker)).foregroundStyle(.secondary)
                        }
                        if let issue { Text(issue).foregroundStyle(.secondary) }
                    }
                    if status.enabled && status.simulation && status.blocker == nil && !status.pending {
                        Section {
                            Toggle(placementText("agreement"), isOn: $agreed)
                            Button(placementText("apply")) { Task { await submit() } }
                                .disabled(!agreed || busy || park.offline)
                        }
                    }
                    ForEach(status.applications) { row in application(row) }
                }.refreshable { await load() }
            } else {
                ProgressView()
            }
        }
        .navigationTitle(placementText("placement"))
        .task(id: "\(park.offline)/\(phase == .active)") {
            if phase == .active { await load() }
        }
        .confirmationDialog(placementText("withdrawQuestion"), isPresented: Binding(
            get: { withdrawal != nil }, set: { if !$0 { withdrawal = nil } }
        ), titleVisibility: .visible, presenting: withdrawal) { row in
            Button(placementText("withdraw"), role: .destructive) { Task { await submit(withdrawal: row.id) } }
            Button(placementText("keep"), role: .cancel) {}
        }
    }
}
