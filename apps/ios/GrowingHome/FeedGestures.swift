import SwiftUI
import UIKit

// UIKit owns movement samples. SwiftUI receives discrete commands and the profile drawer alone observes its offset.
struct FeedTouchSurface: UIViewRepresentable {
  let video: Bool
  let tap, love, menu: () -> Void
  let focus: (Bool) -> Void
  let boost: (Bool, Bool) -> Void
  let slide: (CGFloat, Bool, Bool) -> Void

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
    private var sign: CGFloat = 1
    init(_ actions: FeedTouchSurface) { self.actions = actions }
    func install(on view: UIView) {
      let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
      let love = UITapGestureRecognizer(target: self, action: #selector(loved))
      love.numberOfTapsRequired = 2
      tap.require(toFail: love)
      let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched))
      hold.minimumPressDuration = 0.38
      hold.allowableMovement = 9
      hold.addTarget(self, action: #selector(held))
      pan.maximumNumberOfTouches = 1
      pan.addTarget(self, action: #selector(panned))
      for gesture in [tap, love, hold, pan, pinch] as [UIGestureRecognizer] {
        view.addGestureRecognizer(gesture)
        gesture.delegate = self
      }
    }
    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
      if gesture === pan {
        let v = pan.velocity(in: pan.view)
        return abs(v.x) > abs(v.y) * 1.5
      }
      return true
    }
    func gestureRecognizer(
      _ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer
    ) -> Bool {
      guard let list = other.view as? UICollectionView, other === list.panGestureRecognizer else {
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
      if pan.state == .began { sign = pan.velocity(in: view).x >= 0 ? 1 : -1 }
      let progress = max(0, min(1, pan.translation(in: view).x * sign / max(1, view.bounds.width)))
      switch pan.state {
      case .began, .changed: actions.slide(progress * sign, false, false)
      case .ended:
        actions.slide(progress, true, progress > 0.28 || pan.velocity(in: view).x * sign > 640)
      case .cancelled, .failed: actions.slide(0, true, false)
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
  let token: String?
  let back: () -> Void
  let select: (PetChannel) -> Void
  var body: some View {
    GeometryReader { geo in
      if let pet = slide.item, let token, let timeline {
        NavigationStack {
          Group {
            if let owner = pet.owner {
              PublicCompanion(person: owner, timeline: timeline, token: token)
            } else {
              List {
                Section {
                  Label(pet.displayName, systemImage: "pawprint.fill").font(.title2.bold())
                  Text(pet.species)
                }
                Section("作品") {
                  if timeline.nextCursor != nil { ProgressView("正在加载完整目录") }
                  ForEach(timeline.groups.filter { ($0.petId ?? $0.id) == (pet.petId ?? pet.id) }) {
                    work in
                    Button {
                      select(work)
                    } label: {
                      Label(work.title ?? work.displayName, systemImage: "play.rectangle")
                    }
                  }
                }
              }.scrollContentBackground(.hidden).background(PetPalette.canvas).navigationTitle("爱宠主页")
            }
          }.navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("返回", action: back) } }
        }.background(PetPalette.canvas)
          .offset(x: slide.side * geo.size.width * (1 - slide.fraction))
          .accessibilityHidden(slide.fraction < 1)
      }
    }.allowsHitTesting(slide.item != nil && slide.fraction > 0.99)
  }
}

struct FeedPlaybackMenu: View {
  let video: Bool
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
