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
    let sameItem = p.player.currentItem
    p.setSpeed(1.5)
    precondition(p.player.rate == 0 && p.player.defaultRate == 1.5)
    p.display(following, play: true)
    try await wait("chosen rate must apply on resume") { p.player.rate == 1.5 }
    p.setSpeed(2)
    precondition(p.player.rate == 2)
    p.setSpeed(1.5)
    precondition(p.player.rate == 1.5 && p.player.currentItem === sameItem)
    p.setSpeed(1)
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
      let cachedRemote = p.player.currentItem
      p.display(following, play: true, retainRecent: true)
      try await wait("second work must become ready") { p.player.currentItem?.status == .readyToPlay }
      let cachedFollowing = p.player.currentItem
      p.display(remote, play: false, retainRecent: true)
      try await Task.sleep(for: .milliseconds(400))
      precondition(p.player.currentItem === cachedRemote && p.player.rate == 0,
                   "warm revisit must reuse the actual item without resuming a paused work")
      p.display(nil, play: false, retainRecent: true)
      p.display(remote, play: true, retainRecent: true)
      precondition(p.player.currentItem === cachedRemote, "crossing an album should retain the last video")
      try await wait("cached revisit must advance playback") { p.player.currentTime().seconds > 0.05 }
      p.clearPreload()
      p.display(following, play: true)
      precondition(p.player.currentItem !== cachedFollowing)
      p.release()
    }
    if CommandLine.arguments.count > 3, let clip = URL(string: CommandLine.arguments[3]) {
      p.warm(clip)
      try await wait("progressive GET must prepare actual samples") { p.pendingBufferedSeconds > 0 }
      p.display(clip, play: true, retainRecent: true)
      try await wait("content-addressed clip must play") { p.player.currentTime().seconds > 0.1 }
      precondition(TrialClipStream.matches(p.player.currentItem!, clip))
      try await wait("downloaded bytes should be available to the feed offline") { p.hasCompleteClip(clip) }
      let interruptedItem = p.player.currentItem
      p.suspend()
      let stoppedAt = p.player.currentTime().seconds
      try await Task.sleep(for: .milliseconds(240))
      precondition(p.player.rate == 0 && abs(p.player.currentTime().seconds - stoppedAt) < 0.08)
      p.display(clip, play: true, retainRecent: true)
      precondition(p.player.currentItem === interruptedItem && p.hasCompleteClip(clip))
      try await wait("resume must advance from the interrupted position") { p.player.currentTime().seconds > stoppedAt + 0.05 }
      p.display(following, play: true, retainRecent: true)
      p.clearPreload(keepCompleted: true, keepRecent: true)
      precondition(p.hasCompleteClip(clip))
      p.display(clip, play: true, retainRecent: true)
      precondition(p.player.currentItem === interruptedItem && !p.player.isMuted)
      p.setMuted(true)
      precondition(p.player.isMuted)
      p.setMuted(false)
      let output = AVPlayerItemVideoOutput(pixelBufferAttributes: nil)
      interruptedItem!.add(output)
      let start = ProcessInfo.processInfo.systemUptime
      var decoded: CMTime?
      var advanced = false
      for _ in 0..<150 {
        let now = p.player.currentTime()
        if output.hasNewPixelBuffer(forItemTime: now) {
          var pts = CMTime.invalid
          if output.copyPixelBuffer(forItemTime: now, itemTimeForDisplay: &pts) != nil {
            if let decoded, pts > decoded { advanced = true; break }
            decoded = pts
          }
        }
        try await Task.sleep(for: .milliseconds(10))
      }
      let elapsed = ProcessInfo.processInfo.systemUptime - start
      precondition(advanced && elapsed < 1.5, "retained decoder did not advance")
      print("Cache revisit to advancing decoded frame: ", Int(elapsed * 1000), "ms")
      interruptedItem!.remove(output)
      try await wait("revisit must play from retained bytes") { p.player.currentTime().seconds > 0.1 }
      p.release()
      p.clearPreload()
      precondition(!p.hasCompleteClip(clip))
      let recover = clip.deletingLastPathComponent().appendingPathComponent("recover").appendingPathComponent(clip.lastPathComponent)
      p.display(recover, play: true)
      try await wait("failed single GET must expose retry") { p.hint == .failed }
      p.retry(recover, play: true)
      try await wait("retry must discard failed bytes and accept a response without Content-Length") {
        p.player.currentTime().seconds > 0.1
      }
      p.release()
      p.clearPreload()
      let base = clip.deletingLastPathComponent()
      let abandoned = base.appendingPathComponent("abandon").appendingPathComponent(clip.lastPathComponent)
      p.warm(abandoned)
      let (_, started) = try await URLSession.shared.data(from: base.appendingPathComponent("speculative-started"))
      precondition((started as? HTTPURLResponse)?.statusCode == 200)
      p.warm(nil)
      let current = base.appendingPathComponent("current").appendingPathComponent(clip.lastPathComponent)
      let upcoming = base.appendingPathComponent("following").appendingPathComponent(clip.lastPathComponent)
      p.display(current, play: true)
      p.warm(upcoming)
      try await wait("scheduled prefetch must run after the current transfer finishes") {
        p.hasCompleteClip(current) && p.pendingBufferedSeconds > 0
      }
      p.release()
      p.clearPreload()

      // Jump past a speculative transfer, then cold-open three URLs on
      // the same origin. A fourth selection revisits bytes without a player.
      p.warm(base.appendingPathComponent("skipped").appendingPathComponent(clip.lastPathComponent))
      let (_, skipped) = try await URLSession.shared.data(from: base.appendingPathComponent("skipped-started"))
      precondition((skipped as? HTTPURLResponse)?.statusCode == 200)
      for index in [0, 1, 2, 0] {
        let url = base.appendingPathComponent("sequential/\(index)").appendingPathComponent(clip.lastPathComponent)
        let start = ProcessInfo.processInfo.systemUptime
        p.display(url, play: true, retainRecent: true)
        let item = p.player.currentItem!
        let output = AVPlayerItemVideoOutput(pixelBufferAttributes: nil)
        item.add(output)
        var decoded = false
        for _ in 0..<1000 {
          let time = p.player.currentTime()
          if time.seconds > 0.03 && output.hasNewPixelBuffer(forItemTime: time),
            output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) != nil {
            let elapsed = ProcessInfo.processInfo.systemUptime - start
            print("Clip \(index) selection to decoded frame after 30 ms of media: \(Int(elapsed * 1000)) ms")
            decoded = true
            break
          }
          try await Task.sleep(for: .milliseconds(10))
        }
        item.remove(output)
        precondition(decoded, "No decoded sample for sequential clip")
        try await wait("complete bytes must be retained for revisit") { p.hasCompleteClip(url) }
      }
      p.release()
      p.clearPreload()
    }
    print("PASS · failed asset, retry, stale first frame, switch, pause, release, slow remote first frame, buffered preload, cancellation, one GET across revisits and fresh transport on retry")
  }
}
