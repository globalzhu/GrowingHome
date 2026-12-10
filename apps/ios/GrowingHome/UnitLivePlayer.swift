import AVKit
import SwiftUI

struct UnitLivePlayer: View {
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
          .accessibilityLabel("饲养单元实时画面")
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
              let next = AVPlayer(url: url)
              player = next
              channel = room.channel
              expires = Date(timeIntervalSince1970: (room.expires ?? 0) / 1000)
              next.play()
            }
            status = player?.timeControlStatus == .playing ? "直播中" : "正在缓冲实时画面…"
          } else {
            stop()
            status = room.state == "offline" ? "摄像头暂无信号，正在重连…" : "尚未开播"
          }
        } catch {
          guard !Task.isCancelled else { return }
          stop()
          status = "连接中断，正在重试…"
        }
        try? await Task.sleep(for: .seconds(3))
      }
    }
    .onDisappear { stop() }
  }

  private func stop() {
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
    channel = nil
  }
}
