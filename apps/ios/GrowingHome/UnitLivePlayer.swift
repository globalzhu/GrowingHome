import AVKit
import SwiftUI

struct UnitLivePlayer: View {
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  let pet: String
  let token: String
  let note: String?
  let title: String
  var bottomInset: CGFloat = 24
  @State private var fill = true
  @State private var water: PetService.LiveRoom.Water?
  @Environment(\.scenePhase) private var scene
  @State private var player: AVPlayer?
  @State private var channel: String?
  @State private var expires = Date.distantPast
  @State private var status = "正在连接直播间…"

  var body: some View {
    ZStack(alignment: .bottomLeading) {
      Color.black
      if let player {
        CompanionVideo(player: player, fill: fill)
          .allowsHitTesting(false)
          .onReceive(player.publisher(for: \.timeControlStatus)) { playback in
            guard self.player === player else { return }
            status = playback == .playing ? "直播中" : "正在缓冲实时画面…"
          }
          .accessibilityLabel("饲养单元实时画面")
      }
      LinearGradient(colors: [.clear, .black.opacity(0.82)], startPoint: .top, endPoint: .bottom)
        .frame(height: bottomInset + 160).allowsHitTesting(false)
      VStack(alignment: .leading, spacing: 9) {
        HStack(spacing: 10) {
          Label(status, systemImage: "dot.radiowaves.left.and.right")
            .font(.caption.bold()).padding(.horizontal, 9).padding(.vertical, 5)
            .background(status == "直播中" ? Color.red.opacity(0.85) : .white.opacity(0.18), in: Capsule())
          if let water, Date().timeIntervalSince1970 - water.at/1000 < 30 {
            Text(String(format: "水温 %.1f °C", water.celsius)).font(.subheadline.monospacedDigit())
          }
        }
        Text(title).font(.title2.bold()).lineLimit(2)
        if status == "尚未开播", let note { Text(note).font(.footnote) }
        if player != nil {
          HStack(spacing: 20) {
            Button { fill.toggle() } label: {
              Label(fill ? "看全缸" : "铺满屏幕", systemImage: fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
            }.buttonStyle(.plain).frame(minHeight: 44)
            Toggle("静音播放", isOn: $muted).fixedSize()
          }.font(.subheadline)
        }
      }.padding(.horizontal, 16).padding(.bottom, bottomInset)
    }.clipped().foregroundStyle(.white).tint(.white)
    .task(id: scene) {
      guard scene == .active else { stop(); return }
      while !Task.isCancelled {
        do {
          let room = try await PetService.shared.liveRoom(pet: pet, token: token)
          try Task.checkCancellation()
          water = room.water?.first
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
