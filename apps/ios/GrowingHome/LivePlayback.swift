import AVFoundation
import Combine
import Foundation

enum LiveQuality: String, CaseIterable, Identifiable {
  // Keep "high" mapped to the source for existing saved preferences.
  case auto, high, balanced, standard, smooth
  var id: Self { self }
  var title: String {
    switch self {
    case .auto: "自动"
    case .high: "原画"
    case .balanced: "高清"
    case .standard: "标清"
    case .smooth: "流畅"
    }
  }
  // Start automatic playback on the original even when the server's
  // adaptive master would start on a smaller rendition.
  var file: String { self == .auto || self == .high ? "index.m3u8" : rawValue + ".m3u8" }
  var limit: Int? {
    switch self {
    case .auto, .high: nil
    case .balanced: 720
    case .standard: 480
    case .smooth: 360
    }
  }
  var detail: String {
    if let limit { return "最高 \(limit)p" }
    return self == .auto ? "原画优先，卡顿时自动降低清晰度" : "播放直播源原画"
  }

  static func sizeLabel(width: Int, height: Int) -> String? {
    let short = min(width, height)
    guard short > 0 else { return nil }
    if short >= 1296 && max(width, height) >= 2304 && short <= 1440 { return "2K" }
    return "\(short)p"
  }
}

// Validate every optional playlist against this specific viewing grant. The
// printed source size and the AVPlayer's current presentation size can differ.
struct LiveLadder: Equatable {
  let available: Bool
  let source: String?
  private let smaller: [LiveQuality]
  var choices: [LiveQuality] { [.auto, .high] + smaller }

  init(_ paths: PetService.LiveRoom.Qualities? = nil, prefix: String = "", original: CGSize? = nil) {
    available = paths?.auto == prefix + "auto.m3u8" &&
      paths?.standard == prefix + LiveQuality.standard.file &&
      paths?.smooth == prefix + LiveQuality.smooth.file
    let w = paths?.sourceWidth ?? 0, h = paths?.sourceHeight ?? 0
    let edge: Int
    if available, min(w, h) > 0 {
      source = LiveQuality.sizeLabel(width: w, height: h)
      edge = min(w, h)
    } else if available, let original, min(original.width, original.height) > 0 {
      // Older servers omit dimensions. Only an original item's size can
      // stand in for them, never that of a downscaled player.
      source = LiveQuality.sizeLabel(width: Int(original.width), height: Int(original.height))
      edge = Int(min(original.width, original.height))
    } else {
      source = nil
      edge = .max
    }
    // A 240p input is still 240p on both the 480p and 360p endpoints.
    // Don't re-encode an already small source just to change the label.
    smaller = available ? LiveQuality.allCases.filter { mode in
      guard let limit = mode.limit, edge > limit else { return false }
      return mode != .balanced || paths?.balanced == prefix + mode.file
    } : []
  }

  func supports(_ mode: LiveQuality) -> Bool {
    choices.contains(mode)
  }

  func recovery(from current: LiveQuality) -> LiveQuality {
    switch current {
    case .auto, .high: return smaller.first ?? current
    case .balanced: return smaller.first { $0 != .balanced } ?? .high
    case .standard, .smooth: return smaller.last ?? .high
    }
  }

  func upgrade(from current: LiveQuality) -> LiveQuality {
    guard let index = smaller.firstIndex(of: current), index > 0 else { return .auto }
    return smaller[index - 1]
  }
}

// The playback monitor samples once per second. Repeated short buffers can
// consume most of a viewing session without ever hitting the 7 s timeout.
struct LiveStallHistory {
  private var recent: [Bool] = []

  mutating func record(advanced: Bool) -> Bool {
    recent.append(!advanced)
    if recent.count > 15 { recent.removeFirst() }
    return !advanced && recent.filter { $0 }.count >= 8
  }
}

extension PetService.LiveRoom.Water {
  // The room returns probes in asset order. The header reports the newest
  // valid sample, while the video overlay reflects the frame's capture time.
  static func latest(in readings: [Self]?, now: Date) -> Self? {
    readings?.filter { $0.age(at: now) != nil }.max { $0.at < $1.at }
  }

  func age(at now: Date) -> Int? {
    let elapsed = now.timeIntervalSince1970 - at / 1000
    guard (-2..<30).contains(elapsed), (-55...125).contains(celsius), celsius != 85 else { return nil }
    return max(0, Int(elapsed))
  }
}

