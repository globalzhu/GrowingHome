import SwiftUI
import UIKit

// UIKit owns movement samples. SwiftUI receives discrete commands and the profile drawer alone observes its offset.
struct FeedTouchSurface: UIViewRepresentable {
  enum Slide {
    case drag(CGFloat)
    case finish(commit: Bool)
  }

  let video: Bool
  let album: (page: Int, count: Int)?
  let tap, love, menu: () -> Void
  let focus: (Bool) -> Void
  let boost: (Bool, Bool) -> Void
  let slide: (_ right: Bool, _ phase: Slide) -> Void

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.backgroundColor = .clear
    context.coordinator.install(on: view)
    view.isMultipleTouchEnabled = true
    return view
  }
  func updateUIView(_ view: UIView, context: Context) { context.coordinator.actions = self }
  static func dismantleUIView(_ view: UIView, coordinator: Coordinator) { coordinator.cancel() }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    var actions: FeedTouchSurface
    private let pan = UIPanGestureRecognizer(), hold = UILongPressGestureRecognizer()
    private var origin = CGPoint.zero, speeding = false, locking = false
    private var right = false
    init(_ actions: FeedTouchSurface) { self.actions = actions }
    func install(on view: UIView) {
      let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
      pan.maximumNumberOfTouches = 1
      pan.addTarget(self, action: #selector(panned))
      pan.delegate = self
      view.addGestureRecognizer(pan)
      view.addGestureRecognizer(tap)
      guard actions.album == nil else { return }
      let love = UITapGestureRecognizer(target: self, action: #selector(loved))
      love.numberOfTapsRequired = 2
      tap.require(toFail: love)
      let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched))
      hold.minimumPressDuration = 0.38
      hold.allowableMovement = 9
      hold.addTarget(self, action: #selector(held))
      for gesture in [love, hold, pinch] as [UIGestureRecognizer] {
        view.addGestureRecognizer(gesture)
        gesture.delegate = self
      }
    }
    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
      if gesture === pan {
        let v = pan.velocity(in: pan.view)
        guard abs(v.x) > abs(v.y) * 1.5 else { return false }
        // Keep the initial direction even if a drag reverses back through zero.
        right = v.x > 0
        if let album = actions.album {
          // Let the native page view handle every in-bounds photo change.
          return right ? album.page == 0 : album.page == album.count - 1
        }
      }
      return true
    }
    func gestureRecognizer(
      _ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer
    ) -> Bool {
      guard let list = other.view as? UIScrollView, other === list.panGestureRecognizer else {
        return false
      }
      return gesture === pan || gesture === hold
    }
    @objc private func tapped() { actions.tap() }
    @objc private func loved() { actions.love() }
    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
      guard g.state == .ended else { return }
      if g.scale > 1.15 { actions.focus(true) }
      if g.scale < 0.85 { actions.focus(false) }
    }
    @objc private func held() {
      guard let view = hold.view else { return }
      let point = hold.location(in: view)
      switch hold.state {
      case .began:
        origin = point
        speeding =
          actions.video && min(point.x, view.bounds.width - point.x) < view.bounds.width * 0.22
        locking = false
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if speeding { actions.boost(true, false) } else { actions.menu() }
      case .changed where speeding:
        let crossed = point.y - origin.y > 55
        if locking != crossed {
          locking = crossed
          actions.boost(true, crossed)
        }
      case .ended where speeding:
        speeding = false
        actions.boost(false, locking)
      case .cancelled, .failed: cancel()
      default: break
      }
    }
    @objc private func panned() {
      guard let view = pan.view else { return }
      let sign: CGFloat = right ? 1 : -1
      let progress = max(0, min(1, pan.translation(in: view).x * sign / max(1, view.bounds.width)))
      switch pan.state {
      case .began, .changed: actions.slide(right, .drag(progress))
      case .ended:
        let velocity = pan.velocity(in: view).x * sign
        actions.slide(right, .finish(commit: velocity > 640 || (progress > 0.28 && velocity > -640)))
      case .cancelled, .failed: actions.slide(right, .finish(commit: false))
      default: break
      }
    }
    func cancel() {
      if speeding {
        speeding = false
        actions.boost(false, false)
      }
    }
  }
}

