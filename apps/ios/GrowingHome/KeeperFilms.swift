import AVKit
import SwiftUI

struct KeeperFilms: View {
  let reels: [KeeperHome.Reel]
  let refresh: () async -> Void
  @State private var selection: String?

  private var current: KeeperHome.Reel? {
    reels.first { $0.id == selection } ?? reels.first
  }

  var body: some View {
    Section {
      if let reel = current {
        // A fresh ticket, another day or a changed account retires the previous
        // image requests and player, even when the reel itself has the same ID.
        DiaryCard(reel: reel, refresh: refresh).id(reel.path)
      } else {
        Label("等摄像头拍到连续的画面，小比兜就会自动记下这一天。", systemImage: "movieclapper")
          .font(.subheadline).foregroundStyle(PetPalette.secondary).padding(.vertical, 6)
      }
    } header: {
      HStack {
        Label("趣味日记", systemImage: "book.pages.fill").font(.headline).foregroundStyle(PetPalette.accent)
        Spacer()
        if reels.count > 1 {
          Menu {
            ForEach(reels) { reel in
              Button {
                selection = reel.id == reels.first?.id ? nil : reel.id
              } label: {
                Text(KeeperClock.date(reel.at))
                if let story = reel.story { Text(story.title) }
                if reel.id == current?.id { Image(systemName: "checkmark") }
              }
            }
          } label: {
            Label("往期日记", systemImage: "calendar").font(.subheadline.weight(.medium))
              .frame(minHeight: 44)
          }.accessibilityIdentifier("keeper.diary.history")
        }
      }.textCase(nil)
    }.listRowBackground(PetPalette.surface)
      .onChange(of: reels.map(\.id)) {
        if let selection, !reels.contains(where: { $0.id == selection }) { self.selection = nil }
      }
  }
}

private extension KeeperHome.Reel.Story {
  var poster: (name: String, icon: String, tint: Color) {
    switch theme {
    case "sprint": ("动作篇", "bolt.fill", PetPalette.sun)
    case "suspense": ("悬疑篇", "magnifyingglass", Color(red: 0.83, green: 0.77, blue: 1))
    default: ("悠闲篇", "cloud.sun.fill", Color(red: 0.69, green: 0.93, blue: 0.84))
    }
  }

  func badge(scene: Int? = nil) -> some View {
    Label(scene.map { "第 \($0 + 1) 幕" } ?? poster.name, systemImage: poster.icon)
      .font(.caption.bold()).dynamicTypeSize(...DynamicTypeSize.xLarge)
      .padding(.horizontal, 9).padding(.vertical, 5)
      .foregroundStyle(PetPalette.mediaShade).background(poster.tint, in: Capsule())
      .shadow(color: .black.opacity(0.2), radius: 3, y: 1).padding(9)
      .allowsHitTesting(false)
  }
}

private struct DiaryCard: View {
  typealias Story = KeeperHome.Reel.Story
  let reel: KeeperHome.Reel
  let refresh: () async -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var phase
  @State private var photos = false
  @State private var scene = 0
  @State private var player: AVPlayer?
  @State private var timeObserver: Any?
  @State private var failed = false

