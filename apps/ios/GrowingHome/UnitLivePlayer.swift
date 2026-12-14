import AVKit
import SwiftUI

struct UnitLivePlayer: View {
  @ObservedObject var stream: LivePlayback
  let pet: String
  let token: String
  let note: String?
  let title: String
  var insets: EdgeInsets = .init()
  var enterRoom: (() -> Void)? = nil
  var close: (() -> Void)? = nil
  var demo: Demo?
  struct Demo {
    let kind: String
    let busy: Bool
    let feedback: String?
    let perform: () -> Void
  }
  private struct Connection: Equatable {
    let scene: ScenePhase
    let pet, token: String
  }
  @Environment(\.scenePhase) private var scene
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  @AppStorage("live.look") private var look: LiveLook = .clear
  @State private var framing: Bool?
  @State private var imageSize = CGSize.zero
  @State private var clean = false
  @State private var playing = false
  private enum Panel { case devices, effects, quality }
  @State private var panel: Panel?
  private var preview: Bool { enterRoom != nil }
  private var player: AVPlayer? { stream.matches(pet, token) ? stream.player : nil }
  private var animation: Animation? { reduceMotion ? nil : .easeOut(duration: 0.18) }
  private var resolution: String? {
    guard imageSize.width > 0, imageSize.height > 0 else { return nil }
    return "\(Int(imageSize.width)) × \(Int(imageSize.height))"
  }

  var body: some View {
    GeometryReader { geometry in
      let wide = geometry.size.width > geometry.size.height
      // Fit a wide tank on a portrait display. Rotating exposes the full landscape canvas.
      let fill = framing ?? (imageSize.height > imageSize.width && !wide)
      ZStack {
        LinearGradient(colors: [Color(red: 0.09, green: 0.14, blue: 0.15), .black,
                                Color(red: 0.12, green: 0.10, blue: 0.09)],
                       startPoint: .topLeading, endPoint: .bottomTrailing)
        if let player, let item = player.currentItem {
          LiveVideoSurface(player: player, fill: fill, look: look)
            .allowsHitTesting(false)
            .onReceive(player.publisher(for: \.timeControlStatus)) { state in
              if player === stream.player { playing = state == .playing }
            }
            .onReceive(item.publisher(for: \.presentationSize)) { size in
              if item === stream.player?.currentItem, size.width > 0 { imageSize = size }
            }
        }
        if !clean {
          LinearGradient(colors: [.black.opacity(0.62), .clear, .clear, .black.opacity(0.65)],
                         startPoint: .top, endPoint: .bottom).allowsHitTesting(false)
        }
        Button(action: tapVideo) {
          Color.clear.contentShape(Rectangle())
        }.buttonStyle(.plain)
          .accessibilityLabel(preview ? "打开直播" : clean ? "恢复直播控件" : "清屏")
          .accessibilityIdentifier("live.canvas")
        if player == nil || !playing {
          VStack(spacing: 12) {
            if player == nil && stream.message == "尚未开播" {
              Image(systemName: "moon.stars").font(.largeTitle)
            } else { ProgressView().tint(.white) }
            Text(player != nil ? "正在缓冲…" : stream.message).font(.subheadline.bold())
            if player == nil, stream.message == "尚未开播", let note { Text(note).font(.footnote) }
          }.padding(18).background(.black.opacity(0.48), in: .rect(cornerRadius: 18))
            .allowsHitTesting(false)
        }
        if !clean {
          VStack(spacing: 8) {
            if !preview { roomHeader }
            Spacer(minLength: 0)
            if preview { previewHeader }
            if let demo, panel == nil {
              VStack(spacing: 3) {
                Button(demo.kind == "feed" ? "演示喂食" : "演示灯光互动", action: demo.perform)
                  .disabled(demo.busy).frame(minHeight: 44).font(.subheadline.bold())
                Text(demo.feedback ?? "内测虚拟设备 · 每只每日一次，仅生成演示回执。").font(.caption)
              }.padding(.horizontal, 14).padding(.bottom, 10)
                .background(.black.opacity(0.65), in: .rect(cornerRadius: 18))
            }
            if player != nil {
              if panel == .effects { lookPicker }
              if panel == .quality { qualityPicker }
              if panel == .devices, let channel = stream.channel {
                UnitPowerPanel(token: token, pet: pet, channel: channel, playing: playing)
                  .id(channel).transition(.opacity.combined(with: .move(edge: .bottom)))
              }
              tools(fill: fill)
            }
          }
          .padding(.leading, insets.leading + 14).padding(.trailing, insets.trailing + 14)
          .padding(.top, insets.top + 8).padding(.bottom, insets.bottom + 10)
          .transition(.opacity)
        }
      }
      .frame(width: geometry.size.width, height: geometry.size.height).clipped()
      .onChange(of: wide) { framing = nil }
    }
    .foregroundStyle(.white).tint(.white)
    .task(id: Connection(scene: scene, pet: pet, token: token)) {
      guard !Task.isCancelled, scene == .active else { return }
      await stream.watch(pet: pet, token: token, muted: muted)
    }
    .onChange(of: stream.player == nil) {
      if stream.player == nil {
        playing = false; panel = nil; clean = false; imageSize = .zero
      }
    }
    .onChange(of: muted) { stream.setMuted(muted) }
  }

