import AVKit
import SwiftUI

struct UnitLivePlayer: View {
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  let pet: String
  let token: String
  let note: String?
  @Environment(\.scenePhase) private var scene
  @State private var player: AVPlayer?
  @State private var channel: String?
  @State private var expires = Date.distantPast
  @State private var status = "正在连接直播间…"

  var body: some View {
    VStack(spacing: 10) {
      if let player {
        VideoPlayer(player: player)
          .aspectRatio(16 / 9, contentMode: .fit)
          .onReceive(player.publisher(for: \.timeControlStatus)) { playback in
            guard self.player === player else { return }
            status = playback == .playing ? "直播中" : "正在缓冲实时画面…"
          }
          .accessibilityLabel("饲养单元实时画面")
        Toggle("静音播放", isOn: $muted).padding(.horizontal)
      }
      Label(status, systemImage: status == "直播中" ? "dot.radiowaves.left.and.right" : "video").font(.headline)
        .foregroundStyle(status == "直播中" ? PetPalette.positive : PetPalette.text)
      if status == "尚未开播", let note { Text(note).font(.footnote).foregroundStyle(PetPalette.secondary) }
    }
    .frame(maxWidth: .infinity).petPanel()
    .task(id: scene) {
      guard scene == .active else { stop(); return }
      while !Task.isCancelled {
        do {
          let room = try await PetService.shared.liveRoom(pet: pet, token: token)
          try Task.checkCancellation()
          if room.state == "live", let path = room.path, path.hasPrefix("live-stream/"),
            let url = URL(string: PetService.apiBase + "/app/v1/" + path) {
            if channel != room.channel || expires.timeIntervalSinceNow < 20 ||
              player?.currentItem?.status == .failed || player == nil {
              stop()
              let leaseEnd = Date(timeIntervalSince1970: (room.expires ?? 0) / 1000)
              guard leaseEnd > Date() else { throw URLError(.userAuthenticationRequired) }
              let item = AVPlayerItem(url: url)
              item.automaticallyPreservesTimeOffsetFromLive = true
              let next = AVPlayer(playerItem: item)
              if !muted { TrialMediaAudio.configurePlayback() }
              next.isMuted = muted
              player = next
              channel = room.channel
              expires = leaseEnd
              next.play()
            }
            status = player?.timeControlStatus == .playing ? "直播中" : "正在缓冲实时画面…"
          } else {
            stop()
            status = room.state == "offline" ? "摄像头暂无信号，正在重连…" : "尚未开播"
          }
        } catch {
          guard !Task.isCancelled else { return }
          let transient: Set<URLError.Code> = [.timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost, .dnsLookupFailed, .cannotFindHost]
          if let error = error as? URLError, transient.contains(error.code), expires > Date(),
            let item = player?.currentItem, item.status != .failed {
            if player?.timeControlStatus != .playing { status = "正在重连直播…" }
          } else {
            stop()
            status = "连接中断，正在重试…"
          }
        }
        try? await Task.sleep(for: .seconds(3))
      }
    }
    .task(id: expires) {
      let leaseEnd = expires
      guard player != nil else { return }
      do { try await Task.sleep(for: .seconds(max(0, leaseEnd.timeIntervalSinceNow))) } catch { return }
      if expires == leaseEnd { stop(); status = "正在重新连接直播间…" }
    }
    .onChange(of: muted) {
      if !muted { TrialMediaAudio.configurePlayback() }
      player?.isMuted = muted
    }
    .onDisappear { stop() }
  }

  private func stop() {
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
    channel = nil
    expires = .distantPast
  }
}