  private var story: Story? {
    guard let story = reel.story, story.frames.count == 3, story.width > 0, story.height > 0 else { return nil }
    return story
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let story {
        Text(story.title).font(.title3.bold()).fixedSize(horizontal: false, vertical: true)
        Text(story.intro).font(.subheadline).foregroundStyle(PetPalette.secondary)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 4) {
          modeButton("小剧场", icon: "film", album: false)
          modeButton("三格图文", icon: "photo.stack", album: true)
        }.padding(3).background(PetPalette.bar, in: Capsule())
      }
      if let story, photos {
        TabView(selection: $scene) {
          ForEach(story.frames.indices, id: \.self) { index in
            DiaryPhoto(path: story.frames[index].path, refresh: refresh)
              .overlay(alignment: .topTrailing) { story.badge(scene: index) }.tag(index)
          }
        }.tabViewStyle(.page(indexDisplayMode: .never))
          .aspectRatio(CGFloat(story.width) / CGFloat(story.height), contentMode: .fit)
          .clipShape(.rect(cornerRadius: 12))
      } else if failed {
        Button("播放失败，刷新日记") { Task { await refresh() } }
          .frame(minHeight: 44).buttonStyle(.borderless)
      } else if let player, let item = player.currentItem {
        VideoPlayer(player: player) {
          if let story, !reduceMotion {
            DiaryAccent(story: story, scene: scene)
          }
        }
          .aspectRatio(story.map { CGFloat($0.width) / CGFloat($0.height) } ?? 16/9, contentMode: .fit)
          .clipShape(.rect(cornerRadius: 12)).accessibilityLabel("影像日记播放")
          .onReceive(item.publisher(for: \.status)) { if $0 == .failed { stop(); failed = true } }
          .onReceive(NotificationCenter.default.publisher(for: .AVPlayerItemFailedToPlayToEndTime, object: item)) { _ in
            stop(); failed = true
          }
      } else {
        cover
      }
      if let story, photos || player != nil {
        caption(story)
      }
      if let story {
        HStack {
          Text(KeeperClock.date(reel.at) + " · 北京时间")
          Spacer(minLength: 2)
          Text(verbatim: "\(story.width) × \(story.height)")
        }.font(.caption).foregroundStyle(PetPalette.secondary)
      }
    }.padding(.vertical, 5)
      .onDisappear { stop() }
      .onChange(of: phase) { if phase != .active { player?.pause() } }
  }

  private func modeButton(_ title: String, icon: String, album: Bool) -> some View {
    let active = photos == album
    return Button {
      guard !active else { return }
      if album { stop() } else { play() }
      photos = album
    } label: {
      Label(title, systemImage: icon).font(.subheadline.weight(.semibold))
        .frame(maxWidth: .infinity, minHeight: 38)
        .foregroundStyle(active ? PetPalette.surface : PetPalette.secondary)
        .background(active ? PetPalette.accent : Color.clear, in: Capsule())
        .contentShape(Capsule())
    }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
      .accessibilityIdentifier(album ? "keeper.diary.photos" : "keeper.diary.movie")
  }

  @ViewBuilder private var cover: some View {
    let seconds = "\(Int(reel.seconds.rounded())) 秒"
    if let story {
      DiaryPhoto(path: story.frames[0].path, refresh: refresh, cover: true)
        .aspectRatio(CGFloat(story.width) / CGFloat(story.height), contentMode: .fit)
        .overlay {
          Button(action: play) {
            ZStack(alignment: .bottomTrailing) {
              Image(systemName: "play.fill").font(.title2).padding(16)
                .background(.black.opacity(0.55), in: Circle())
                .overlay { Circle().stroke(.white.opacity(0.8), lineWidth: 1.5) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
              Text(seconds).font(.caption.bold()).padding(.horizontal, 9).padding(.vertical, 5)
                .background(.black.opacity(0.65), in: Capsule()).padding(9)
            }.foregroundStyle(.white).contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityLabel("播放\(story.title)，\(seconds)")
            .accessibilityIdentifier("keeper.film." + reel.id)
        }.overlay(alignment: .topTrailing) { story.badge() }
        .clipShape(.rect(cornerRadius: 12))
    } else {
      Button(action: play) {
        HStack {
          Image(systemName: "play.circle.fill").font(.title2).foregroundStyle(PetPalette.accent)
          Text(KeeperClock.date(reel.at)).font(.subheadline)
          Spacer(minLength: 4)
          Text(seconds).font(.caption).foregroundStyle(PetPalette.secondary)
        }.frame(minHeight: 44)
      }.accessibilityIdentifier("keeper.film." + reel.id)
    }
  }

  private func caption(_ story: Story) -> some View {
    let frame = story.frames[scene]
    return VStack(spacing: 8) {
      HStack(spacing: 4) {
        ForEach(story.frames.indices, id: \.self) { i in
          Capsule().fill(i == scene ? PetPalette.accent : PetPalette.line).frame(height: 3)
        }
      }.accessibilityHidden(true)
      HStack(spacing: 8) {
        Image(systemName: story.poster.icon).foregroundStyle(PetPalette.accent)
          .symbolEffect(.bounce, value: reduceMotion ? 0 : scene).accessibilityHidden(true)
        Text(frame.caption).font(.headline).fixedSize(horizontal: false, vertical: true)
          .id(scene).transition(reduceMotion ? .identity : .scale(scale: 0.85, anchor: .leading).combined(with: .opacity))
          .accessibilityIdentifier("keeper.diary.caption")
      }.frame(maxWidth: .infinity, minHeight: 38)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(PetPalette.bar, in: .rect(cornerRadius: 12))
        .animation(reduceMotion ? nil : .bouncy(duration: 0.34), value: scene)
      if photos {
        HStack {
          step(-1, count: story.frames.count)
          Spacer()
          Text("摄于 \(KeeperClock.readingTime(frame.at))")
            .font(.subheadline.monospacedDigit()).foregroundStyle(PetPalette.secondary)
          Spacer()
          step(1, count: story.frames.count)
        }
      }
    }
  }

  private func step(_ delta: Int, count: Int) -> some View {
    Button {
      if (0..<count).contains(scene + delta) {
        withAnimation(reduceMotion ? nil : .snappy) { scene += delta }
      }
    } label: {
      Image(systemName: delta < 0 ? "chevron.left" : "chevron.right").frame(width: 44, height: 44)
    }.buttonStyle(.borderless).disabled(!(0..<count).contains(scene + delta))
      .accessibilityLabel(delta < 0 ? "上一幕" : "下一幕")
      .accessibilityIdentifier(delta < 0 ? "keeper.diary.previous" : "keeper.diary.next")
  }

  private func play() {
    stop()
    guard let url = URL(string: PetService.apiBase + "/app/v1/" + reel.path) else { failed = true; return }
    let player = AVPlayer(url: url)
    self.player = player
    failed = false
    scene = 0
    if let story {
      // Use media time so pausing, buffering and seeking also move the punchline.
      timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 10), queue: .main) { time in
        let index = story.scene(at: time.seconds)
        if scene != index { scene = index }
      }
    }
    player.play()
  }

  private func stop() {
    player?.pause()
    if let timeObserver { player?.removeTimeObserver(timeObserver) }
    timeObserver = nil
    player = nil
  }
}

