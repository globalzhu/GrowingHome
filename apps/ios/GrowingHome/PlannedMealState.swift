import Foundation

struct PlannedMeal: Decodable, Identifiable, Equatable {
    let id: String
    let due_ms: Int64
    let participants: Int
    let joined, can_join: Bool
    let state: String
    let receipt_id: String?
    var group_observation: Bool? = nil

    var status: String {
        switch state {
        case "planned", "paused", "executing", "executed", "observed", "group_observed", "cancelled": state
        default: "unknown"
        }
    }
    var acceptsJoin: Bool { can_join && !joined && state == "planned" }
    var date: Date { Date(timeIntervalSince1970: Double(due_ms)/1000) }
}

struct MealSchedule: Decodable {
    let pet: String
    let simulation: Bool
    var items: [PlannedMeal]

    // Keep the next observation and the latest personal result within reach
    // even when the account has months of history.
    var preview: [PlannedMeal] {
        let coming = items.first { $0.status == "executing" } ??
            items.first { $0.status == "planned" || $0.status == "paused" }
        let recent = items.last { $0.joined && $0.id != coming?.id && $0.receipt_id != nil }
        let featured = [coming, recent].compactMap { $0 }
        return featured.isEmpty ? Array(items.suffix(1)) : featured
    }

    mutating func apply(_ result: PlannedMeal, for requested: String) -> Bool {
        guard result.id == requested, result.joined,
              let index = items.firstIndex(where: { $0.id == requested }) else { return false }
        items[index] = result
        return true
    }
}

/// An older server or cached delivery log must not reopen a retired flow.
func companionNotice(_ kind: String) -> Bool {
    kind != "refund" && !["order", "shop", "subscription", "application", "wish", "visit",
                          "stay", "placement", "spending", "payment", "cart", "retail"].contains {
        kind == $0 || kind.hasPrefix($0 + ".")
    }
}
