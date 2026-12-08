import Foundation
@main struct HomeTrialCheck {
    static func main() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        let start = calendar.date(from: DateComponents(year: 2026, month: 12, day: 8, hour: 23, minute: 59))!
        var m = HomeTrialState()
        precondition(m.join(.turtle, now: start, calendar: calendar))
        precondition(!m.join(.turtle, now: start.addingTimeInterval(15), calendar: calendar))
        precondition(m.join(.fish, now: start, calendar: calendar))
        precondition(!m.note("  ", for: .fish, now: start))
        precondition(!m.note(String(repeating: "家", count: 201), for: .fish, now: start))
        precondition(m.note("  水草在动  ", for: .fish, now: start))
        let saved = try JSONEncoder().encode(m)
        var reopened = try JSONDecoder().decode(HomeTrialState.self, from: saved)
        precondition(reopened == m && reopened.entries.first?.text == "水草在动")
        precondition(!reopened.join(.fish, now: start, calendar: calendar))
        precondition(reopened.join(.turtle, now: start.addingTimeInterval(65), calendar: calendar))
        precondition(reopened.entries.count == 4)
        precondition(HomeTrialState.localMode == ProcessInfo.processInfo.arguments.contains("-HomeTrial"))
        print("PASS: independent meals, midnight reset, journal validation, persisted data and trial routing")
    }
}