@MainActor final class FeedAuthorSlide: ObservableObject {
  @Published var item: PetChannel?
  @Published var fraction: CGFloat = 0
  private(set) var side: CGFloat = 1
  fileprivate var epoch = 0
  func drag(_ pet: PetChannel, _ value: CGFloat) {
    if item?.id != pet.id || fraction == 0 {
      epoch += 1
      item = pet
    }
    if value != 0 { side = value < 0 ? 1 : -1 }
    fraction = abs(value)
  }
  func settle(open: Bool) {
    epoch += 1
    let generation = epoch
    withAnimation(.easeOut(duration: 0.2)) { fraction = open ? 1 : 0 }
    if !open {
      Task {
        try? await Task.sleep(for: .milliseconds(220))
        if self.epoch == generation { self.item = nil }
      }
    }
  }
}
struct FeedAuthorDrawer: View {
  @ObservedObject var slide: FeedAuthorSlide
  let timeline: PetTimeline?
  let catalogueRevision: Int
  let token: String?
  let cards: PetFeedCards
  let preview: PetFeedCards?
  let open: Bool
  let busy: Bool
  let back: () -> Void
  let follow, adopt, keeper: (PetChannel) -> Void
  let select: (PetChannel, [PetChannel]) -> Void

  var body: some View {
    GeometryReader { geo in
      if let entry = slide.item, let token, let timeline {
        let id = entry.petId ?? entry.id
        let primary = cards.exactCard(id) ?? preview?.exactCard(id)
        let latest = cards.exactCard(entry.id) ?? preview?.exactCard(entry.id) ?? entry
        PetWorkProfile(entry: latest, primary: primary, timeline: timeline, catalogueRevision: catalogueRevision, token: token,
                       open: open, busy: busy, back: back, follow: follow, adopt: adopt,
                       keeper: keeper, select: select)
          .id(id)
          .frame(width: geo.size.width, height: geo.size.height)
          .offset(x: slide.side * geo.size.width * (1 - slide.fraction))
          .accessibilityHidden(!open)
      }
    }.allowsHitTesting(open)
  }
}

struct FeedPlaybackMenu: View {
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  let video, hasCompact: Bool
  @Binding var quality: String
  let rate: Float
  let setRate: (Float) -> Void
  let focus, close: () -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 19) {
      HStack {
        Text("播放选项").font(.headline)
        Spacer()
        Button("关闭", action: close)
      }
      Toggle("静音播放", isOn: $muted).accessibilityIdentifier("feed.mute")
      if video && hasCompact {
        Picker("播放画质", selection: $quality) {
          Text("自动").tag("auto")
          Text("高清").tag("master")
          Text("省流").tag("compact")
        }.pickerStyle(.segmented).accessibilityIdentifier("feed.quality")
      }
      if video {
        Label("播放速度", systemImage: "speedometer")
        HStack(spacing: 0) {
          ForEach([Float(0.75), 1, 1.25, 1.5, 2, 3], id: \.self) { speed in
            Button {
              setRate(speed)
            } label: {
              Text(speed.formatted() + "×").font(.subheadline.monospacedDigit())
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(rate == speed ? PetPalette.bar : .clear, in: Capsule())
            }.accessibilityIdentifier("feed.speed." + String(speed))
          }
        }
      }
      Button(action: focus) { Label("清屏播放", systemImage: "viewfinder").frame(minHeight: 44) }
    }.buttonStyle(.plain).padding(20).foregroundStyle(PetPalette.text)
      .presentationBackground(PetPalette.surface)
  }
}
