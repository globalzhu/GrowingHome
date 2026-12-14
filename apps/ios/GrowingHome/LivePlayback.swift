import AVFoundation
import Combine
import Foundation

enum LiveQuality: String, CaseIterable, Identifiable {
  case auto, high, standard, smooth
  var id: Self { self }
  var title: String {
    switch self {
    case .auto: "自动"
    case .high: "高清"
    case .standard: "标清"
    case .smooth: "流畅"
    }
  }
  var file: String { self == .high ? "index.m3u8" : rawValue + ".m3u8" }
  var detail: String {
    switch self {
    case .auto: "自适应"
    case .high: "原始画质"
    case .standard: "最高 480p"
    case .smooth: "最高 360p"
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
  @Published private(set) var hasChoices = false
  @Published private(set) var qualityNotice: String?
  private var preferred = LiveQuality(rawValue: UserDefaults.standard.string(forKey: "live.quality") ?? "") ?? .auto
  private var currentDirectory: URL?
  private var warmup: Task<Void, Never>?
  private var retryAfter = Date.distantPast
  private(set) var channel: String?
  private var pet: String?
  private var token: String?
  private var owner: UUID?
  private var deadline = Date.distantPast
  private var expiry: Task<Void, Never>?
  private var release: Task<Void, Never>?
  private var stalledSince: Date?
  private var lastTime: Double?
  private var muted = true

  func matches(_ pet: String, _ token: String) -> Bool {
    self.pet == pet && self.token == token
  }

  func setMuted(_ value: Bool) {
    muted = value
    if !value { TrialMediaAudio.configurePlayback() }
    player?.isMuted = value
  }

  func stop() {
    owner = nil
    release?.cancel()
    pet = nil
    token = nil
    water = nil
    clear("正在连接直播间…")
  }

  private func clear(_ reason: String) {
    expiry?.cancel()
    cancelSwitch()
    currentDirectory = nil
    qualityNotice = nil
    hasChoices = false
    retryAfter = .distantPast
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
    channel = nil
    stalledSince = nil
    lastTime = nil
    deadline = .distantPast
    message = reason
  }

  func watch(pet: String, token: String, muted: Bool) async {
    guard !Task.isCancelled else { return }
    if !matches(pet, token) { stop() }
    let id = UUID()
    owner = id
    self.pet = pet
    self.token = token
    release?.cancel()
    setMuted(muted)
    if deadline > Date() { player?.play() }
    defer {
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
    while !Task.isCancelled && owner == id {
      do {
        let room = try await PetService.shared.liveRoom(pet: pet, token: token)
        guard !Task.isCancelled, owner == id else { break }
        water = room.water?.first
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
        let available = room.qualities.map {
          $0.auto == prefix + LiveQuality.auto.file && $0.standard == prefix + LiveQuality.standard.file
            && $0.smooth == prefix + LiveQuality.smooth.file
        } ?? false
        if hasChoices != available { hasChoices = available }
        let failed = player?.currentItem?.status == .failed
        let stalled = needsRecovery()
        let renew = deadline.timeIntervalSinceNow < 20
        if (failed || stalled) && quality != .high {
          retryAfter = Date().addingTimeInterval(30)
          qualityNotice = "当前档位不稳定，暂用高清源"
        }
        // A slow switch must not kick a viewer off a working low-bandwidth
        // stream. Only recover to the original if the current feed is broken.
        let wanted: LiveQuality
        if !available || failed || stalled { wanted = .high }
        else if Date() < retryAfter { wanted = quality }
        else { wanted = preferred }
        if player == nil || failed || (warmup == nil && (stalled || renew || quality != wanted)) {
          let fresh = player == nil || failed || stalled || renew
          prepare(wanted, directory: fresh ? directory : currentDirectory ?? directory, channel: target,
                  end: fresh ? Date(timeIntervalSince1970: expires / 1000) : deadline,
                  stalled: stalled, replaceImmediately: failed)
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
          water = nil
          clear("连接中断，正在重试…")
        }
      }
      try? await Task.sleep(for: .seconds(3))
    }
  }

  func select(_ requested: LiveQuality) {
    guard let currentDirectory, let channel, player != nil, deadline > Date(),
          requested == .high || hasChoices else { return }
    preferred = requested
    UserDefaults.standard.set(requested.rawValue, forKey: "live.quality")
    retryAfter = .distantPast
    qualityNotice = nil
    cancelSwitch()
    if requested != quality {
      prepare(requested, directory: currentDirectory, channel: channel, end: deadline)
    }
  }

  private func cancelSwitch() {
    warmup?.cancel()
    warmup = nil
    switching = nil
  }

  private func prepare(_ mode: LiveQuality, directory: URL, channel: String, end: Date,
                       stalled: Bool = false, replaceImmediately: Bool = false) {
    cancelSwitch()
    let item = AVPlayerItem(url: directory.appendingPathComponent(mode.file))
    item.automaticallyPreservesTimeOffsetFromLive = true
    item.preferredForwardBufferDuration = stalled ? 6 : 4
    let next = AVPlayer(playerItem: item)
    next.automaticallyWaitsToMinimizeStalling = true
    next.isMuted = true
    if player == nil || replaceImmediately {
      install(next, mode: mode, directory: directory, channel: channel, end: end)
      return
    }
    if mode != quality { switching = mode }
    // Keep the current picture and sound during a switch. Polls still run,
    // so background, expiry, revocation and another selection can cancel it.
    next.play()
    warmup = Task { [weak self] in
      defer { if self?.player !== next { next.pause() } }
      for _ in 0..<80 {
        if item.status == .failed || (next.timeControlStatus == .playing && item.presentationSize.width > 0) { break }
        do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
      }
      guard !Task.isCancelled, let self, self.channel == channel else { return }
      self.warmup = nil
      self.switching = nil
      if next.timeControlStatus == .playing, item.presentationSize.width > 0 {
        self.install(next, mode: mode, directory: directory, channel: channel, end: end)
      } else if mode != self.quality {
        self.retryAfter = Date().addingTimeInterval(30)
        self.qualityNotice = "暂时无法切换，已保留当前画质"
      }
    }
  }

  private func needsRecovery() -> Bool {
    guard let player else { return false }
    let now = player.currentTime().seconds
    defer { lastTime = now }
    if now.isFinite, let lastTime, now > lastTime + 0.05 {
      stalledSince = nil
    } else if stalledSince == nil {
      stalledSince = Date()
    }
    return (stalledSince?.timeIntervalSinceNow ?? 0) < -9
  }

  private func install(_ next: AVPlayer, mode: LiveQuality, directory: URL, channel: String, end: Date) {
    guard end > Date() else { next.pause(); return }
    expiry?.cancel()
    player?.pause()
    self.channel = channel
    currentDirectory = directory
    quality = mode
    if mode == preferred { qualityNotice = nil }
    deadline = end
    lastTime = nil
    stalledSince = nil
    next.isMuted = muted
    player = next
    next.play()
    expiry = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(max(0, end.timeIntervalSinceNow))) }
      catch { return }
      if self?.deadline == end { self?.clear("正在重新连接直播间…") }
    }
  }
}
