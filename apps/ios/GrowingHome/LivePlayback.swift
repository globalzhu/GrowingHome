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
  var file: String { self == .high ? "index.m3u8" : rawValue + ".m3u8" }
  var detail: String {
    switch self {
    case .auto: "自适应"
    case .high: "使用采集端最高画质"
    case .balanced: "最高 720p"
    case .standard: "最高 480p"
    case .smooth: "最高 360p"
    }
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
  let balanced: Bool
  let source: String?

  init(_ paths: PetService.LiveRoom.Qualities? = nil, prefix: String = "") {
    available = paths?.auto == prefix + LiveQuality.auto.file &&
      paths?.standard == prefix + LiveQuality.standard.file &&
      paths?.smooth == prefix + LiveQuality.smooth.file
    balanced = available && paths?.balanced == prefix + LiveQuality.balanced.file
    if available, let w = paths?.sourceWidth, let h = paths?.sourceHeight {
      source = LiveQuality.sizeLabel(width: w, height: h)
    } else { source = nil }
  }

  func supports(_ mode: LiveQuality) -> Bool {
    mode == .high || (mode == .balanced ? balanced : available)
  }

  func recovery(from current: LiveQuality) -> LiveQuality {
    guard available else { return .high }
    switch current {
    case .high: return balanced ? .balanced : .standard
    case .auto, .balanced: return .standard
    case .standard: return .smooth
    case .smooth: return .auto
    }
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
  @Published private(set) var quality: LiveQuality = .high
  @Published private(set) var switching: LiveQuality?
  @Published private(set) var ladder = LiveLadder()
  @Published private(set) var qualityNotice: String?
  private let defaults: UserDefaults
  private var preferred = LiveQuality.auto
  private var currentDirectory: URL?
  private var warmup: (player: AVPlayer, observation: AnyCancellable)?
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
  private var lastProgress = ContinuousClock.now
  private var lastTime: Double?
  private var muted = true

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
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
    cancelSwitch()
    nextPoll = nil
    currentDirectory = nil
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
        let reading = room.water?.first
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
        let options = LiveLadder(room.qualities, prefix: prefix)
        if ladder != options { ladder = options }
        let renew = deadline.timeIntervalSinceNow < 20
        // A gap in the transcoder's rolling window is not a reason to
        // replace a working low-bandwidth player with the largest feed.
        let wanted: LiveQuality
        if player != nil, !renew, !options.available || Date() < retryAfter {
          wanted = quality
        } else if options.supports(preferred) {
          wanted = preferred
        } else {
          wanted = options.available ? .auto : .high
        }
        if player == nil || (warmup == nil && (renew || quality != wanted)) {
          let fresh = player == nil || renew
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

  private func prepare(_ mode: LiveQuality, directory: URL, channel: String, end: Date,
                       recovering: Bool = false) {
    cancelSwitch()
    let item = AVPlayerItem(url: directory.appendingPathComponent(mode.file))
    item.automaticallyPreservesTimeOffsetFromLive = true
    item.preferredForwardBufferDuration = recovering ? 6 : 4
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
          self.install(next, mode: mode, directory: directory, channel: channel, end: end)
        } else {
          next.pause()
          next.replaceCurrentItem(with: nil)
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
    if displayReady, player.timeControlStatus == .playing, time.isFinite,
       let lastTime, time > lastTime + 0.05 {
      lastProgress = now
    }
    lastTime = time
    let failed = player.currentItem?.status == .failed
    // With no lighter stream, allow a slow first buffer to finish. Once
    // video has appeared, a later stall still uses the normal deadline.
    let slowStart = awaitingFirstFrame && (quality == .smooth || !ladder.available)
    let timeout: Duration = failed ? .seconds(3) : .seconds(slowStart ? 14 : 7)
    guard now - lastProgress >= timeout, warmup == nil else { return }
    let wanted = ladder.recovery(from: quality)
    retryAfter = Date().addingTimeInterval(45)
    if quality != wanted { qualityNotice = "连接不稳，暂用" + wanted.title }
    prepare(wanted, directory: currentDirectory, channel: channel, end: deadline, recovering: true)
  }

  private func install(_ next: AVPlayer, mode: LiveQuality, directory: URL, channel: String, end: Date) {
    guard end > Date() else { next.pause(); return }
    expiry?.cancel()
    let previous = player
    previous?.pause()
    self.channel = channel
    currentDirectory = directory
    if mode != quality { quality = mode }
    if mode == preferred, qualityNotice != nil { qualityNotice = nil }
    deadline = end
    lastTime = nil
    displayReady = false
    awaitingFirstFrame = true
    lastProgress = .now
    next.isMuted = muted
    player = next
    previous?.replaceCurrentItem(with: nil)
    next.play()
    expiry = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow))) }
      catch { return }
      if self?.deadline == end { self?.clear("正在重新连接直播间…") }
    }
  }
}
