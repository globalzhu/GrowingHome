import Foundation

/// A self-contained rehearsal. No device endpoints or account credentials are used.
struct HomeTrialState: Codable, Equatable {
    enum Resident: String, Codable, CaseIterable, Identifiable {
        case turtle, fish
        var id: String { rawValue }
        var name: String { self == .turtle ? "苔苔" : "橘子和小白" }
    }
    struct Entry: Codable, Identifiable, Equatable {
        let id: UUID
        let at: Date
        let resident: Resident
        let isMeal: Bool
        let text: String
    }
    private(set) var entries: [Entry] = []
    func hasMeal(_ pet: Resident, now: Date, calendar: Calendar = .current) -> Bool {
        entries.contains { $0.resident == pet && $0.isMeal && calendar.isDate($0.at, inSameDayAs: now) }
    }
    @discardableResult
    mutating func join(_ pet: Resident, now: Date, calendar: Calendar = .current) -> Bool {
        guard !hasMeal(pet, now: now, calendar: calendar) else { return false }
        entries.insert(Entry(id: UUID(), at: now, resident: pet, isMeal: true,
                             text: "一起参加了今天的模拟餐"), at: 0)
        return true
    }
    @discardableResult
    mutating func note(_ text: String, for pet: Resident, now: Date) -> Bool {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean.count <= 200 else { return false }
        entries.insert(Entry(id: UUID(), at: now, resident: pet, isMeal: false, text: clean), at: 0)
        return true
    }
    static var localMode: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-HomeTrial") { return true }
        #if os(iOS) && !targetEnvironment(simulator)
        let origin = Bundle.main.object(forInfoDictionaryKey: "GHAPIOrigin") as? String ?? ""
        return URL(string: origin)?.scheme != "https" || URL(string: origin)?.host == nil
        #else
        return false
        #endif
        #else
        return false
        #endif
    }
}
