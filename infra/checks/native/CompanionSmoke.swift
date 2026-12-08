import Foundation

@main struct CompanionSmoke {
    static let second: UInt64 = 1_000_000_000

    static func main() {
        var focus = CompanionClock()
        precondition(focus.remaining == 1500 && focus.state == .waiting)
        focus.send(.tick, at: 60 * second)
        precondition(focus.elapsed == 0)
        focus.send(.playing, at: 61 * second)
        focus.send(.tick, at: 61 * second + second / 2)
        precondition(focus.remaining == 1500)
        focus.send(.buffering, at: 62 * second + second / 2)
        focus.send(.tick, at: 90 * second)
        precondition(focus.elapsed == 3 * second / 2 && focus.state == .waiting)
        focus.send(.playing, at: 101 * second)
        focus.send(.pause, at: 159 * second + second / 2)
        precondition(focus.minutes == 1 && focus.remaining == 1440)
        focus.send(.playing, at: 300 * second)
        focus.send(.interrupt, at: 500 * second)
        precondition(focus.seconds == 60 && focus.state == .paused)
        focus.send(.resume, at: 600 * second)
        focus.send(.playing, at: 612 * second)
        focus.send(.interrupt, at: 624 * second)
        // Backgrounding, a resting resident or an offline room require an explicit resume.
        focus.send(.playing, at: 12_000 * second)
        precondition(focus.state == .interrupted && focus.seconds == 72)
        focus.send(.resume, at: 12_020 * second)
        focus.send(.playing, at: 12_025 * second)
        focus.send(.tick, at: 12_040 * second)
        focus.send(.tick, at: 12_039 * second)
        focus.send(.playing, at: 12_040 * second)
        precondition(focus.seconds == 87 && focus.state == .running)
        focus.send(.tick, at: 13_453 * second - 1)
        precondition(focus.remaining == 1 && !focus.complete && focus.minutes == 24)
        focus.send(.tick, at: 13_453 * second)
        precondition(focus.complete && focus.minutes == 25 && focus.state == .finished)
        for event: CompanionClock.Event in [.resume, .playing, .pause, .buffering, .interrupt, .tick] {
            focus.send(event, at: UInt64.max)
            precondition(focus.state == .finished && focus.elapsed == 1500 * second)
        }
        var short = CompanionClock()
        short.send(.playing, at: 0)
        short.send(.finish, at: 59 * second)
        short.send(.tick, at: 1600 * second)
        precondition(short.minutes == 0 && short.seconds == 59 && !short.complete && short.state == .finished)
        var delayed = CompanionClock()
        delayed.send(.playing, at: 0)
        delayed.send(.tick, at: UInt64.max)
        precondition(delayed.complete && delayed.seconds == 1500)
        print("Companion clock passed: live playback, stalls, pause, interruption, exact completion and early ending.")
    }
}