/// One connection for the current feed preview and its full-screen room.
/// A renewal or quality change may briefly own a second, muted player.
@MainActor
final class LivePlayback: ObservableObject {
  let expiredSession = PassthroughSubject<String, Never>()
  @Published private(set) var player: AVPlayer?
  @Published private(set) var water: PetService.LiveRoom.Water?
  @Published private(set) var message = "正在连接直播间…"
  @Published private(set) var quality: LiveQuality = .auto
  @Published private(set) var switching: LiveQuality?
  @Published private(set) var ladder = LiveLadder()
  @Published private(set) var qualityNotice: String?
  private let defaults: UserDefaults
  private let upgradeDelay: Duration
  private var stableSince: ContinuousClock.Instant?
  private var stalls = LiveStallHistory()
  private var preferred = LiveQuality.auto
  private var fastAvailable = false
  private var fastRetryAfter: ContinuousClock.Instant?
  private var playingFast: Bool {
    (player?.currentItem?.asset as? AVURLAsset)?.url.lastPathComponent == "fast.m3u8"
  }
  private var currentDirectory: URL?
  private var warmup: (player: AVPlayer, observation: AnyCancellable)?
  private var initialBuffer: AnyCancellable?
  private var nextPoll: ContinuousClock.Instant?
  private var retryAfter = Date.distantPast
  private(set) var channel: String?
  private var pet: String?
  private var token: String?
  private var owner: UUID?
  private var deadline = Date.distantPast
  private var expiry: Task<Void, Never>?
  private var release: Task<Void, Never>?
  private var displayReady = false
  private var awaitingFirstFrame = true
  private var checkingHandoff = false
  private var lastProgress = ContinuousClock.now
  private var lastTime: Double?
  private var muted = true

  init(defaults: UserDefaults = .standard, upgradeDelay: Duration = .seconds(15)) {
    self.defaults = defaults
    self.upgradeDelay = upgradeDelay
  }

  func matches(_ pet: String, _ token: String) -> Bool {
    self.pet == pet && self.token == token
  }

  func setMuted(_ value: Bool) {
    muted = value
    if !value { TrialMediaAudio.configurePlayback() }
    player?.isMuted = value
  }

  // The visible layer reports its own readiness. Neither a moving audio
  // clock nor the standby player's first frame proves the room has video.
  func reportDisplay(_ source: AVPlayer, ready: Bool) {
    guard source === player, displayReady != ready else { return }
    displayReady = ready
    stableSince = nil
    if ready { awaitingFirstFrame = false }
    lastProgress = .now
  }

  func stop() {
    owner = nil
    release?.cancel()
    pet = nil
    token = nil
    if water != nil { water = nil }
    clear("正在连接直播间…")
  }

  private func clear(_ reason: String) {
    expiry?.cancel()
    initialBuffer = nil
    cancelSwitch()
    nextPoll = nil
    currentDirectory = nil
    fastAvailable = false
    fastRetryAfter = nil
    if qualityNotice != nil { qualityNotice = nil }
    if ladder != LiveLadder() { ladder = LiveLadder() }
    retryAfter = .distantPast
    if let player {
      player.pause()
      player.replaceCurrentItem(with: nil)
      self.player = nil
    }
    channel = nil
    displayReady = false
    lastTime = nil
    deadline = .distantPast
    if message != reason { message = reason }
  }

