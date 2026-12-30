import AVFoundation
import Combine
import Foundation

// Only the room metadata is stubbed. The actual AVPlayers fetch loopback HLS.
enum TrialMediaAudio { static func configurePlayback() {} }

@MainActor final class PetService {
  static let shared = PetService()
  static let apiBase = "http://127.0.0.1:" + String(UInt16(CommandLine.arguments[1])!)
  enum Issue: Error { case api(String) }
  struct LiveRoom {
    struct Water { let at, celsius: Double }
    struct Qualities {
      let auto, standard, smooth: String
      var balanced: String?
      var sourceWidth, sourceHeight: Int?
    }
    let state: String
    let water: [Water]?
    let channel, path: String?
    var fastPath: String? = nil
    let expires: Double?
    let qualities: Qualities?
  }
  var online = true
  var fastPath: String?
  var variants = true
  var reduced = false
  var directory = "camera"
  var delayNextPoll = false
  var requests = 0
  func liveRoom(pet: String, token: String) async throws -> LiveRoom {
    precondition(pet == "camera" && token == "fixture")
    requests += 1
    if delayNextPoll {
      delayNextPoll = false
      try await Task.sleep(for: .seconds(9))
      throw URLError(.timedOut)
    }
    let base = "live-stream/" + directory + "/"
    return LiveRoom(state: online ? "live" : "offline", water: [.init(at: 1, celsius: 25)],
      channel: "channel", path: base + "index.m3u8", fastPath: fastPath,
      expires: Date().addingTimeInterval(300).timeIntervalSince1970 * 1000,
      qualities: variants ? .init(auto: base + "auto.m3u8", standard: base + "standard.m3u8", smooth: base + "smooth.m3u8",
                                balanced: base + "balanced.m3u8", sourceWidth: reduced ? 426 : 2304,
                                sourceHeight: reduced ? 240 : 1296) : nil)
  }
}

@main @MainActor struct LivePlaybackCheck {
  static func wait(timeout: Duration = .seconds(12), _ condition: () -> Bool, line: UInt = #line) async throws {
    let end = ContinuousClock.now.advanced(by: timeout)
    while !condition() {
      precondition(ContinuousClock.now < end, "Timed out at line \(line)")
      try await Task.sleep(for: .milliseconds(20))
    }
  }

  static func checkWater() {
    typealias Water = PetService.LiveRoom.Water
    let now = Date(timeIntervalSince1970: 100)
    let older = Water(at: 75_000, celsius: 24)
    let recent = Water(at: 89_000, celsius: 26)
    let invalid = Water(at: 99_000, celsius: 85)
    let future = Water(at: 102_001, celsius: 22)
    let latest = Water.latest(in: [older, recent, invalid, future], now: now)
    precondition(latest?.celsius == 26 && latest?.age(at: now) == 11)
    precondition(latest?.age(at: now.addingTimeInterval(19)) == nil)
    let same = Water(at: 100_000, celsius: recent.celsius)
    precondition(Water.latest(in: [recent, same], now: now)?.age(at: now) == 0)
    precondition(Water.latest(in: [invalid, future], now: now) == nil)
  }

