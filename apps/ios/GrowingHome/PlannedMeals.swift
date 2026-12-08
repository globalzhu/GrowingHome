import SwiftUI

private func mealText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "PlannedMeals", comment: "")
}

/// Participation records company. Only the scheduled care system runs a meal.
struct PlannedMeals: View {
    let pet: Resident
    let owner: String
    let revision: Int
    var embedded = false
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var schedule: MealSchedule?
    @State private var joining: String?
    @State private var failed = false
    @State private var retry = 0
    @State private var request = UUID()
    private var active: Bool {
        park.profile?.id == owner && !park.offline && phase == .active && pet.health != "departed"
    }
    private var key: String { "\(active)/\(pet.health)/\(revision)/\(retry)" }
    private var history: [Receipt] {
        park.profile?.id == owner ? park.receipts.filter { $0.pet == pet.id } : []
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label(mealText("title"), systemImage: "clock").font(.headline)
            Text(pet.aquatic?.kind == "fish_group" ? aquaticText("plan") : mealText("explain")).font(.callout).foregroundStyle(.secondary)
            if !active {
                Text(mealText("offline"))
            } else if let schedule, schedule.pet == pet.id, !failed {
                if schedule.simulation {
                    Label(mealText("simulation"), systemImage: "info.circle")
                        .foregroundStyle(.secondary).font(.callout)
                }
                if schedule.items.isEmpty { Text(mealText("empty")) }
                let preview = schedule.preview
                ForEach(preview) { meal in
                    Divider()
                    row(meal)
                }
                let remaining = schedule.items.filter { !preview.contains($0) }
                if !remaining.isEmpty {
                    DisclosureGroup(mealText("more")) {
                        ForEach(remaining) { meal in
                            Divider()
                            row(meal).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            } else if failed {
                Text(mealText("failed"))
            } else { ProgressView() }
            if !embedded, let recent = history.first, !shown(recent.id) {
                NavigationLink { ReceiptView(receipt: recent) } label: {
                    Label(mealText("replay"), systemImage: "play.rectangle")
                }
            }
            if active {
                Button { retry += 1 } label: { Label(mealText("refresh"), systemImage: "arrow.clockwise") }
                    .disabled(joining != nil)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding().background(.green.opacity(0.07), in: .rect(cornerRadius: 18))
        .task(id: key) {
            guard active else { schedule = nil; return }
            while active && !Task.isCancelled {
                if joining == nil { await refresh() }
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }
    private func shown(_ id: String) -> Bool {
        active && !failed && schedule?.preview.contains(where: { $0.receipt_id == id }) == true
    }
    @ViewBuilder private func row(_ meal: PlannedMeal) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(meal.date, format: .dateTime.month().day().hour().minute()).font(.headline)
            if meal.group_observation == true { Text(aquaticText("fish_group")).font(.caption.bold()) }
            Text(mealText("state." + meal.status))
            Text(String(format: mealText("count"), meal.participants)).font(.subheadline).foregroundStyle(.secondary)
            if meal.joined {
                Label(mealText("joined"), systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            } else if meal.acceptsJoin && pet.health == "active" {
                Button(mealText("join")) { join(meal) }.buttonStyle(.borderedProminent).disabled(joining != nil)
            } else if ["planned", "paused"].contains(meal.status) {
                Text(mealText("watch")).font(.callout).foregroundStyle(.secondary)
            }
            if !embedded, let id = meal.receipt_id, let receipt = history.first(where: { $0.id == id }) {
                NavigationLink { ReceiptView(receipt: receipt) } label: {
                    Label(mealText("view"), systemImage: "photo.on.rectangle")
                }
            }
        }.fixedSize(horizontal: false, vertical: true)
    }
    private func refresh() async {
        let token = UUID()
        request = token
        do {
            let result: MealSchedule = try await park.client.request(.watchMeals, id: pet.id, owner: owner)
            guard !Task.isCancelled, active, request == token else { return }
            guard result.pet == pet.id else { schedule = nil; failed = true; return }
            schedule = result
            failed = false
            if !embedded && result.items.contains(where: { item in
                item.receipt_id.map { id in !history.contains(where: { $0.id == id }) } ?? false
            }) { try? await park.reloadReceipts() }
        } catch {
            if !Task.isCancelled, active, request == token { failed = true; schedule = nil }
        }
    }
    private func join(_ meal: PlannedMeal) {
        guard active, pet.health == "active", meal.acceptsJoin, joining == nil,
              schedule?.items.contains(meal) == true else { return }
        joining = meal.id
        request = UUID()
        Task {
            defer { joining = nil }
            do {
                let updated: PlannedMeal = try await park.client.request(.joinMeal, id: meal.id,
                    body: payload(), owner: owner)
                guard active else { return }
                if schedule?.apply(updated, for: meal.id) != true { await refresh() }
            } catch {
                guard active else { return }
                await refresh()
                if active, schedule?.items.contains(where: { $0.id == meal.id && $0.joined }) != true {
                    park.banner = mealText("joinFailed")
                }
            }
        }
    }
}
