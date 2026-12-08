import SwiftUI

func aquaticText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Aquatic", comment: "")
}

struct AquaticFollows: View {
    let owner: String
    var body: some View {
        ScrollView { AquaticObservation(owner: owner).padding() }
            .navigationTitle(aquaticText("mine"))
    }
}

struct AquaticObservation: View {
    let owner: String
    var pet: Resident? = nil
    var revision = 0
    var embedded = false
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var rows: [AquaticSubject]?
    @State private var failed = false
    @State private var busy = false
    @State private var generation = UUID()
    @State private var retry = 0

    private var active: Bool { park.profile?.id == owner && !park.offline && phase == .active }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label(aquaticText(pet == nil ? "mine" : "subjects"), systemImage: "water.waves").font(.headline)
            if !active { Text(aquaticText("unavailable")) }
            else if failed {
                Text(aquaticText("failure"))
                Button(aquaticText("reload")) { retry += 1 }
            } else if let rows {
                if rows.isEmpty { Text(aquaticText(pet == nil ? "empty" : "closed")) }
                if pet?.aquatic?.kind == "fish_group" {
                    Text(aquaticText("groupOnly")).font(.callout).foregroundStyle(.secondary)
                }
                ForEach(rows) { item in
                    VStack(alignment: .leading, spacing: 10) {
                        row(item.card)
                        if let change = item.change {
                            Text(aquaticText(change)).font(.callout)
                            ForEach(item.choices) { choice in row(choice).padding(.leading, 16) }
                        }
                    }
                    .padding().frame(maxWidth: .infinity, alignment: .leading)
                    .background(.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
                }
                if park.profile?.guest == true { Text(aquaticText("guest")).foregroundStyle(.secondary) }
                else if pet != nil && !embedded { NavigationLink(aquaticText("mine")) { AquaticFollows(owner:owner) } }
                Button(aquaticText("reload")) { retry += 1 }.font(.callout)
            } else { ProgressView() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: "\(active)/\(revision)/\(retry)/\(owner)/\(pet?.id ?? "")") {
            guard active else { generation = UUID(); rows = nil; return }
            await load()
        }
    }
    @ViewBuilder private func row(_ card: AquaticSubject.Choice) -> some View {
        let title = aquaticText(card.kind) + " · " + card.id.prefix(8).uppercased()
        Label(title, systemImage: card.kind == "turtle" ? "tortoise" : "fish").font(.headline)
        if card.active, let room = park.pets.first(where: { $0.id == card.pet }) {
            Text(room.name).font(.subheadline).foregroundStyle(.secondary)
            if pet == nil && card.following {
                NavigationLink(aquaticText("open")) { ConfirmedRoom(owner: owner, card: card, pet: room) }
            }
        }
        if park.profile?.guest == false && (card.following || card.active) {
            Button(aquaticText(card.following ? "remove" : "follow")) {
                guard !busy else { return }
                busy = true
                Task {
                    defer { busy = false }
                    do {
                        try await AquaticAPI.setFollow(park.client, subject: card, following: !card.following, owner: owner)
                        guard active else { return }
                        await load()
                    } catch { if active { failed = true } }
                }
            }.buttonStyle(.bordered).disabled(busy)
        }
    }
    private func load() async {
        let key = UUID(); generation = key
        do {
            let fresh = try await AquaticAPI.load(park.client, pet: pet?.id, owner: owner)
            guard !Task.isCancelled, active, generation == key else { return }
            rows = fresh; failed = false
        } catch {
            if !Task.isCancelled, active, generation == key { failed = true; rows = nil }
        }
    }
}

// A location may host a different group by the time the member opens a
// reminder. Revalidate the stable subject before opening or resuming video.
private struct ConfirmedRoom: View {
    let owner: String
    let card: AquaticSubject.Choice
    let pet: Resident
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var valid: Bool?
    private var active: Bool { phase == .active && !park.offline && park.profile?.id == owner }
    var body: some View {
        Group {
            if active && valid == true { Room(pet: pet) }
            else if active && valid == nil { ProgressView() }
            else { Text(aquaticText("unavailable")).padding() }
        }.task(id: active) {
            valid = nil
            guard active else { return }
            while !Task.isCancelled {
                let rows = try? await AquaticAPI.load(park.client, pet: card.pet, owner: owner)
                guard active, !Task.isCancelled else { return }
                valid = rows?.contains { $0.id == card.id && $0.pet == card.pet && $0.canOpen } ?? false
                guard valid == true else { return }
                try? await Task.sleep(for: .seconds(12))
            }
        }
    }
}