  static func main() async throws {
    checkWater()
    let wide = CGSize(width: 1280, height: 720)
    let portrait = CGRect(x: 0, y: 0, width: 393, height: 852)
    let fit = LiveViewport(source: wide, bounds: portrait, fill: false)
    precondition(fit.crop.size == wide && fit.frame.width == portrait.width && fit.frame.midY == portrait.midY)
    let fill = LiveViewport(source: wide, bounds: portrait, fill: true)
    precondition(fill.crop == CGRect(x: 473, y: 0, width: 334, height: 720))
    precondition(fill.frame.contains(portrait) && fill.frame.midX == portrait.midX)
    let tall = LiveViewport(source: CGSize(width: 720, height: 1440),
                            bounds: CGRect(x: 0, y: 0, width: 852, height: 393), fill: true)
    precondition(tall.crop == CGRect(x: 0, y: 553, width: 720, height: 334))
    checkTankFraming()
    checkLadder()
    checkStalls()
    checkInitialBuffer()

    let suite = "LivePlaybackCheck." + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let source = CGSize(width: 2304, height: 1296)
    let stream = LivePlayback(defaults: defaults, upgradeDelay: .seconds(10)), service = PetService.shared
    // A video-only camera requires an active display sink. The pending
    // player has no access to this layer until the switch succeeds.
    let layer = AVPlayerLayer()
    var ready: AnyCancellable?
    var dropNextHandoff = false
    let display = stream.$player.sink { player in
      ready?.cancel()
      layer.player = player
      guard let player, let item = player.currentItem else { return }
      if dropNextHandoff {
        dropNextHandoff = false
        return // The visible layer never acknowledges this warmed item.
      }
      // Mirror LiveSurfaceView. A prewarmed replacement can leave the layer
      // ready throughout the handoff, and item readiness can arrive last.
      ready = Publishers.CombineLatest3(layer.publisher(for: \.isReadyForDisplay),
        item.publisher(for: \.status), player.publisher(for: \.timeControlStatus))
        .receive(on: DispatchQueue.main).sink { _ in
          guard player === layer.player else { return }
          stream.reportDisplay(player, ready: layer.isReadyForDisplay && item.status == .readyToPlay)
        }
    }
    defer { display.cancel(); ready?.cancel() }
    var changes = 0
    let observer = stream.objectWillChange.sink { changes += 1 }
    defer { observer.cancel() }
    func watch() -> Task<Void, Never> {
      Task { await stream.watch(pet: "camera", token: "fixture", muted: true) }
    }
    if CommandLine.arguments.contains("--fast") {
      service.fastPath = "live-stream/camera/fast.m3u8"
      let viewing = watch()
      defer { viewing.cancel() }
      try await wait { stream.player?.timeControlStatus == .playing && layer.isReadyForDisplay }
      let fast = stream.player!
      let item = fast.currentItem!
      precondition((item.asset as? AVURLAsset)?.url.lastPathComponent == "fast.m3u8")
      precondition(item.configuredTimeOffsetFromLive.seconds == 3 && item.preferredForwardBufferDuration == 8)
      precondition(fast.automaticallyWaitsToMinimizeStalling && item.presentationSize == source)
      stream.select(.high)
      precondition(stream.player === fast && stream.quality == .high)
      let start = fast.currentTime().seconds
      try await wait { fast.currentTime().seconds - start >= 3 }
      precondition((item.accessLog()?.events.last?.numberOfStalls ?? 0) == 0)
      // Only the short playlist freezes. Restore a larger reserve at 2K
      // and keep the user's choice through the next room poll.
      try await wait(timeout: .seconds(18)) {
        stream.player !== fast && stream.player?.timeControlStatus == .playing && layer.isReadyForDisplay
      }
      let fallback = stream.player!
      precondition(fallback.currentItem?.presentationSize == source && stream.quality == .high)
      precondition(fallback.currentItem?.configuredTimeOffsetFromLive.seconds == 8)
      precondition((fallback.currentItem?.asset as? AVURLAsset)?.url.lastPathComponent == "index.m3u8")
      let count = service.requests
      try await wait { service.requests > count }
      precondition(stream.player === fallback && stream.switching == nil)
      print("Short HLS played 2K and recovered to buffered 2K without changing the selected quality")
      return
    }
    service.fastPath = "live-stream/different-grant/fast.m3u8"
    let preview = watch()
    try await wait { stream.player != nil }
    let original = stream.player
    preview.cancel()
    await preview.value
    let room = watch()
    try await Task.sleep(for: .milliseconds(150))
    precondition(stream.player === original && service.requests == 1)
    try await wait { original?.timeControlStatus == .playing && layer.isReadyForDisplay }
    precondition(stream.player === original, "A new two-fragment broadcast caused a premature restart")
    precondition(stream.quality == .auto && original?.currentItem?.presentationSize == source)
    precondition((original?.currentItem?.asset as? AVURLAsset)?.url.lastPathComponent == "index.m3u8")
    precondition(original?.automaticallyWaitsToMinimizeStalling == true)
    precondition(original?.currentItem?.preferredForwardBufferDuration == 8)
    precondition(original?.currentItem?.configuredTimeOffsetFromLive.seconds == 8)
    let before = changes, count = service.requests
    try await wait { service.requests > count }
    precondition(changes == before, "Unchanged room data invalidated the UI")
    precondition(stream.ladder.source == "2K" && stream.ladder.supports(.balanced))
    for mode in [LiveQuality.high, .auto] {
      stream.select(mode)
      precondition(stream.quality == mode && stream.switching == nil && stream.player === original)
      precondition(defaults.string(forKey: "live.quality") == mode.rawValue)
    }
    dropNextHandoff = true
    stream.select(.balanced)
    try await wait { stream.quality == .balanced }
    let lost = stream.player
    // Request a second (blocked) switch immediately. The visible item
    // must recover before that switch times out, without cancelling it.
    stream.select(.smooth)
    try await wait {
      stream.player !== lost && layer.isReadyForDisplay && stream.player?.timeControlStatus == .playing &&
        stream.player?.currentItem?.presentationSize == wide
    }
    precondition(stream.quality == .balanced && lost?.currentItem == nil)
    precondition(stream.switching == .smooth)
    stream.select(.balanced)
    let fixed = stream.player
    service.variants = false
    try await wait { !stream.ladder.available }
    precondition(stream.player === fixed && stream.switching == nil)
    service.variants = true
    try await wait { stream.ladder.available }
    precondition(stream.player === fixed)
    stream.select(.smooth)
    let pending = changes
    stream.select(.smooth)
    precondition(changes == pending && stream.switching == .smooth)
    stream.select(.standard)
    try await wait { stream.quality == .standard && layer.isReadyForDisplay }
    // The new source can be smaller than a saved choice while an old
    // fragment is still visible. Retain the choice for the next full feed.
    service.reduced = true
    try await wait { stream.quality == .high && layer.isReadyForDisplay }
    precondition(stream.ladder.choices == [.auto, .high] && stream.qualityNotice == nil)
    stream.select(.smooth)
    precondition(stream.switching == nil && defaults.string(forKey: "live.quality") == "standard")
    service.reduced = false
    try await wait { stream.quality == .standard && layer.isReadyForDisplay }
    // A source change also invalidates an in-flight switch to a smaller lane.
    stream.select(.smooth)
    precondition(stream.switching == .smooth)
    service.reduced = true
    try await wait { stream.quality == .high && layer.isReadyForDisplay }
    precondition(stream.switching == nil && stream.qualityNotice == nil)
    precondition(defaults.string(forKey: "live.quality") == "smooth")
    stream.select(.auto)
    service.reduced = false
    try await wait { stream.ladder.supports(.standard) }
    stream.select(.standard)
    try await wait { stream.quality == .standard && layer.isReadyForDisplay }
    // A reattached layer may briefly report the previous item's readiness.
    // Verify visible progress before testing preservation of a healthy item.
    guard let startTime = stream.player?.currentTime().seconds else { preconditionFailure() }
    try await wait {
      guard let player = stream.player else { return false }
      return stream.quality == .standard && layer.isReadyForDisplay &&
        player.timeControlStatus == .playing && player.currentTime().seconds > startTime + 0.25
    }
    let active = stream.player
    precondition(active !== original && active?.timeControlStatus == .playing)
    stream.select(.smooth)
    try await wait { stream.switching == nil && stream.qualityNotice != nil }
    precondition(stream.player === active, "An unsuccessful switch replaced the visible player")
    precondition(active?.timeControlStatus == .playing, "Current playback stopped during a failed switch")
    precondition(layer.isReadyForDisplay, "The original layer lost its picture during a failed switch")
    stream.select(.auto)
    try await wait { stream.quality == .auto && layer.isReadyForDisplay }
    precondition(stream.player?.currentItem?.presentationSize == source)
    service.online = false
    try await wait { stream.player == nil }
    let offline = changes, polls = service.requests
    try await wait { service.requests > polls }
    precondition(changes == offline, "Unchanged offline state invalidated the UI")

    // The clock runs on audio alone. The following metadata poll also
    // hangs, and neither intermediate recovery playlist responds.
    service.directory = "outage"
    service.online = true
    try await wait { stream.player != nil }
    let audio = stream.player!
    service.delayNextPoll = true
    try await wait { audio.timeControlStatus == .playing && audio.currentTime().seconds > 0.1 }
    precondition(!layer.isReadyForDisplay && stream.quality == .auto)
    let clock = audio.currentTime().seconds
    try await wait { audio.currentTime().seconds > clock + 0.5 }
    try await wait { stream.quality == .balanced }
    precondition(audio.currentItem == nil, "Timed-out player is still fetching media")
    stream.reportDisplay(audio, ready: true)
    try await wait { stream.quality == .standard }
    try await wait { stream.quality == .smooth }
    let recovered = stream.player
    try await wait { layer.isReadyForDisplay && stream.player?.timeControlStatus == .playing }
    precondition(stream.player === recovered, "Slow first frame was interrupted")
    precondition(stream.player?.currentItem?.presentationSize.height == 360)
    precondition(recovered?.currentItem?.configuredTimeOffsetFromLive.seconds == 8)
    precondition(defaults.string(forKey: "live.quality") == "auto")
    stream.reportDisplay(audio, ready: false)
    try await Task.sleep(for: .seconds(8))
    precondition(stream.player === recovered && layer.isReadyForDisplay, "Stale display callback restarted healthy playback")
    // Each new lane must itself sustain playback before the next probe.
    let upgrades: [(LiveQuality, CGFloat)] = [(.standard, 480), (.balanced, 720), (.auto, 1296)]
    for (mode, height) in upgrades {
      try await wait(timeout: .seconds(22)) {
        stream.quality == mode && layer.isReadyForDisplay && stream.player?.timeControlStatus == .playing
      }
      precondition(stream.player?.currentItem?.presentationSize.height == height)
      precondition(defaults.string(forKey: "live.quality") == "auto")
    }
    precondition(stream.qualityNotice == nil && stream.player?.currentItem?.presentationSize == source)
    room.cancel()
    await room.value
    stream.stop()

    // This preview opens on an established 2K stream with a nonzero playhead.
    service.directory = "running"
    let start = ContinuousClock.now
    let running = watch()
    defer { running.cancel() }
    try await wait { stream.player?.timeControlStatus == .playing && layer.isReadyForDisplay }
    let latency = ContinuousClock.now - start
    guard let player = stream.player, let item = player.currentItem else { preconditionFailure() }
    let initialTime = player.currentTime().seconds
    try await wait { player.currentTime().seconds > initialTime + 0.1 }
    guard let range = item.loadedTimeRanges.first?.timeRangeValue else { preconditionFailure() }
    precondition(range.containsTime(item.currentTime()) && range.duration.seconds < 2.5,
                 "Playback waited for the delayed second segment")
    try await wait { player.currentTime().seconds > initialTime + 2.1 }
    precondition(stream.player === player && player.automaticallyWaitsToMinimizeStalling)
    print("Visible playback after \(latency), clock advanced during first fragment and into the second")
    print("Live preview reuse, original-first playback, HLS switching, cancellation, offline recovery, audio-only playback, fallback to 360p, recovery to 2K and viewport checks passed")
  }