  private func tapVideo() {
    if let enterRoom { enterRoom(); return }
    withAnimation(animation) {
      if panel != nil { panel = nil }
      else { clean.toggle() }
    }
  }

  private func toggle(_ selection: Panel) {
    withAnimation(animation) { panel = panel == selection ? nil : selection }
  }

  @ViewBuilder private var badge: some View {
    if player != nil && playing {
      HStack(spacing: 4) {
        Image(systemName: "waveform").accessibilityHidden(true)
        Text("直播中")
      }.font(.caption2.bold()).padding(.horizontal, 7).padding(.vertical, 4)
        .background(Color(red: 0.9, green: 0.16, blue: 0.27), in: Capsule())
    }
    if let water = stream.water, stream.matches(pet, token) {
      TimelineView(.periodic(from: .now, by: 1)) { time in
        if time.date.timeIntervalSince1970 - water.at / 1000 < 30 {
          Label(String(format: "%.1f °C", water.celsius), systemImage: "thermometer.medium")
            .monospacedDigit().fixedSize().accessibilityLabel(String(format: "水温 %.1f °C", water.celsius))
        }
      }
    }
  }

  private var roomHeader: some View {
    HStack(spacing: 10) {
      Image(systemName: "pawprint.fill").font(.headline).foregroundStyle(PetPalette.mediaShade)
        .frame(width: 36, height: 36).background(PetPalette.sun.gradient, in: Circle())
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.headline).lineLimit(1)
        HStack(spacing: 8) {
          badge
          if let resolution { Text(resolution).monospacedDigit().opacity(0.85).accessibilityIdentifier("live.resolution") }
        }.font(.caption)
      }
      Spacer(minLength: 2)
      if let close {
        Button(action: close) {
          Image(systemName: "xmark").font(.headline).frame(width: 44, height: 44)
            .background(.black.opacity(0.35), in: Circle())
        }.accessibilityLabel("返回").accessibilityIdentifier("live.close")
      }
    }.shadow(radius: 3)
  }

  private var previewHeader: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) { badge }.font(.caption.bold())
      Text(title).font(.title2.bold()).lineLimit(2)
    }.frame(maxWidth: .infinity, alignment: .leading).shadow(radius: 3)
  }

  private func tools(fill: Bool) -> some View {
    HStack(spacing: 8) {
      Button { framing = !fill } label: {
        Image(systemName: fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
          .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
      }.accessibilityLabel(fill ? "看全缸" : "铺满屏幕")
      Button { muted.toggle() } label: {
        Image(systemName: muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
          .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
      }.accessibilityLabel("静音播放").accessibilityValue(muted ? "已静音" : "已开声")
        .accessibilityIdentifier("live.mute")
      if !preview {
        Button { toggle(.effects) } label: {
          Label(look.rawValue, systemImage: "camera.filters")
            .padding(.horizontal, 9).frame(height: 44)
            .background(.black.opacity(0.42), in: Capsule())
        }.accessibilityLabel("画面效果").accessibilityValue(look.rawValue)
          .accessibilityIdentifier("live.effects")
        Button { toggle(.quality) } label: {
          HStack(spacing: 4) {
            Text((stream.switching ?? stream.quality).title)
            if stream.switching != nil { ProgressView().controlSize(.mini) }
            else { Image(systemName: panel == .quality ? "chevron.down" : "chevron.up").font(.caption2) }
          }.padding(.horizontal, 10).frame(height: 44)
            .background(.black.opacity(0.42), in: Capsule())
        }.accessibilityLabel("直播清晰度").accessibilityValue(stream.quality.title)
          .accessibilityIdentifier("live.quality")
      }
      Spacer(minLength: 0)
      if let enterRoom {
        Button(action: enterRoom) {
          actionLabel("进入直播间", icon: "play.fill")
        }.accessibilityIdentifier("live.enter")
      } else {
        Button { toggle(.devices) } label: {
          actionLabel("设备", icon: "switch.2")
        }.accessibilityLabel(panel == .devices ? "收起设备面板" : "展开设备面板")
          .accessibilityIdentifier("live.power")
      }
    }.font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
     .buttonStyle(.plain)
  }

  private func actionLabel(_ title: String, icon: String) -> some View {
    Label(title, systemImage: icon).padding(.horizontal, 13).frame(height: 44)
      .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
  }

  private var qualityPicker: some View {
    VStack(spacing: 10) {
      HStack {
        Text("清晰度").font(.subheadline.bold())
        Spacer()
        Text(stream.qualityNotice ?? (stream.hasChoices ? "自动模式跟随网络调整" : "当前仅提供高清源"))
          .font(.caption).foregroundStyle(.white.opacity(0.8))
      }.padding(.horizontal, 6)
      HStack(spacing: 4) {
        ForEach(LiveQuality.allCases) { option in
          let chosen = (stream.switching ?? stream.quality) == option
          let available = stream.hasChoices || option == .high
          Button {
            stream.select(option)
            withAnimation(animation) { panel = nil }
          } label: {
            VStack(spacing: 3) {
              Text(option.title).font(.subheadline.bold())
              Text(option.detail).font(.caption2)
            }.frame(maxWidth: .infinity, minHeight: 52)
              .foregroundStyle(chosen ? PetPalette.mediaShade : .white)
              .background(chosen ? PetPalette.sun : Color.white.opacity(0.09), in: .rect(cornerRadius: 12))
          }.accessibilityLabel(option.title).accessibilityIdentifier("live.quality." + option.rawValue)
            .accessibilityAddTraits(chosen ? .isSelected : [])
            .disabled(!available).opacity(available ? 1 : 0.45)
        }
      }
    }.buttonStyle(.plain).padding(10).background(.black.opacity(0.74), in: .rect(cornerRadius: 20))
  }

  private var lookPicker: some View {
    HStack(spacing: 4) {
      ForEach(LiveLook.allCases) { option in
        Button { look = option } label: {
          Text(option.rawValue).font(.subheadline.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(look == option ? PetPalette.mediaShade : .white)
            .background(look == option ? PetPalette.sun : Color.clear, in: Capsule())
        }.accessibilityAddTraits(look == option ? .isSelected : [])
      }
    }.buttonStyle(.plain).padding(5).background(.black.opacity(0.68), in: Capsule())
  }
}