// Keep the middle of the frame clear. Each cut briefly lights up a margin,
// leaving the underlying footage and the native player controls untouched.
private struct DiaryAccent: View {
  let story: KeeperHome.Reel.Story
  let scene: Int
  private var mark: String {
    switch story.theme {
    case "sprint": "bolt.fill"
    case "suspense": scene == 2 ? "exclamationmark.2" : "questionmark"
    default: "sparkles"
    }
  }
  var body: some View {
    KeyframeAnimator(initialValue: 0.0, trigger: scene) { progress in
      Image(systemName: mark).font(.title.bold()).foregroundStyle(story.poster.tint)
        .shadow(color: .black.opacity(0.65), radius: 2, y: 1)
        .rotationEffect(.degrees(26 * progress - 13))
        .offset(y: 20 - 40 * progress).opacity(sin(progress * .pi))
        .padding(.horizontal, 20).frame(maxWidth: .infinity, alignment: scene == 1 ? .leading : .trailing)
    } keyframes: { _ in
      MoveKeyframe(0)
      LinearKeyframe(1, duration: 0.85)
    }.accessibilityHidden(true).allowsHitTesting(false)
  }
}

private struct DiaryPhoto: View {
  let path: String
  let refresh: () async -> Void
  var cover = false
  @State private var image: UIImage?
  @State private var failed = false

  var body: some View {
    PetPalette.mediaShade.overlay {
      if let image {
        Image(uiImage: image).resizable().scaledToFit()
      } else if failed {
        if cover {
          LinearGradient(colors: [PetPalette.mediaBackdrop, PetPalette.mediaShade], startPoint: .topLeading, endPoint: .bottomTrailing)
        } else {
          Button("照片暂不可用，刷新日记") { Task { await refresh() } }
            .buttonStyle(.borderless).tint(.white)
        }
      } else {
        ProgressView().tint(.white).offset(y: cover ? 44 : 0)
      }
    }.task(id: path) {
      // Signed stills share the API's ephemeral, uncached session. Never put
      // these in the public poster shelf or the offline library.
      image = nil
      failed = false
      do {
        let data = try await PetService.shared.send(path)
        guard let loaded = UIImage(data: data) else { throw URLError(.cannotDecodeContentData) }
        try Task.checkCancellation()
        image = loaded
      } catch { if !Task.isCancelled { failed = true } }
    }
  }
}