  static func checkInitialBuffer() {
    func time(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 600) }
    func range(_ start: Double, _ length: Double) -> NSValue {
      NSValue(timeRange: CMTimeRange(start: time(start), duration: time(length)))
    }
    let head = time(6)
    let first = [range(6, 1.86)]
    precondition(LivePlayback.canStartEarly(at: head, ranges: first, elapsed: .seconds(1)))
    precondition(!LivePlayback.canStartEarly(at: head, ranges: first, elapsed: .seconds(1.8)))
    precondition(!LivePlayback.canStartEarly(at: head, ranges: [], elapsed: .zero))
    // A long range before the playhead or beyond a gap cannot prevent a stall.
    let split = [range(2, 5), range(8, 6)]
    precondition(!LivePlayback.canStartEarly(at: head, ranges: split, elapsed: .milliseconds(200)))
    precondition(LivePlayback.canStartEarly(at: head, ranges: [range(6, 3.86)], elapsed: .seconds(2)))
  }

  static func checkStalls() {
    var history = LiveStallHistory()
    for _ in 0..<6 { precondition(!history.record(advanced: false)) }
    for _ in 0..<15 { precondition(!history.record(advanced: true)) }
    // Two stalls separated by visible playback still leave 8 of 15 samples frozen.
    for _ in 0..<4 { precondition(!history.record(advanced: false)) }
    for _ in 0..<7 { precondition(!history.record(advanced: true)) }
    for _ in 0..<3 { precondition(!history.record(advanced: false)) }
    precondition(history.record(advanced: false))
  }

  static func checkLadder() {
    let base = "live-stream/clip/"
    var paths = PetService.LiveRoom.Qualities(auto: base + "auto.m3u8",
      standard: base + "standard.m3u8", smooth: base + "smooth.m3u8")
    let legacy = LiveLadder(paths, prefix: base)
    precondition(legacy.available && !legacy.supports(.balanced) && legacy.source == nil)
    let measured = LiveLadder(paths, prefix: base, original: CGSize(width: 426, height: 240))
    precondition(measured.choices == [.auto, .high] && measured.source == "240p")
    precondition(legacy.recovery(from: .high) == .standard)
    precondition(legacy.recovery(from: .auto) == .standard)
    precondition(legacy.upgrade(from: .standard) == .auto)
    paths.balanced = "live-stream/other/balanced.m3u8"
    precondition(!LiveLadder(paths, prefix: base).supports(.balanced))
    paths.balanced = base + "balanced.m3u8"
    let ladder = LiveLadder(paths, prefix: base)
    precondition(ladder.recovery(from: .auto) == .balanced)
    precondition(ladder.recovery(from: .high) == .balanced)
    precondition(ladder.recovery(from: .balanced) == .standard)
    precondition(ladder.recovery(from: .standard) == .smooth)
    precondition(ladder.recovery(from: .smooth) == .smooth)
    precondition(ladder.upgrade(from: .smooth) == .standard)
    precondition(ladder.upgrade(from: .standard) == .balanced)
    precondition(ladder.upgrade(from: .balanced) == .auto)
    precondition(LiveLadder().recovery(from: .auto) == .auto)
    precondition(!LiveLadder(paths, prefix: "other/").available)
    // A camera can step down while the server still lists the old lanes.
    let reducedSources: [(Int, Int, [LiveQuality])] = [
      (2304, 1296, [.balanced, .standard, .smooth]), (720, 1440, [.standard, .smooth]),
      (854, 480, [.smooth]), (640, 360, []), (426, 240, []),
    ]
    for (width, height, smaller) in reducedSources {
      paths.sourceWidth = width
      paths.sourceHeight = height
      let reduced = LiveLadder(paths, prefix: base, original: CGSize(width: 640, height: 360))
      precondition(reduced.choices == [.auto, .high] + smaller)
      precondition(LiveQuality.allCases.filter(reduced.supports) == reduced.choices)
      let next = smaller.first ?? .auto
      precondition(reduced.recovery(from: .auto) == next)
      if next != .auto {
        precondition(reduced.recovery(from: .high) == next)
        precondition(reduced.upgrade(from: next) == .auto)
      }
    }
    precondition(LiveQuality.sizeLabel(width: 2304, height: 1296) == "2K")
    precondition(LiveQuality.sizeLabel(width: 1080, height: 1920) == "1080p")
    precondition(LiveQuality.sizeLabel(width: 1280, height: 720) == "720p")
  }

  private static func checkTankFraming() {
    let landscape = CGRect(x: 8, y: 6, width: 926, height: 428)
    let portrait = CGRect(x: 8, y: 6, width: 428, height: 926)
    precondition(LiveViewport(source: .zero, bounds: portrait, fill: false).videoFrame == .zero)
    let epsilon: CGFloat = 0.00001
    for source in [CGSize(width: 2304, height: 1296), CGSize(width: 1280, height: 720), CGSize(width: 854, height: 480),
                   CGSize(width: 640, height: 360)] {
      let baseline = LiveViewport(source: source, bounds: portrait, fill: false)
      let full = LiveViewport(source: source, bounds: portrait, fill: true)
      let zoom = LiveViewport(source: source, bounds: portrait, fill: false, fitZoom: 1.5)
      precondition(baseline == LiveViewport(source: source, bounds: portrait, fill: false,
                                            horizontalFocus: 0.1, fitZoom: -1))
      precondition(full == LiveViewport(source: source, bounds: portrait, fill: true, fitZoom: 100))
      precondition(abs(zoom.videoFrame.width - 1.5 * portrait.width) < epsilon)
      precondition(zoom.videoFrame.height < portrait.height && zoom.videoFrame.midY == portrait.midY)
      for bounds in [portrait, landscape] {
        checkPinch(source: source, bounds: bounds)
        checkPinch(source: CGSize(width: source.height, height: source.width), bounds: bounds)
      }
      for mode in [false, true] {
        let reference = mode ? full : zoom
        var previous = CGFloat.infinity
        for n in -1...101 {
          let focus = CGFloat(n) / 100
          let view = LiveViewport(source: source, bounds: portrait, fill: mode, horizontalFocus: focus, fitZoom: 1.5)
          let native = view.videoFrame
          precondition(native.minX <= previous && native.minX <= portrait.minX + epsilon)
          precondition(native.maxX >= portrait.maxX - epsilon)
          previous = native.minX
          if n <= 0 { precondition(abs(native.minX - portrait.minX) < epsilon && view.crop.minX == 0) }
          if n >= 100 { precondition(abs(native.maxX - portrait.maxX) < epsilon && view.crop.maxX == source.width) }
          // The shader and native fallback must agree in every position,
          // without resizing a Metal drawable mid-gesture or exposing seams.
          precondition(view.crop.size == reference.crop.size && view.crop == view.crop.integral)
          precondition(view.frame.minX <= portrait.minX + epsilon && view.frame.maxX >= portrait.maxX - epsilon)
          precondition(abs(view.frame.minX - native.minX - view.crop.minX * native.width / source.width) < epsilon)
          precondition(abs(view.frame.width / view.crop.width - native.height / source.height) < epsilon)
        }
      }
    }
  }

  private static func checkPinch(source: CGSize, bounds: CGRect) {
    let fit = LiveViewport(source: source, bounds: bounds, fill: false)
    let epsilon: CGFloat = 0.00001
    precondition(fit.fittedSize.width <= bounds.width + epsilon && fit.fittedSize.height <= bounds.height + epsilon)
    for zoom: CGFloat in [0.1, 1, 1.5, 3.25, 6, 9] {
      let centered = LiveViewport(source: source, bounds: bounds, fill: false, fitZoom: zoom)
      let clamped = min(6, max(1, zoom))
      precondition(abs(centered.videoFrame.width - fit.fittedSize.width * clamped) < epsilon)
      precondition(abs(centered.videoFrame.height - fit.fittedSize.height * clamped) < epsilon)
      for i in -1...21 {
        let focus = CGFloat(i) / 20
        let view = LiveViewport(source: source, bounds: bounds, fill: false, horizontalFocus: 1 - focus,
                                fitZoom: zoom, verticalFocus: focus)
        let frame = view.videoFrame
        let scale = frame.width / source.width
        let visible = frame.intersection(bounds)
        precondition(view.fittedSize == fit.fittedSize)
        precondition(view.crop.size == centered.crop.size && view.crop.integral == view.crop)
        precondition(CGRect(origin: .zero, size: source).contains(view.crop))
        precondition(view.frame.insetBy(dx: -epsilon, dy: -epsilon).contains(visible))
        precondition(abs(frame.minX + view.crop.minX * scale - view.frame.minX) < epsilon)
        precondition(abs(frame.minY + (source.height - view.crop.maxY) * scale - view.frame.minY) < epsilon)
        precondition(abs(view.frame.height / view.crop.height - scale) < epsilon)
        if frame.height <= bounds.height + epsilon {
          precondition(abs(frame.midY - bounds.midY) < epsilon && view.crop.height == source.height)
        } else if i <= 0 {
          precondition(abs(frame.minY - bounds.minY) < epsilon && view.crop.maxY == source.height)
        } else if i >= 20 {
          precondition(abs(frame.maxY - bounds.maxY) < epsilon && view.crop.minY == 0)
        }
      }
    }
  }
}
