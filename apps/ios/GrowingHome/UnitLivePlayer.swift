import AVKit
import SwiftUI

struct UnitLivePlayer: View {
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  let pet: String
  let token: String
  let note: String?
  let title: String
  var bottomInset: CGFloat = 24
  var enterRoom: (() -> Void)? = nil
  @State private var fill = true
  @State private var devicesOpen = false
  @State private var water: PetService.LiveRoom.Water?
  @Environment(\.scenePhase) private var scene
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var player: AVPlayer?
  @State private var channel: String?
  @State private var expires = Date.distantPast
  @State private var status = "正在连接直播间…"
  private struct Connection: Equatable {
    let scene: ScenePhase
    let pet, token: String
  }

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
      if let enterRoom {
        Color.clear.contentShape(Rectangle()).onTapGesture(perform: enterRoom).accessibilityHidden(true)
      }
      LinearGradient(colors: [.clear, .black.opacity(0.82)], startPoint: .top, endPoint: .bottom)
        .frame(height: bottomInset + (devicesOpen ? 360 : 205)).allowsHitTesting(false)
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
        if player != nil, let channel {
          tools
          if enterRoom == nil && devicesOpen {
            UnitPowerPanel(token: token, pet: pet, channel: channel, playing: status == "直播中")
              .id(channel)
              .transition(.opacity.combined(with: .move(edge: .bottom)))
          }
        }
      }.padding(.horizontal, 16).padding(.bottom, bottomInset)
    }.clipped().foregroundStyle(.white).tint(.white)
    .task(id: Connection(scene: scene, pet: pet, token: token)) {
      stop()
      water = nil
      devicesOpen = false
      status = "正在连接直播间…"
      guard scene == .active else { return }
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

  private var tools: some View {
    HStack(spacing: 12) {
      Button { fill.toggle() } label: {
        Label(fill ? "看全缸" : "铺满屏幕", systemImage: fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
          .frame(minHeight: 44).contentShape(Rectangle())
      }
      Toggle(isOn: $muted) {
        Label("静音播放", systemImage: muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
          .labelStyle(.iconOnly)
      }.fixedSize().tint(PetPalette.sun)
      Spacer(minLength: 0)
      if let enterRoom {
        Button(action: enterRoom) {
          HStack(spacing: 5) {
            Text("进入直播间")
            Image(systemName: "chevron.right").font(.caption.bold())
          }.padding(.horizontal, 13).frame(minHeight: 44)
            .background(PetPalette.sun, in: Capsule()).foregroundStyle(PetPalette.mediaShade)
        }.accessibilityIdentifier("live.enter")
      } else {
        Button {
          withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { devicesOpen.toggle() }
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "switch.2")
            Text("设备")
            Image(systemName: devicesOpen ? "chevron.down" : "chevron.up").font(.caption.bold())
          }.padding(.horizontal, 12).frame(minHeight: 44)
            .background(devicesOpen ? .white.opacity(0.2) : PetPalette.sun, in: Capsule())
            .foregroundStyle(devicesOpen ? .white : PetPalette.mediaShade)
        }.accessibilityLabel(devicesOpen ? "收起设备面板" : "展开设备面板")
          .accessibilityIdentifier("live.power")
      }
    }.font(.subheadline.weight(.semibold)).buttonStyle(.plain).lineLimit(1).minimumScaleFactor(0.8)
  }

  private func stop() {
    player?.pause()
    player?.replaceCurrentItem(with: nil)
    player = nil
    channel = nil
    expires = .distantPast
  }
}
