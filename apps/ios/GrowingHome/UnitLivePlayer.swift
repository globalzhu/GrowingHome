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
  @StateObject private var room = LiveSocial()
  @State private var draft = ""
  @State private var reply: LiveMessage?
  @FocusState private var composing: Bool
  @State private var keyboardTop: CGFloat?
  private enum Panel { case devices, effects, quality, audience, gifts, emoji }
  @State private var panel: Panel?
  private var preview: Bool { enterRoom != nil }
  private var player: AVPlayer? { stream.matches(pet, token) ? stream.player : nil }
  private var attendance: LiveVisit? {
    guard !preview, player != nil, scene == .active, let channel = stream.channel else { return nil }
    return LiveVisit(token: token, pet: pet, channel: channel)
  }
  private var animation: Animation? { reduceMotion ? nil : .easeOut(duration: 0.18) }
  private var resolution: String? {
    guard imageSize.width > 0, imageSize.height > 0 else { return nil }
    return "\(Int(imageSize.width)) × \(Int(imageSize.height))"
  }

  var body: some View {
    GeometryReader { geometry in
      let wide = geometry.size.width > geometry.size.height
      // PetPager hosts an edge-to-edge controller without keyboard safe areas.
      // Keep the video full size and lift only the composer above the keyboard.
      let overlap = composing ? geometry.size.height - (keyboardTop ?? geometry.size.height) : 0
      let bottom = max(insets.bottom, overlap)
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
            let available = geometry.size.height - insets.top - bottom
            if !preview && available > 205 { roomHeader }
            Spacer(minLength: 0)
            if preview { previewHeader }
            if player == nil, let demo { demoControl(demo) }
            if player != nil {
              if preview {
                HStack(spacing: 8) {
                  frameButton(fill)
                  muteButton
                  Spacer()
                  if let enterRoom {
                    Button(action: enterRoom) { actionLabel("进入直播间", icon: "play.fill") }
                      .accessibilityIdentifier("live.enter")
                  }
                }.buttonStyle(.plain)
              } else {
                roomControls(wide: wide, fill: fill, height: available)
              }
            }
          }
          .padding(.leading, insets.leading + 14).padding(.trailing, insets.trailing + 14)
          .padding(.top, insets.top + 8).padding(.bottom, bottom + 10)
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
    .task(id: attendance) {
      guard let attendance else { return }
      await room.join(attendance) {
        stream.stop()
        stream.expiredSession.send(attendance.token)
      }
    }
    .onChange(of: stream.channel) {
      draft = ""; reply = nil; composing = false; panel = nil
    }
    .onChange(of: composing) {
      if composing { panel = nil }
      else { keyboardTop = nil }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { change in
      if !preview, let frame = change.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
        keyboardTop = frame.minY
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      keyboardTop = nil
    }
    .task(id: room.notice) {
      guard room.notice != nil else { return }
      do { try await Task.sleep(for: .seconds(4)) } catch { return }
      room.notice = nil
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
      if composing || panel != nil { composing = false; panel = nil }
      else if reply != nil { reply = nil }
      else { clean.toggle() }
    }
  }

  private func toggle(_ selection: Panel) {
    composing = false
    room.notice = nil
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
    VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        HStack(spacing: 7) {
          Image(systemName: "pawprint.fill").font(.headline).foregroundStyle(PetPalette.mediaShade)
            .frame(width: 36, height: 36).background(PetPalette.sun.gradient, in: Circle())
          VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.subheadline.bold()).lineLimit(1)
            if let state = room.snapshot {
              Text("\(state.hearts) 本场点赞").font(.caption2.weight(.medium)).monospacedDigit()
                .foregroundStyle(.white.opacity(0.88)).lineLimit(1).accessibilityIdentifier("live.hearts")
            }
          }
        }.padding(.leading, 4).padding(.trailing, 11).frame(height: 44).background(.black.opacity(0.39), in: Capsule())
        Spacer(minLength: 0)
        if player != nil {
          LiveAudienceButton(snapshot: room.connected ? room.snapshot : nil) { toggle(.audience) }
        }
        if let close {
          Button(action: close) {
            Image(systemName: "xmark").font(.headline).frame(width: 44, height: 44)
              .background(.black.opacity(0.35), in: Circle())
          }.accessibilityLabel("返回").accessibilityIdentifier("live.close")
        }
      }
      HStack(spacing: 8) {
        badge
        if let resolution {
          Text(resolution).monospacedDigit().opacity(0.85).accessibilityIdentifier("live.resolution")
        }
      }.font(.caption).shadow(radius: 3)
    }
  }

  private var previewHeader: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) { badge }.font(.caption.bold())
      Text(title).font(.title2.bold()).lineLimit(2)
    }.frame(maxWidth: .infinity, alignment: .leading).shadow(radius: 3)
  }

  private func frameButton(_ fill: Bool) -> some View {
    Button { framing = !fill } label: {
      Image(systemName: fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
        .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
    }.accessibilityLabel(fill ? "看全缸" : "铺满屏幕")
  }

  private var muteButton: some View {
    Button { muted.toggle() } label: {
      Image(systemName: muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
        .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
    }.accessibilityLabel("静音播放").accessibilityValue(muted ? "已静音" : "已开声")
      .accessibilityIdentifier("live.mute")
  }

  private func tools(_ fill: Bool) -> some View {
    VStack(spacing: 5) {
      frameButton(fill)
      muteButton
      Button { toggle(.effects) } label: {
        Image(systemName: "camera.filters").font(.title3).frame(width: 44, height: 44)
          .background(.black.opacity(0.42), in: Circle())
      }.accessibilityLabel("画面效果").accessibilityValue(look.rawValue).accessibilityIdentifier("live.effects")
      Button { toggle(.quality) } label: {
        ZStack {
          if stream.switching != nil { ProgressView().controlSize(.small) }
          else { Text(stream.quality.title).font(.subheadline.bold()) }
        }.frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
      }.accessibilityLabel("直播清晰度").accessibilityValue(stream.quality.title)
        .accessibilityIdentifier("live.quality")
    }.buttonStyle(.plain)
  }

  private func demoControl(_ demo: Demo) -> some View {
    VStack(spacing: 3) {
      Button(demo.kind == "feed" ? "演示喂食" : "演示灯光互动", action: demo.perform)
        .disabled(demo.busy).frame(minHeight: 44).font(.subheadline.bold())
      Text(demo.feedback ?? "内测虚拟设备 · 每只每日一次，仅生成演示回执。").font(.caption)
    }.padding(.horizontal, 14).padding(.bottom, 10)
      .background(.black.opacity(0.65), in: .rect(cornerRadius: 18))
  }

  private func roomControls(wide: Bool, fill: Bool, height: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if height > 210 {
        HStack(alignment: .bottom, spacing: 8) {
          roomPanel(wide: wide, height: height)
            .frame(maxWidth: wide ? 560 : .infinity, alignment: .bottomLeading)
          if wide { Spacer(minLength: 0) }
          if !composing && panel != .emoji { tools(fill) }
        }.frame(maxHeight: max(70, height - 160), alignment: .bottom)
      }
      if let notice = room.notice ?? (room.reconnecting ? "互动暂时断开，正在重连…" : nil) {
        Text(notice).font(.caption).padding(8).background(.black.opacity(0.65), in: Capsule())
          .accessibilityIdentifier("live.notice")
      }
      HStack(spacing: 8) {
        LiveComposer(room: room, draft: $draft, reply: $reply, focus: $composing, compact: wide && height < 210,
                     emojiPanel: panel == .emoji, toggleEmoji: {
          if panel == .emoji { panel = nil; composing = true }
          else { toggle(.emoji) }
        }, sent: { panel = nil })
        if !composing && panel != .emoji && reply == nil && draft.isEmpty {
          Button { room.send(.heart) } label: {
            Image(systemName: "heart.fill").font(.title2).foregroundStyle(.pink.gradient)
              .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
          }.accessibilityLabel("直播点赞").accessibilityIdentifier("live.heart").disabled(!room.canSend)
          Button { toggle(.gifts) } label: {
            Image(systemName: "gift.fill").font(.title3).frame(width: 44, height: 44)
              .background(LinearGradient(colors: [.orange, .pink], startPoint: .topLeading,
                                         endPoint: .bottomTrailing), in: Circle())
          }.accessibilityLabel("免费礼物").accessibilityIdentifier("live.gifts").disabled(!room.connected)
          Button { toggle(.devices) } label: {
            Image(systemName: "switch.2").font(.title3).foregroundStyle(PetPalette.sun)
              .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
          }.accessibilityLabel(panel == .devices ? "收起设备面板" : "展开设备面板")
            .accessibilityIdentifier("live.power")
        }
      }.buttonStyle(.plain)
    }
    .overlay(alignment: .bottomTrailing) {
      if let reaction = room.reaction, panel == nil && !composing {
        LiveReaction(symbol: reaction.symbol).id(reaction.id).padding(.trailing, 64).padding(.bottom, 52)
          .allowsHitTesting(false)
      }
    }
  }

  @ViewBuilder private func roomPanel(wide: Bool, height: CGFloat) -> some View {
    switch panel {
    case .effects: lookPicker
    case .quality: qualityPicker
    case .devices:
      VStack(spacing: 4) {
        if let demo { demoControl(demo) }
        if let channel = stream.channel {
          UnitPowerPanel(token: token, pet: pet, channel: channel, playing: playing).id(channel)
        }
      }
    case .audience:
      if let snapshot = room.snapshot { LiveAudienceList(snapshot: snapshot) { panel = nil } }
    case .gifts: LiveGiftPicker(room: room, wide: wide) { panel = nil }
    case .emoji:
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: wide ? 12 : 6), spacing: 2) {
        ForEach(["🐾", "❤️", "🥰", "😍", "👏", "✨", "🥳", "😂", "😘", "👍", "🐠", "🌈"], id: \.self) { emoji in
          Button { draft += emoji } label: { Text(emoji).font(.title2).frame(maxWidth: .infinity, minHeight: 44) }
        }
      }.livePanel()
    case nil:
      if let snapshot = room.snapshot {
        LiveChat(snapshot: snapshot, height: max(64, min(190, height * 0.24))) { message in
          reply = message
          room.notice = nil
          composing = true
        }
      }
    }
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
