import Foundation

struct GrowthQuest: Decodable, Identifiable {
    let id: String
    let count, target: Int
    let claimed: Bool

    var complete: Bool { target > 0 && count >= target }
    var displayedCount: Int { min(max(0, count), max(0, target)) }
    var canClaim: Bool { complete && !claimed }
}

struct GrowthBond: Decodable, Identifiable {
    let pet: String
    let points, level: Int
    let next_points: Int?
    let active: Bool
    var id: String { pet }
}

struct GrowthReward: Decodable, Identifiable {
    let id, kind, value: String
    let hearts: Int
    let day: String
    let redeemed: Bool
}

struct GrowthPrize: Decodable, Identifiable {
    let id, kind, value: String
    let hearts: Int
}

struct ProgressData: Decodable {
    let day: String
    let days, hearts: Int
    let today: [String]
    let week: [Bool]
    let keeper_level: Int
    let avatar_frame: String?
    let quests: [GrowthQuest]
    let chest_open: Bool
    let bonds: [GrowthBond]
    let rewards: [GrowthReward]
    let badges: [String]

    var readyToOpen: Bool {
        !chest_open && quests.count == 3 && Set(quests.map(\.id)).count == 3
            && quests.allSatisfy { $0.complete }
    }
    var totalBond: Int { bonds.reduce(0) { $0 + $1.points } }

    enum CodingKeys: String, CodingKey {
        case day, days, hearts, today, week, keeper_level, avatar_frame, quests, chest_open, bonds, rewards, badges
    }

    init(days: Int, hearts: Int, today: [String]) {
        self.days = days
        self.hearts = hearts
        self.today = today
        day = ""
        week = Array(repeating: false, count: 7)
        keeper_level = 1
        avatar_frame = nil
        quests = []
        chest_open = false
        bonds = []
        rewards = []
        badges = []
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        days = try c.decode(Int.self, forKey: .days)
        hearts = try c.decode(Int.self, forKey: .hearts)
        today = try c.decodeIfPresent([String].self, forKey: .today) ?? []
        day = try c.decodeIfPresent(String.self, forKey: .day) ?? ""
        let received = try c.decodeIfPresent([Bool].self, forKey: .week) ?? []
        week = (0..<7).map { $0 < received.count && received[$0] }
        avatar_frame = try c.decodeIfPresent(String.self, forKey: .avatar_frame)
        keeper_level = try c.decodeIfPresent(Int.self, forKey: .keeper_level) ?? 1
        quests = try c.decodeIfPresent([GrowthQuest].self, forKey: .quests) ?? []
        chest_open = try c.decodeIfPresent(Bool.self, forKey: .chest_open) ?? false
        bonds = try c.decodeIfPresent([GrowthBond].self, forKey: .bonds) ?? []
        rewards = try c.decodeIfPresent([GrowthReward].self, forKey: .rewards) ?? []
        badges = try c.decodeIfPresent([String].self, forKey: .badges) ?? []
    }
}

enum GrowthClock {
    static func secondsUntilReset(_ date: Date) -> TimeInterval {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let midnight = calendar.startOfDay(for: date)
        return midnight.addingTimeInterval(86_400).timeIntervalSince(date)
    }

    /// A canceled task cannot finish a visit, including cancellation during the start request.
    static func visit(delay: Duration = .seconds(30), start: () async throws -> String,
                      finish: (String) async throws -> Void) async throws {
        try Task.checkCancellation()
        let ticket = try await start()
        try await Task.sleep(for: delay)
        try Task.checkCancellation()
        try await finish(ticket)
    }
}
