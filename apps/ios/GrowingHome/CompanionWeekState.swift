import Foundation

struct CompanionWeek: Decodable {
    struct Fact: Decodable, Identifiable {
        let kind, day, source_id, provenance: String
        let at_ms: Int64
        let simulation: Bool
        let photo_ids: [String]
        let grams: Int?
        let outcome, media_kind: String?
        var id: String { kind + "/" + source_id + "/" + day }
        var origin: String {
            if simulation || provenance == "simulation" { return "simulation" }
            return provenance == "verified" ? "verified" : "unknown"
        }
        var hasMedia: Bool {
            kind == "receipt" && origin != "unknown" && (media_kind == "video" || media_kind == "snapshot")
        }
        var symbol: String {
            switch kind {
            case "diary": "book"
            case "anniversary": "calendar"
            case "receipt": "photo.on.rectangle"
            case "witness": "eye"
            case "weigh_in": "scalemass"
            case "new_home", "arrival": "house"
            default: "leaf"
            }
        }
    }
    struct Summary: Decodable, Identifiable {
        struct Citation: Decodable {
            let kind, source_id, day: String
            var id: String { kind + "/" + source_id + "/" + day }
        }
        let topic, text, text_en: String
        let sources: [Citation]
        var id: String { topic }
    }
    let summary: [Summary]
    func citations(for line: Summary) -> [Fact] {
        let index = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first,_ in first })
        return line.sources.compactMap { index[$0.id] }
    }
    let pet, name, from_day, to_day: String
    let as_of_ms: Int64
    let simulation: Bool
    let items: [Fact]
    let missing: [String]
}

// Recheck the exact member-visible fact before opening a primary record. The
// timeline cursor identifies a kind and timestamp, not its underlying record.
enum WeekSource {
    case meal(CompanionWeek.Fact, PlannedMeal)
    case milestone(CompanionWeek.Fact)

    private struct Point: Decodable {
        let kind: String
        let at_ms: Int64
        let grams: Int?
    }

    static func read(_ fact: CompanionWeek.Fact, pet: String, owner: String, client: Client) async throws -> Self? {
        let week: CompanionWeek = try await client.request(.companionWeek, id:pet, owner:owner)
        guard week.pet == pet, let fresh = week.items.first(where: { $0.id == fact.id }) else { return nil }
        try Task.checkCancellation()
        if fresh.kind == "witness" {
            let plan: MealSchedule = try await client.request(.watchMeals, id:pet, owner:owner)
            guard plan.pet == pet, let meal = plan.items.first(where: { $0.id == fresh.source_id && $0.joined }) else { return nil }
            return .meal(fresh, meal)
        }
        guard ["arrival","weigh_in","first_climb","new_home"].contains(fresh.kind), fresh.at_ms < Int64.max else { return nil }
        let cursor = String(fresh.at_ms + 1) + "|a"
        let page: Items<Point> = try await client.request(.timeline, id:pet, query:[URLQueryItem(name:"before", value:cursor)], owner:owner)
        guard page.items.contains(where: { $0.kind == fresh.kind && $0.at_ms == fresh.at_ms && $0.grams == fresh.grams }) else { return nil }
        return .milestone(fresh)
    }
}
