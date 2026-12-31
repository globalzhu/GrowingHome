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
  var previewBack: (() -> Void)? = nil
  var close: (() -> Void)? = nil
  var demo: Demo?
  var portrait: String? = nil
  var followChanged: ((String, Bool) -> Void)? = nil
  var showPlaza: (() -> Void)? = nil
  var watched: ((String) -> Void)? = nil
  var dragRoom: ((CGFloat, Bool) -> Void)? = nil
  var hubSwipe: ((PageSwipe) -> Void)? = nil
  private var hubPreview: Bool { hubSwipe != nil }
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
  @State private var lookPreview = LiveLookPreview()
  @AppStorage(PetPreference.rank) private var showRank = true
  @AppStorage(PetPreference.activity) private var showActivity = true
  @AppStorage(PetPreference.giftBanners) private var showGifts = true
  @AppStorage(PetPreference.hearts) private var showHearts = true
  @Environment(\.dynamicTypeSize) private var typeSize
  @AppStorage(LiveFraming.key) private var preferred: LiveFraming = .balanced
  @State private var motion = LiveMotion()
  @State private var rankExpanded = false
  @State private var framing: Bool?
  @State private var display: LiveDisplay?
  @State private var clean = false
  @State private var startedChannel: String?
  @State private var bufferingNotice: LiveVisit?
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
  private var activeDisplay: LiveDisplay? {
    guard scene == .active, let player, display?.player == ObjectIdentifier(player) else { return nil }
    return display
  }
  private var imageSize: CGSize { activeDisplay?.size ?? .zero }
  private var playing: Bool { activeDisplay?.playing == true }

  private func updateDisplay(_ next: LiveDisplay) {
    guard scene == .active, let player, next.player == ObjectIdentifier(player) else { return }
    stream.reportDisplay(player, ready: next.ready)
    if display != next { display = next }
    // Keep an existing visit across quality changes. Only join on a visible frame.
    if next.playing, startedChannel != stream.channel { startedChannel = stream.channel }
  }

  private var startedVisit: LiveVisit? {
    guard player != nil, scene == .active, let channel = stream.channel,
          startedChannel == channel else { return nil }
    return LiveVisit(token: token, pet: pet, channel: channel)
  }
  private var attendance: LiveVisit? { preview ? nil : startedVisit }
  private var animation: Animation? { reduceMotion ? nil : .easeOut(duration: 0.18) }
  private var resolution: String? {
    guard playing, imageSize.width > 0, imageSize.height > 0 else { return nil }
    return "\(Int(imageSize.width)) × \(Int(imageSize.height))"
  }
  private var shortResolution: String? {
    LiveQuality.sizeLabel(width: Int(imageSize.width), height: Int(imageSize.height))
  }

  var body: some View {
    // Delay only the overlay after the first visible frame. A quality change
    // can replace the player while the same room is still waiting for video.
    let buffering = playing ? nil : startedVisit
    GeometryReader { geometry in
      let wide = geometry.size.width > geometry.size.height
      // The full-screen player ignores keyboard safe areas.
      // Keep the video full size and lift only the composer above the keyboard.
      let overlap = composing ? geometry.size.height - (keyboardTop ?? geometry.size.height) : 0
      let bottom = max(insets.bottom, overlap)
      let horizontal = imageSize.width > imageSize.height && imageSize.height > 0
      let adjustable = !preview && !wide && horizontal
      let portraitFill = hubFill ?? (imageSize.height > imageSize.width)
      let normalFill = framing ?? (portraitFill && !wide)
      let mode: LiveFraming = adjustable ? preferred : ((hubPreview ? portraitFill : normalFill) ? .fill : .fit)
      let fill = mode == .fill
      let width = max(1, geometry.size.width - insets.leading - insets.trailing - 28)
      ZStack {
        if hubPreview { Color.black }
        else {
          LinearGradient(colors: [Color(red: 0.09, green: 0.14, blue: 0.15), .black,
                                  Color(red: 0.12, green: 0.10, blue: 0.09)],
                         startPoint: .topLeading, endPoint: .bottomTrailing)
        }
        // Keep a single renderer and touch surface mounted, including through rotation.
        // The controls take their measured size first. The player gets every remaining point.
        let devices = panel == .devices && !preview && !clean && player != nil
        let layout = devices && wide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        layout {
          VStack(spacing: 0) {
            if devices {
              deviceHeader(wide: wide, adjustable: adjustable, width: width)
                .padding(.horizontal, 14).padding(.top, insets.top + 4).padding(.bottom, 6)
            }
            picture(mode: mode, adjustable: adjustable, buffering: buffering)
          }
          .padding(.leading, devices && wide ? insets.leading : 0)
          .padding(.bottom, devices && wide ? insets.bottom : 0)
          if devices {
            deviceControls(fill: fill || motion.custom, adjustable: adjustable,
                           width: wide ? min(344, max(292, width * 0.43)) : width)
              .padding(.leading, wide ? 8 : insets.leading + 14)
              .padding(.trailing, insets.trailing + 14)
              .padding(.top, wide ? insets.top + 6 : 8).padding(.bottom, bottom + 10)
          }
        }
        if !hubPreview && !clean && !devices {
          VStack(spacing: 8) {
            let available = geometry.size.height - insets.top - bottom
            if !preview && available > 205 {
              roomHeader(width: width, wide: wide, adjustable: adjustable)
            }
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
                roomControls(wide: wide, fill: fill || motion.custom, adjustable: adjustable, height: available)
              }
            }
          }
          .padding(.leading, insets.leading + 14).padding(.trailing, insets.trailing + 14)
          .padding(.top, insets.top + 8).padding(.bottom, bottom + 10)
          .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
        }
      }
      .frame(width: geometry.size.width, height: geometry.size.height).clipped()
      .onChange(of: wide) { framing = nil; motion.reset(); rankExpanded = false }
    }
    .foregroundStyle(.white).tint(.white)
    .task(id: Connection(scene: scene, pet: pet, token: token)) {
      guard !hubPreview, !Task.isCancelled, scene == .active else { return }
      await stream.watch(pet: pet, token: token, muted: muted)
    }
    .task(id: buffering) {
      guard !Task.isCancelled else { return }
      bufferingNotice = nil
      guard let buffering else { return }
      do { try await Task.sleep(for: .milliseconds(900)) } catch { return }
      if !Task.isCancelled { bufferingNotice = buffering }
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
      motion.reset(); rankExpanded = false
    }
    .onChange(of: composing) {
      if composing { panel = nil; more = false; rankExpanded = false }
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
        display = nil; startedChannel = nil; panel = nil; clean = false
      }
    }
    .onChange(of: muted) { stream.setMuted(muted) }
  }

  private func picture(mode: LiveFraming, adjustable: Bool, buffering: LiveVisit?) -> some View {
    ZStack {
      if let player, player.currentItem != nil {
        LivePicture(player: player, mode: mode, motion: motion, look: look, preview: lookPreview,
                    onDisplay: updateDisplay)
      }
      if !hubPreview && !clean && panel != .devices {
        LinearGradient(colors: [.black.opacity(0.62), .clear, .clear, .black.opacity(0.65)],
                       startPoint: .top, endPoint: .bottom).allowsHitTesting(false)
      }
      LiveCanvas(title: hubPreview ? "进入" + title + "的直播间" : preview ? "打开直播" : clean ? "恢复直播控件" : "清屏",
                 mode: mode, source: preview ? .zero : imageSize,
                 motion: motion, hubPreview: hubPreview, dragRoom: dragRoom,
                 clean: clean, navigate: swipeVideo, tap: tapVideo, reset: {
        motion.reset()
        if adjustable { preferred = .fit; framing = nil }
        else { framing = false }
      })
      if !playing && (buffering == nil || bufferingNotice == buffering) {
        VStack(spacing: 12) {
          if player == nil && stream.message == "尚未开播" {
            Image(systemName: "moon.stars").font(.largeTitle)
          } else { ProgressView().tint(.white) }
          Text(player != nil ? "正在缓冲…" : stream.message).font(.subheadline.bold())
          if player == nil, stream.message == "尚未开播", let note { Text(note).font(.footnote) }
        }.padding(18).background(.black.opacity(0.48), in: .rect(cornerRadius: 18))
          .allowsHitTesting(false)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .clipped()
  }

  private func swipeVideo(_ direction: PageSwipe) {
    if let hubSwipe { hubSwipe(direction); return }
    guard direction == .left || direction == .right else { return }
    if direction == .right, let previewBack { previewBack(); return }
    if let enterRoom { enterRoom(); return }
    let openDirectory = direction == .left && !clean
    withAnimation(animation) {
      composing = false
      panel = nil
      more = false
      rankExpanded = false
      clean = direction == .right
    }
    if openDirectory { showPlaza?() }
  }

  private func tapVideo() {
    if let enterRoom { enterRoom(); return }
    withAnimation(animation) {
      if composing || panel != nil || more { composing = false; panel = nil; more = false }
      else if reply != nil { reply = nil }
      else { clean.toggle() }
    }
  }

  private func toggle(_ selection: Panel) {
    composing = false
    room.notice = nil
    withAnimation(animation) {
      rankExpanded = false
      if selection == .audience || selection == .gifts || selection == .emoji { more = false }
      panel = panel == selection ? nil : selection
    }
  }

  private var water: PetService.LiveRoom.Water? {
    stream.matches(pet, token) ? stream.water : nil
  }

  private var leaders: [LiveLeader] {
    showRank ? room.snapshot?.leaders ?? [] : []
  }

  private var rankToggle: some View {
    LiveRankButton(expanded: rankExpanded) {
      withAnimation(animation) {
        if !rankExpanded { panel = nil; more = false }
        rankExpanded.toggle()
      }
    }
  }

  @ViewBuilder private var plazaButton: some View {
    if let showPlaza {
      Button {
        composing = false
        panel = nil
        rankExpanded = false
        showPlaza()
      } label: {
        HStack(spacing: 3) {
          Text("直播广场").font(.footnote.bold())
          Image(systemName: "chevron.right").font(.caption2.bold())
        }.fixedSize().padding(.horizontal, 9).frame(height: 32).background(.black.opacity(0.48), in: Capsule())
          .frame(height: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).dynamicTypeSize(...DynamicTypeSize.xLarge).accessibilityIdentifier("live.plaza")
    }
  }

  @ViewBuilder private var closeButton: some View {
    if let close {
      Button(action: close) {
        Image(systemName: "xmark").font(.system(size: 17, weight: .bold))
          .frame(width: 38, height: 38).background(.black.opacity(0.48), in: Circle())
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }.accessibilityLabel("返回").accessibilityIdentifier("live.close")
    }
  }

  @ViewBuilder private func telemetry(narrow: Bool) -> some View {
    if playing || water != nil {
      LiveTelemetry(playing: playing, water: water, resolution: resolution, narrow: narrow,
                    shortResolution: shortResolution)
    }
  }

  private func deviceHeader(wide: Bool, adjustable: Bool, width: CGFloat) -> some View {
    VStack(spacing: 0) {
      if !wide {
        HStack(spacing: 6) {
          Text(room.snapshot?.title ?? title).font(.headline).lineLimit(1)
          Spacer(minLength: 0)
          if adjustable {
            LiveFramingPicker(mode: preferred, motion: motion) { selectFraming($0) }.fixedSize()
          }
          closeButton
        }
      }
      HStack(spacing: 6) {
        telemetry(narrow: wide || width < 355)
        Spacer(minLength: 0)
        if wide { closeButton }
        else if width >= 315 { plazaButton }
      }
    }.dynamicTypeSize(...DynamicTypeSize.xLarge).fixedSize(horizontal: false, vertical: true)
  }

  private func deviceControls(fill: Bool, adjustable: Bool, width: CGFloat) -> some View {
    VStack(spacing: 8) {
      if let demo { demoControl(demo) }
      if let channel = stream.channel {
        UnitPowerPanel(token: token, pet: pet, channel: channel, playing: playing)
          .id(channel)
      }
      tools(fill, adjustable: adjustable, wide: false)
    }
    .frame(width: width)
    .fixedSize(horizontal: false, vertical: true)
  }

  private func roomHeader(width: CGFloat, wide: Bool, adjustable: Bool) -> some View {
    let ranking = !leaders.isEmpty && !composing
    let singleRow = wide && width >= 550
    let plazaBelow = width < 315
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        LiveHost(title: room.snapshot?.title ?? title, portrait: portrait, room: room)
        Spacer(minLength: 0)
        if player != nil {
          LiveAudienceButton(snapshot: room.connected ? room.snapshot : nil,
                             compact: width < 375 || typeSize >= .xxLarge) { toggle(.audience) }
        }
        closeButton
      }
      HStack(spacing: 6) {
        telemetry(narrow: width < 355)
        Spacer(minLength: 0)
        if singleRow && ranking { rankToggle }
        if !plazaBelow { plazaButton }
      }.frame(minHeight: 40)
      if !singleRow && (ranking || adjustable || plazaBelow) {
        HStack(spacing: 4) {
          if ranking { rankToggle }
          if plazaBelow && (!adjustable || !ranking) { plazaButton }
          Spacer(minLength: 0)
          if adjustable && !composing {
            LiveFramingPicker(mode: preferred, motion: motion) { selectFraming($0) }
          }
        }
        if plazaBelow && adjustable && ranking { plazaButton }
      }
      if ranking && rankExpanded, let state = room.snapshot {
        LiveRankPanel(leaders: leaders, gifts: state.gifts ?? 0, hearts: state.hearts)
          .transition(.opacity)
      }
    }.fixedSize(horizontal: false, vertical: true)
  }

  private var previewHeader: some View {
    VStack(alignment: .leading, spacing: 8) {
      if playing || water != nil {
        LiveTelemetry(playing: playing, water: water, resolution: nil)
      }
      Text(title).font(.title2.bold()).lineLimit(2)
    }.frame(maxWidth: .infinity, alignment: .leading).shadow(radius: 3)
  }

  private func selectFraming(_ choice: LiveFraming) {
    motion.reset()
    preferred = choice
    framing = nil
    rankExpanded = false
    if panel != .devices { panel = nil }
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

  private func toolLabel(_ symbol: String, _ title: String, selected: Bool = false) -> some View {
    VStack(spacing: 3) {
      Image(systemName: symbol).font(.system(size: 17, weight: .semibold)).frame(height: 21)
      Text(title).font(.system(size: 11, weight: .medium)).lineLimit(1)
    }.foregroundStyle(selected ? PetPalette.sun : Color.white)
      .frame(minWidth: 44, maxWidth: .infinity, minHeight: 48)
      .background(selected ? PetPalette.sun.opacity(0.13) : .clear, in: .rect(cornerRadius: 12))
      .contentShape(Rectangle())
  }

  private var moreButton: some View {
    Button {
      withAnimation(animation) {
        if more { panel = nil }
        rankExpanded = false
        more.toggle()
      }
    } label: {
      if more { toolLabel("chevron.down", "收起") }
      else {
        Image(systemName: "ellipsis").font(.headline)
          .frame(width: 44, height: 44).background(.black.opacity(0.5), in: Circle())
      }
    }.accessibilityLabel(more ? "收起更多操作" : "更多操作")
      .accessibilityIdentifier("live.more")
  }

  private func tools(_ fill: Bool, adjustable: Bool, wide: Bool) -> some View {
    let columns = Array(repeating: GridItem(.flexible(minimum: 44), spacing: 1), count: wide ? 3 : 6)
    return LazyVGrid(columns: columns, spacing: 3) {
      Button {
        if adjustable { selectFraming(fill ? .fit : .fill) }
        else { framing = !fill; motion.reset() }
      } label: {
        toolLabel(fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right", fill ? "全缸" : "铺满")
      }.accessibilityLabel(fill ? "看全缸" : "铺满屏幕")
      Button { muted.toggle() } label: {
        toolLabel(muted ? "speaker.slash.fill" : "speaker.wave.2.fill", muted ? "开声音" : "静音")
      }.accessibilityLabel("静音播放").accessibilityValue(muted ? "已静音" : "已开声")
        .accessibilityIdentifier("live.mute")
      Button { toggle(.effects) } label: {
        toolLabel("camera.filters", "画面", selected: panel == .effects)
      }.accessibilityLabel("画面效果").accessibilityValue(look.rawValue).accessibilityIdentifier("live.effects")
      Button { toggle(.quality) } label: {
        toolLabel("play.rectangle", qualityTitle, selected: panel == .quality)
      }.accessibilityLabel("直播清晰度").accessibilityValue(qualityTitle)
        .accessibilityIdentifier("live.quality")
      Button { toggle(.devices) } label: {
        toolLabel("switch.2", "设备", selected: panel == .devices)
      }.accessibilityLabel(panel == .devices ? "收起设备面板" : "展开设备面板")
        .accessibilityIdentifier("live.power")
      moreButton
    }.buttonStyle(.plain).padding(5).frame(maxWidth: wide ? 174 : 470)
      .background(.black.opacity(0.66), in: .rect(cornerRadius: 17))
      .overlay(RoundedRectangle(cornerRadius: 17).strokeBorder(.white.opacity(0.14)).allowsHitTesting(false))
  }

  private func demoControl(_ demo: Demo) -> some View {
    VStack(spacing: 3) {
      Button(demo.kind == "feed" ? "演示喂食" : "演示灯光互动", action: demo.perform)
        .disabled(demo.busy).frame(minHeight: 44).font(.subheadline.bold())
      Text(demo.feedback ?? "内测虚拟设备 · 每只每日一次，仅生成演示回执。").font(.caption)
    }.padding(.horizontal, 14).padding(.bottom, 10)
      .background(.black.opacity(0.65), in: .rect(cornerRadius: 18))
  }

  private func roomControls(wide: Bool, fill: Bool, adjustable: Bool, height: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if height > 210 {
        GeometryReader { space in
          let size = space.size
          let maxHeight = max(0, size.height - (more && !wide ? 66 : 0))
          VStack(spacing: 8) {
            if maxHeight >= 54 {
              HStack(alignment: .bottom, spacing: 8) {
                roomPanel(wide: wide, height: maxHeight)
                  .frame(maxWidth: wide ? 560 : .infinity, maxHeight: maxHeight, alignment: .bottomLeading)
                if wide { Spacer(minLength: 0) }
                if more && wide {
                  tools(fill, adjustable: adjustable, wide: true)
                } else if !more && !composing && panel == nil {
                  moreButton.buttonStyle(.plain)
                }
              }
            }
            if more && !wide {
              tools(fill, adjustable: adjustable, wide: false)
            }
          }.frame(width: size.width, height: size.height, alignment: .bottom)
        }
      }
      if let notice = room.notice ?? (room.reconnecting ? "互动暂时断开，正在重连…" : nil) {
        Text(notice).font(.caption).padding(8).background(.black.opacity(0.65), in: Capsule())
          .accessibilityIdentifier("live.notice")
      }
      composer(wide: wide, height: height)
    }
    .overlay(alignment: .bottomTrailing) {
      if showHearts, let hearts = room.hearts, panel == nil && !composing {
        LiveHeartBurst(hearts: hearts).id(hearts.id).padding(.trailing, 111).padding(.bottom, 46)
      }
    }
  }

  private func composer(wide: Bool, height: CGFloat) -> some View {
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
    }.buttonStyle(.plain).dynamicTypeSize(...DynamicTypeSize.xxLarge)
  }

  @ViewBuilder private func roomPanel(wide: Bool, height: CGFloat) -> some View {
    switch panel {
    case .effects: LiveLookPicker(look: $look, preview: lookPreview, height: height)
    case .quality: qualityPicker
    case .devices: EmptyView() // Placed alongside the picture by the room layout.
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
          let reserved: CGFloat = (showGifts && !composing && room.gift != nil ? 56 : 0)
            + (!composing && room.activity != nil ? 44 : 0)
          LiveChat(snapshot: snapshot, height: max(44, min(168, height - reserved))) { message in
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

  private var qualityTitle: String {
    if stream.switching != nil { return "切换中" }
    if let limit = stream.quality.limit, let shortResolution, min(imageSize.width, imageSize.height) < CGFloat(limit) {
      return shortResolution
    }
    return stream.quality.title
  }

  private var qualityHint: String? {
    if let next = stream.switching { return "正在切换到" + next.title }
    if let notice = stream.qualityNotice { return notice }
    if let source = stream.ladder.source, stream.ladder.choices.count == 2 {
      return "直播源当前最高为 \(source)"
    }
    return nil
  }

  private var qualityPicker: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        Text("清晰度").font(.subheadline.bold()).fixedSize()
        Spacer(minLength: 0)
        Text(resolution.map { "当前 \($0)" } ?? "正在读取分辨率")
          .font(.caption).foregroundStyle(.white.opacity(0.84)).multilineTextAlignment(.trailing)
          .accessibilityIdentifier("live.quality.info")
      }.padding(.horizontal, 3)
      HStack(spacing: 5) {
        ForEach(stream.ladder.choices) { option in
          let chosen = stream.quality == option
          Button {
            stream.select(option)
            withAnimation(animation) { panel = nil }
          } label: {
            VStack(spacing: 4) {
              Text(option.title).font(.subheadline.bold())
              Text(shortDetail(option)).font(.caption2.weight(.medium)).monospacedDigit().opacity(0.86)
            }
            .lineLimit(1).minimumScaleFactor(0.84).frame(maxWidth: .infinity).frame(height: 60)
            .foregroundStyle(chosen ? PetPalette.mediaShade : .white)
            .background(chosen ? PetPalette.sun : Color.white.opacity(0.12), in: .rect(cornerRadius: 13))
          }.accessibilityLabel(option.title).accessibilityIdentifier("live.quality." + option.rawValue)
            .accessibilityValue(shortDetail(option)).accessibilityHint(option.detail)
            .accessibilityAddTraits(chosen ? .isSelected : [])
        }
      }
      if let qualityHint {
        Text(qualityHint).font(.caption).foregroundStyle(.white.opacity(0.84))
          .padding(.horizontal, 3).accessibilityIdentifier("live.quality.hint")
      }
    }.dynamicTypeSize(...DynamicTypeSize.xxLarge).livePanel()
  }

  private func shortDetail(_ quality: LiveQuality) -> String {
    if quality == .auto { return "原画优先" }
    if let limit = quality.limit {
      if stream.quality == quality, let shortResolution { return shortResolution }
      return "≤\(limit)p"
    }
    return stream.ladder.source ?? (stream.quality.limit == nil ? shortResolution : nil) ?? "直播源"
  }

}
