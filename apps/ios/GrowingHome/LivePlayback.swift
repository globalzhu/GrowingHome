import AVFoundation
import Combine
import Foundation

/// One connection for the current feed preview and its full-screen room.
/// Only a renewal can briefly own a second, muted player.
@MainActor
final class LivePlayback: ObservableObject {
  let expiredSession = PassthroughSubject<String, Never>()
  @Published private(set) var player: AVPlayer?
  @Published private(set) var water: PetService.LiveRoom.Water?
  @Published private(set) var message = "正在连接直播间…"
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
        guard room.state == "live", let path = room.path, path.hasPrefix("live-stream/"),
              let url = URL(string: PetService.apiBase + "/app/v1/" + path),
              let target = room.channel, let expires = room.expires,
              Date(timeIntervalSince1970: expires / 1000) > Date() else {
          clear(room.state == "offline" ? "摄像头暂无信号，正在重连…" : "尚未开播")
          try await Task.sleep(for: .seconds(3))
          continue
        }
        if channel != target { clear("正在连接直播间…") }
        let failed = player?.currentItem?.status == .failed
        let stalled = needsRecovery()
        if player == nil || failed || stalled || deadline.timeIntervalSinceNow < 20 {
          let item = AVPlayerItem(url: url)
          item.automaticallyPreservesTimeOffsetFromLive = true
          item.preferredForwardBufferDuration = stalled ? 6 : 4
          let next = AVPlayer(playerItem: item)
          next.automaticallyWaitsToMinimizeStalling = true
          next.isMuted = true
          if player != nil && !failed {
            next.play()
            for _ in 0..<60 {
              if next.timeControlStatus == .playing || item.status == .failed { break }
              try await Task.sleep(for: .milliseconds(100))
              guard owner == id else { return }
            }
          }
          guard !Task.isCancelled, owner == id else { return }
          if player == nil || failed || next.timeControlStatus == .playing {
            install(next, channel: target, end: Date(timeIntervalSince1970: expires / 1000))
          } else {
            next.pause()
          }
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

  private func install(_ next: AVPlayer, channel: String, end: Date) {
    guard end > Date() else { next.pause(); return }
    expiry?.cancel()
    player?.pause()
    self.channel = channel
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