  func watch(pet: String, token: String, muted: Bool) async {
    guard !Task.isCancelled else { return }
    if !matches(pet, token) { stop() }
    // Settings can change while this shared player is idle.
    preferred = LiveQuality(rawValue: defaults.string(forKey: "live.quality") ?? "") ?? .auto
    let id = UUID()
    owner = id
    self.pet = pet
    self.token = token
    release?.cancel()
    release = nil
    setMuted(muted)
    if deadline > Date(), player?.timeControlStatus == .paused { player?.play() }
    // A room poll may itself be waiting on the network. Check the media
    // independently, only while this view owns a still-valid grant.
    let monitor = Task { [weak self] in
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
        guard let self, self.owner == id else { return }
        self.checkPlayback()
      }
    }
    defer {
      monitor.cancel()
      if owner == id {
        cancelSwitch()
        player?.pause()
        // Keep the decoded item across SwiftUI's preview → cover transition.
        release = Task { [weak self] in
          try? await Task.sleep(for: .milliseconds(850))
          if !Task.isCancelled, self?.owner == id { self?.stop() }
        }
      }
    }
    // The preview and its room share one polling cadence. Reattaching a
    // healthy player doesn't need another authorization request immediately.
    if let nextPoll, deadline.timeIntervalSinceNow > 20,
       let item = player?.currentItem, item.status != .failed {
      try? await Task.sleep(until: nextPoll, clock: .continuous)
    }
    while !Task.isCancelled && owner == id {
      do {
        let room = try await PetService.shared.liveRoom(pet: pet, token: token)
        guard !Task.isCancelled, owner == id else { break }
        let reading = PetService.LiveRoom.Water.latest(in: room.water, now: .now)
        if water?.at != reading?.at || water?.celsius != reading?.celsius { water = reading }
        guard room.state == "live", let path = room.path, path.hasPrefix("live-stream/"), path.hasSuffix("/index.m3u8"),
              let url = URL(string: PetService.apiBase + "/app/v1/" + path),
              let target = room.channel, let expires = room.expires,
              Date(timeIntervalSince1970: expires / 1000) > Date() else {
          clear(room.state == "offline" ? "摄像头暂无信号，正在重连…" : "尚未开播")
          try await Task.sleep(for: .seconds(3))
          continue
        }
        if channel != target { clear("正在连接直播间…") }
        let directory = url.deletingLastPathComponent()
        // A legacy server exposes just the original. All variants must share
        // its authorized directory; never play an arbitrary URL from a room.
        let prefix = String(path.dropLast("index.m3u8".count))
        fastAvailable = room.fastPath == prefix + "fast.m3u8"
        let original = quality.limit == nil ? player?.currentItem?.presentationSize : nil
        let options = LiveLadder(room.qualities, prefix: prefix, original: original)
        if ladder != options {
          ladder = options
          // A new, smaller input can invalidate either player. Keep a working
          // item across an empty transcoder window, but never finish a switch
          // to a redundant encode once the source size is known.
          if options.source != nil {
            if warmup != nil && !options.supports(switching ?? quality) { cancelSwitch() }
            if !options.supports(quality) { retryAfter = .distantPast }
          }
        }
        let renew = deadline.timeIntervalSinceNow < 20
        let wanted = desiredQuality(renewing: renew)
        let changeLatency = playingFast != useFastStream(for: wanted)
        if player == nil || (warmup == nil && (renew || quality != wanted || changeLatency)) {
          let fresh = player == nil || renew || changeLatency
          prepare(wanted, directory: fresh ? directory : currentDirectory ?? directory, channel: target,
                  end: fresh ? Date(timeIntervalSince1970: expires / 1000) : deadline)
        }
      } catch {
        guard !Task.isCancelled, owner == id else { break }
        if case PetService.Issue.api("SIGN_IN") = error {
          stop()
          expiredSession.send(token)
          return
        }
        let transient: Set<URLError.Code> = [.timedOut, .networkConnectionLost, .notConnectedToInternet,
          .cannotConnectToHost, .dnsLookupFailed, .cannotFindHost]
        if let error = error as? URLError, transient.contains(error.code), deadline > Date(),
           let item = player?.currentItem, item.status != .failed {
          // The HLS stream can still be healthy while the separate room poll times out.
        } else {
          if water != nil { water = nil }
          clear("连接中断，正在重试…")
        }
      }
      let due = ContinuousClock.now.advanced(by: .seconds(3))
      nextPoll = due
      try? await Task.sleep(until: due, clock: .continuous)
    }
  }

  private func desiredQuality(renewing: Bool) -> LiveQuality {
    let target = ladder.supports(preferred) ? preferred : .high
    guard player != nil else { return target }
    // Keep a working lower stream during gaps in the transcoder's window.
    // Renewing its grant must not prematurely end a fallback either.
    if renewing && !ladder.supports(quality) { return target }
    guard ladder.available || ladder.supports(preferred), Date() >= retryAfter else { return quality }
    if ladder.source != nil && !ladder.supports(quality) { return target }
    if preferred == .auto && quality != .auto && quality != .high {
      guard ladder.available, let stableSince, ContinuousClock.now - stableSince >= upgradeDelay else {
        return quality
      }
      return ladder.upgrade(from: quality)
    }
    return target
  }

  func select(_ requested: LiveQuality) {
    guard let currentDirectory, let channel, player != nil, deadline > Date(),
          ladder.supports(requested) else { return }
    preferred = requested
    defaults.set(requested.rawValue, forKey: "live.quality")
    retryAfter = .distantPast
    if qualityNotice != nil { qualityNotice = nil }
    if requested == quality { cancelSwitch() }
    else if requested != switching {
      prepare(requested, directory: currentDirectory, channel: channel, end: deadline)
    }
  }

  private func cancelSwitch() {
    guard let pending = warmup else { return }
    warmup = nil
    pending.observation.cancel()
    pending.player.pause()
    pending.player.replaceCurrentItem(with: nil)
    if switching != nil { switching = nil }
  }

  private func useFastStream(for mode: LiveQuality) -> Bool {
    guard fastAvailable, mode == .auto || mode == .high else { return false }
    guard let fastRetryAfter else { return true }
    // A recovered stream must also show sustained progress before retrying.
    return .now >= fastRetryAfter && stableSince.map { .now - $0 >= upgradeDelay } == true
  }

  private func prepare(_ mode: LiveQuality, directory: URL, channel: String, end: Date,
                       recovering: Bool = false) {
    // A direct repair replaces only the visible item. A muted switch may
    // still be waiting for its own first frame and has its own timeout.
    if !recovering { cancelSwitch() }
    let fast = !recovering && useFastStream(for: mode)
    if !recovering, let player, player.currentItem?.status != .failed,
       directory == currentDirectory, end == deadline, mode.file == quality.file, fast == playingFast {
      // A preference change between 原画 and 自动 needs no second connection.
      quality = mode
      if mode == preferred { qualityNotice = nil }
      return
    }
    let item = AVPlayerItem(url: directory.appendingPathComponent(fast ? "fast.m3u8" : mode.file))
    // The short playlist publishes the same original bytes every second.
    // Start three segments back, keeping room for every available download.
    // Legacy streams, transcodes and recovery keep the larger safety margin.
    item.configuredTimeOffsetFromLive = CMTime(seconds: fast ? 3 : 8, preferredTimescale: 600)
    item.preferredForwardBufferDuration = 8
    item.automaticallyPreservesTimeOffsetFromLive = true
    let next = AVPlayer(playerItem: item)
    next.automaticallyWaitsToMinimizeStalling = true
    next.isMuted = true
    if player == nil || recovering {
      // Stop fetching a broken stream instead of competing with it for
      // bandwidth. A failed replacement can itself step down on the next check.
      install(next, mode: mode, directory: directory, channel: channel, end: end)
      return
    }
    if mode != quality { switching = mode }
    // Keep the current picture and sound during a switch. Polls still run,
    // so background, expiry, revocation and another selection can cancel it.
    // A video-only HLS item can wait indefinitely without a video sink.
    // Prepare its first frame offscreen and switch on the readiness events.
    let standby = AVPlayerLayer(player: next)
    let observation = Publishers.CombineLatest3(
      item.publisher(for: \.status), standby.publisher(for: \.isReadyForDisplay),
      next.publisher(for: \.timeControlStatus)
    )
      .compactMap { status, displayed, playback -> Bool? in
        if status == .failed { return false }
        return playback == .playing && displayed ? true : nil
      }
      .first()
      .timeout(.seconds(8), scheduler: DispatchQueue.main)
      .replaceEmpty(with: false)
      .receive(on: DispatchQueue.main)
      .sink { [weak self, weak next] ready in
        guard let self, let next, self.warmup?.player === next, self.channel == channel else { return }
        let canSwitch = ready && next.timeControlStatus == .playing && item.status == .readyToPlay
        // Publishing the player can synchronously attach the room's layer.
        // Detach the standby first so it cannot take video away on teardown.
        standby.player = nil
        self.warmup = nil
        if self.switching != nil { self.switching = nil }
        if canSwitch {
          self.install(next, mode: mode, directory: directory, channel: channel, end: end, warmed: true)
        } else {
          next.pause()
          next.replaceCurrentItem(with: nil)
          if fast { self.fastRetryAfter = .now.advanced(by: .seconds(60)) }
          if mode != self.quality {
            self.retryAfter = Date().addingTimeInterval(30)
            self.qualityNotice = "暂时无法切换，已保留当前画质"
          }
        }
      }
    warmup = (next, observation)
    next.play()
  }

  private func checkPlayback() {
    guard let player, let currentDirectory, let channel, deadline > Date() else { return }
    let time = player.currentTime().seconds
    let now = ContinuousClock.now
    let moving = player.timeControlStatus == .playing && time.isFinite &&
      lastTime.map { time > $0 + 0.05 } == true
    let advanced = displayReady && moving
    if advanced {
      lastProgress = now
      checkingHandoff = false
      if stableSince == nil { stableSince = now }
    } else {
      stableSince = nil
    }
    let repeatedStalls = preferred == .auto && !awaitingFirstFrame && lastTime != nil &&
      stalls.record(advanced: advanced)
    lastTime = time
    let failed = player.currentItem?.status == .failed
    // A slow short playlist does not imply the link cannot sustain 2K.
    // Restore the full reserve at the same resolution before stepping down.
    if playingFast, warmup == nil,
       failed || repeatedStalls || now - lastProgress >= .seconds(awaitingFirstFrame ? 5 : 2) {
      fastRetryAfter = now.advanced(by: .seconds(60))
      prepare(quality, directory: currentDirectory, channel: channel, end: deadline, recovering: true)
      return
    }
    // The standby already decoded this stream. If its clock keeps moving
    // but the room lost video during the handoff, bind a fresh item directly
    // to the room once before treating the stream as too slow.
    if checkingHandoff, !displayReady, !failed, moving, now - lastProgress >= .seconds(2) {
      prepare(quality, directory: currentDirectory, channel: channel, end: deadline, recovering: true)
      return
    }
    // With no lighter stream, allow a slow first buffer to finish. Once
    // video has appeared, a later stall still uses the normal deadline.
    let wanted = ladder.recovery(from: quality)
    let slowStart = awaitingFirstFrame && (quality == wanted || !ladder.available)
    let timeout: Duration = failed ? .seconds(3) : .seconds(slowStart ? 14 : 7)
    let canStepDown = wanted != quality && wanted != .high
    guard warmup == nil, now - lastProgress >= timeout || (canStepDown && repeatedStalls) else { return }
    retryAfter = preferred == .auto ? .distantPast : Date().addingTimeInterval(45)
    if preferred != .auto && quality != wanted { qualityNotice = "连接不稳，暂用" + wanted.title }
    prepare(wanted, directory: currentDirectory, channel: channel, end: deadline, recovering: true)
  }

  // HLS may begin several seconds into the window. Only count media contiguous
  // with the playhead. Allow for audio/video rounding on a two-second segment,
  // and leave AVPlayer in control if loading barely keeps pace with playback.
  static func canStartEarly(at time: CMTime, ranges: [NSValue], elapsed: Duration) -> Bool {
    ranges.contains { value in
      let range = value.timeRangeValue
      guard range.containsTime(time) else { return false }
      let ahead = CMTimeSubtract(range.end, time).seconds
      return ahead.isFinite && ahead >= 1.5 && .seconds(ahead) >= elapsed + .milliseconds(250)
    }
  }

  private func observeStartup(_ source: AVPlayer) {
    guard let item = source.currentItem else { return }
    let start = ContinuousClock.now
    // A decoded frame and playable samples can precede .readyToPlay by several
    // segment requests. Override only the initial wait, never a later stall.
    // A reused connection can deliver samples while AVPlayer is still
    // initializing. Let play() run normally during this brief interval.
    let grace = Just(false).append(Just(true).delay(for: .milliseconds(300), scheduler: DispatchQueue.main))
    initialBuffer = Publishers.CombineLatest4(grace, item.publisher(for: \.loadedTimeRanges),
      item.publisher(for: \.isPlaybackBufferEmpty), source.publisher(for: \.timeControlStatus))
      .receive(on: DispatchQueue.main)
      .sink { [weak self, weak source] elapsedGrace, _, _, status in
        guard let self, let source, source === self.player, self.initialBuffer != nil else { return }
        if status == .playing || item.status == .failed {
          self.initialBuffer = nil
          return
        }
        guard elapsedGrace, self.release == nil, self.deadline > Date(),
              source.timeControlStatus == .waitingToPlayAtSpecifiedRate,
              !item.isPlaybackBufferEmpty,
              Self.canStartEarly(at: item.currentTime(), ranges: item.loadedTimeRanges, elapsed: .now - start)
        else { return }
        self.initialBuffer = nil
        source.playImmediately(atRate: 1)
      }
  }

  private func install(_ next: AVPlayer, mode: LiveQuality, directory: URL, channel: String, end: Date,
                       warmed: Bool = false) {
    guard end > Date() else { next.pause(); return }
    expiry?.cancel()
    initialBuffer = nil
    let previous = player
    previous?.pause()
    self.channel = channel
    currentDirectory = directory
    if mode != quality { quality = mode }
    if mode == preferred || (mode == .high && !ladder.supports(preferred)) {
      if qualityNotice != nil { qualityNotice = nil }
    }
    if preferred == .auto && mode != .auto { qualityNotice = "连接不稳，暂用" + mode.title }
    deadline = end
    lastTime = nil
    stalls = LiveStallHistory()
    displayReady = false
    checkingHandoff = warmed
    stableSince = nil
    awaitingFirstFrame = true
    lastProgress = .now
    next.isMuted = muted
    player = next
    if playingFast { fastRetryAfter = nil }
    previous?.replaceCurrentItem(with: nil)
    next.play()
    if !warmed { observeStartup(next) }
    expiry = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow))) }
      catch { return }
      if self?.deadline == end { self?.clear("正在重新连接直播间…") }
    }
  }
}
