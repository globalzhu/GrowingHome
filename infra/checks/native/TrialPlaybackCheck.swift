import AVFoundation
import Foundation

// Exercise the production AVPlayer state machine on macOS. No phone and no ECS writes.
@main struct TrialPlaybackCheck {
  @MainActor static func main() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let fixture = URL(fileURLWithPath: CommandLine.arguments[1])
    let pending = directory.appendingPathComponent("published.mp4")
    let following = directory.appendingPathComponent("following.mp4")
    try FileManager.default.copyItem(at: fixture, to: following)
    let p = TrialPlayback()
    func wait(_ message: String, _ condition: () -> Bool) async throws {
      for _ in 0..<120 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(100))
      }
      throw NSError(domain: "TrialPlaybackCheck", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
    p.display(pending, play: true)
    try await wait("missing item must expose retry") { p.hint == .failed }
    precondition(p.source == pending && !p.ready)
    try FileManager.default.copyItem(at: fixture, to: pending)
    p.retry(pending, play: true)
    try await wait("retry should recover with the same URL") { p.player.currentItem?.status == .readyToPlay }
    p.displayed(for: pending)
    precondition(p.ready && p.hint == .none)
    let previous = p.player.currentItem!
    p.display(following, play: true)
    p.displayed(for: pending)
    precondition(!p.ready, "an old card must not reveal the new card")
    NotificationCenter.default.post(name: .AVPlayerItemDidPlayToEndTime, object: previous)
    try await wait("new item should load") { p.player.currentItem?.status == .readyToPlay }
    p.displayed(for: following)
    precondition(p.ready && p.player.currentItem !== previous && p.source == following)
    p.display(following, play: false)
    precondition(p.player.rate == 0)
    p.release()
    precondition(p.source == nil && p.player.currentItem == nil && !p.ready && p.hint == .none)
    if CommandLine.arguments.count > 2, let remote = URL(string: CommandLine.arguments[2]) {
      p.display(remote, play: true)
      let original = p.player.currentItem
      try await Task.sleep(for: .milliseconds(4300))
      precondition(p.source == remote && p.player.currentItem === original && p.hint == .slow)
      try await wait("slow remote asset should remain selected and become playable") {
        p.player.currentItem?.status == .readyToPlay
      }
      p.displayed(for: remote)
      precondition(p.ready && p.hint == .none)
      p.release()
      p.warm(remote)
      try await wait("next video should already have media bytes before selection") { p.pendingBufferedSeconds > 0 }
      p.clearPreload()
      precondition(p.pendingBufferedSeconds == 0)
      p.warm(remote)
      try await wait("next video should buffer again after cancellation") { p.pendingBufferedSeconds > 0 }
      let oldPlayer = p.player
      p.display(remote, play: true)
      precondition(p.player !== oldPlayer && p.player.currentItem?.status == .readyToPlay)
      precondition(p.pendingBufferedSeconds == 0)
      p.release()
    }
    print("PASS · failed asset, retry, stale first frame, switch, pause, release, slow remote first frame, buffered preload, cancellation and promotion")
  }
}
