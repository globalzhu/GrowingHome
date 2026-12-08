import Foundation

struct ResidentFacts: Decodable {
    let sex, breed, intro: String
    let tags: [String]
    let age_months: Int?
    let age_estimated: Bool
    let arrival, photo_id: String?
}

struct DirectoryEntry: Decodable, Identifiable {
    let pet: Resident
    let facts: ResidentFacts
    let counts: Counts
    struct Counts: Decodable {
        let adopter_count: Int
        let quiet: Bool
    }
    var id: String { pet.id }
    init(from decoder: Decoder) throws {
        pet = try Resident(from: decoder)
        facts = try ResidentFacts(from: decoder)
        counts = try Counts(from: decoder)
    }
    var state: String {
        if pet.health != "active" { return pet.health }
        if counts.quiet { return "quiet" }
        return pet.available ? "live" : "offline"
    }
    func matches(search: String, zone: String, status: String, tag: String) -> Bool {
        guard zone.isEmpty || pet.zone == zone, status.isEmpty || state == status,
              tag.isEmpty || facts.tags.contains(tag) else { return false }
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || ([pet.name, pet.species, facts.breed] + facts.tags).contains { $0.localizedCaseInsensitiveContains(term) }
    }
}

struct ResidentRecord: Decodable {
    struct Health: Decodable {
        let day, kind, public_summary: String
        let grams: Int?
    }
    struct Budget: Decodable {
        struct Usage: Decodable {
            let snacks, limit, meals, play_seconds, voice_hour: Int
        }
        struct Serving: Decodable {
            let kind: String
            let served_ms: Int64
            let grams: Int?
        }
        let usage: Usage
        let play_daily_seconds, voice_per_hour, quiet_start, quiet_end: Int
        let public_note: String
        let return_ms: Int64?
        let ledger: [Serving]
    }
    private enum Keys: CodingKey { case health_records, welfare }
    let pet: Resident
    let facts: ResidentFacts
    let health: [Health]
    let welfare: Budget
    init(from decoder: Decoder) throws {
        pet = try Resident(from: decoder)
        facts = try ResidentFacts(from: decoder)
        let fields = try decoder.container(keyedBy: Keys.self)
        health = try fields.decode([Health].self, forKey: .health_records)
        welfare = try fields.decode(Budget.self, forKey: .welfare)
    }
}
