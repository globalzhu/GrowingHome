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
  var portrait: String? = nil
  var followChanged: ((String, Bool) -> Void)? = nil
  var showPlaza: (() -> Void)? = nil
  var watched: ((String) -> Void)? = nil
  var hubPreview = false
  var hubFill: Bool? = nil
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
  @AppStorage(PetPreference.rank) private var showRank = true
  @AppStorage(PetPreference.activity) private var showActivity = true
  @AppStorage(PetPreference.giftBanners) private var showGifts = true
  @AppStorage(PetPreference.hearts) private var showHearts = true
  @State private var framing: Bool?
  @State private var imageSize = CGSize.zero
  @State private var clean = false
  @State private var playing = false
  @State private var startedChannel: String?
  @StateObject private var room = LiveSocial()
  @State private var draft = ""
  @State private var reply: LiveMessage?
  @FocusState private var composing: Bool
  @State private var keyboardTop: CGFloat?
  private enum Panel { case devices, effects, quality, audience, gifts, emoji }
  @State private var panel: Panel?
  @State private var more = false
  private var preview: Bool { hubPreview || enterRoom != nil }
  private var player: AVPlayer? { stream.matches(pet, token) ? stream.player : nil }
  private var attendance: LiveVisit? {
    guard !preview, player != nil, scene == .active, let channel = stream.channel,
          startedChannel == channel else { return nil }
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
      // Keep the hub's crop when entering a room. Rotation still reveals the entire tank.
      let portraitFill = hubFill ?? (imageSize.height > imageSize.width)
      let fill = hubPreview ? portraitFill : framing ?? (portraitFill && !wide)
      ZStack {
        if hubPreview { Color.black }
        else {
          LinearGradient(colors: [Color(red: 0.09, green: 0.14, blue: 0.15), .black,
                                  Color(red: 0.12, green: 0.10, blue: 0.09)],
                         startPoint: .topLeading, endPoint: .bottomTrailing)
        }
        if let player, let item = player.currentItem {
          LiveVideoSurface(player: player, fill: fill, look: look)
            .allowsHitTesting(false)
            .onReceive(player.publisher(for: \.timeControlStatus)) { state in
              guard player === stream.player else { return }
              playing = state == .playing
              // Count the first playback, keeping the same visit across quality changes.
              if playing { startedChannel = stream.channel }
            }
            .onReceive(item.publisher(for: \.presentationSize)) { size in
              if item === stream.player?.currentItem, size.width > 0 { imageSize = size }
            }
        }
        if !hubPreview && !clean {
          LinearGradient(colors: [.black.opacity(0.62), .clear, .clear, .black.opacity(0.65)],
                         startPoint: .top, endPoint: .bottom).allowsHitTesting(false)
        }
        if !hubPreview {
          Button(action: tapVideo) {
            Color.clear.contentShape(Rectangle())
          }.buttonStyle(.plain)
            .accessibilityLabel(preview ? "打开直播" : clean ? "恢复直播控件" : "清屏")
            .accessibilityIdentifier("live.canvas")
        }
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
        if !hubPreview && !clean {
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
      guard !hubPreview, !Task.isCancelled, scene == .active else { return }
      await stream.watch(pet: pet, token: token, muted: muted)
    }
    .task(id: attendance) {
      guard let attendance else { return }
      watched?(pet)
      await room.join(attendance) {
        stream.stop()
        stream.expiredSession.send(attendance.token)
      }
    }
    .onChange(of: room.snapshot?.following) { before, after in
      if before != nil, let after, attendance != nil { followChanged?(pet, after) }
    }
    .onChange(of: stream.channel) {
      draft = ""; reply = nil; composing = false; panel = nil; more = false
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
        playing = false; startedChannel = nil; panel = nil; clean = false; imageSize = .zero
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
        LiveHost(title: room.snapshot?.title ?? title, portrait: portrait, room: room)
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
      let leaders = showRank ? room.snapshot?.leaders ?? [] : []
      HStack(spacing: 8) {
        if !leaders.isEmpty { Color.clear.frame(width: 72, height: 32).allowsHitTesting(false) }
        VStack(alignment: .leading, spacing: 1) {
          HStack(spacing: 6) { badge }
          if let resolution {
            Text(resolution).monospacedDigit().opacity(0.85).accessibilityIdentifier("live.resolution")
          }
        }
        Spacer(minLength: 0)
        if let showPlaza {
          Button {
            composing = false
            panel = nil
            showPlaza()
          } label: {
            HStack(spacing: 4) {
              Text("直播广场").font(.subheadline.bold())
              Image(systemName: "chevron.right").font(.caption.bold())
            }.padding(.horizontal, 8).frame(height: 32).background(.black.opacity(0.28), in: Capsule())
          }.buttonStyle(.plain).accessibilityIdentifier("live.plaza")
        }
      }.font(.caption).shadow(radius: 3)
        .overlay(alignment: .topLeading) {
          if !leaders.isEmpty, !composing, let state = room.snapshot {
            LiveContributionCard(leaders: leaders, gifts: state.gifts ?? 0, hearts: state.hearts).fixedSize()
          }
        }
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

  private var effectsButton: some View {
    Button { toggle(.effects) } label: {
      Image(systemName: "camera.filters").font(.title3).frame(width: 44, height: 44)
        .background(.black.opacity(0.42), in: Circle())
    }.accessibilityLabel("画面效果").accessibilityValue(look.rawValue).accessibilityIdentifier("live.effects")
  }

  private var qualityButton: some View {
    Button { toggle(.quality) } label: {
      ZStack {
        if stream.switching != nil { ProgressView().controlSize(.small) }
        else { Text(stream.quality.title).font(.subheadline.bold()) }
      }.frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
    }.accessibilityLabel("直播清晰度").accessibilityValue(stream.quality.title)
      .accessibilityIdentifier("live.quality")
  }

  private var powerButton: some View {
    Button { toggle(.devices) } label: {
      Image(systemName: "switch.2").font(.title3).foregroundStyle(PetPalette.sun)
        .frame(width: 44, height: 44).background(.black.opacity(0.42), in: Circle())
    }.accessibilityLabel(panel == .devices ? "收起设备面板" : "展开设备面板")
      .accessibilityIdentifier("live.power")
  }

  private var moreButton: some View {
    Button {
      withAnimation(animation) {
        if more { panel = nil }
        more.toggle()
      }
    } label: {
      Image(systemName: more ? "chevron.down" : "ellipsis").font(.headline)
        .frame(width: 44, height: 44).background(.black.opacity(0.38), in: Circle())
    }.accessibilityLabel(more ? "收起更多操作" : "更多操作")
      .accessibilityIdentifier("live.more")
  }

  private func tools(_ fill: Bool, compact: Bool) -> some View {
    VStack(spacing: 4) {
      if more && compact {
        HStack(spacing: 4) { frameButton(fill); muteButton }
        HStack(spacing: 4) { effectsButton; qualityButton }
        HStack(spacing: 4) { powerButton; moreButton }
      } else {
        if more {
          frameButton(fill)
          muteButton
          effectsButton
          qualityButton
          powerButton
        }
        moreButton
      }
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
          if !composing && panel != .emoji { tools(fill, compact: wide || height < 465) }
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
            Image(systemName: "heart.fill").font(.title2)
              .foregroundStyle(LinearGradient(colors: [.pink, .purple], startPoint: .top, endPoint: .bottom))
              .overlay(Ellipse().trim(from: 0.05, to: 0.58).stroke(.pink, lineWidth: 2)
                .frame(width: 29, height: 10).rotationEffect(.degrees(-13)))
              .frame(width: 44, height: 44).background(.black.opacity(0.36), in: Circle())
          }.accessibilityLabel("直播点赞").accessibilityIdentifier("live.heart").disabled(!room.canSend)
          Button { toggle(.gifts) } label: {
            Image(systemName: "gift.fill").font(.title2)
              .foregroundStyle(LinearGradient(colors: [PetPalette.sun, .pink], startPoint: .top, endPoint: .bottom))
              .frame(width: 44, height: 44).background(.black.opacity(0.36), in: Circle())
          }.accessibilityLabel("免费礼物").accessibilityIdentifier("live.gifts").disabled(!room.connected)
          // Only the public pet name is shareable. HLS URLs include a private room ticket.
          ShareLink(item: "我在懒阳窝看「" + (room.snapshot?.title ?? title) + "」的直播，打开懒阳窝，在直播广场一起看吧。") {
            Image(systemName: "arrowshape.turn.up.right.fill").font(.title3)
              .frame(width: 44, height: 44).background(.black.opacity(0.36), in: Circle())
          }.accessibilityLabel("分享直播间").accessibilityIdentifier("live.share")
        }
      }.buttonStyle(.plain)
    }
    .overlay(alignment: .bottomTrailing) {
      if showHearts, let hearts = room.hearts, panel == nil && !composing {
        LiveHeartBurst(hearts: hearts).id(hearts.id).padding(.trailing, 111).padding(.bottom, 46)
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
        VStack(alignment: .leading, spacing: 6) {
          if showGifts, !composing, let gift = room.gift {
            LiveGiftBanner(line: gift, room: room).transition(noticeTransition)
          }
          LiveChat(snapshot: snapshot, height: max(64, min(168, height * 0.22))) { message in
            reply = message
            room.notice = nil
            composing = true
          }
          if !composing, let event = room.activity, event.kind == "heart" ? showHearts : showActivity,
             height > 335 || room.gift == nil || !showGifts {
            LiveActivity(event: event).id(event.id).transition(noticeTransition).allowsHitTesting(false)
          }
        }.animation(animation, value: room.gift?.id)
          .animation(animation, value: room.activity?.id)
      }
    }
  }

  private var noticeTransition: AnyTransition {
    reduceMotion ? .opacity : .move(edge: .leading).combined(with: .opacity)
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
