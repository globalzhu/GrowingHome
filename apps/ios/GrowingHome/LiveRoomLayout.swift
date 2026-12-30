import AVFoundation
import SwiftUI

enum LiveFraming: String, CaseIterable {
  case fit, balanced, fill

  static let key = "live.room.framing"
  var title: String {
    switch self {
    case .fit: "全缸"
    case .balanced: "适中"
    case .fill: "铺满"
    }
  }
  var zoom: CGFloat { self == .balanced ? 1.5 : 1 }
}

struct LiveFramingPicker: View {
  let mode: LiveFraming
  let motion: LiveMotion
  let choose: (LiveFraming) -> Void

  var body: some View {
    HStack(spacing: 0) {
      if let scale = motion.crop.zoom {
        Text(String(format: "%.1f×", scale))
          .font(.system(size: 13, weight: .bold, design: .rounded)).monospacedDigit()
          .foregroundStyle(PetPalette.sun).frame(width: 46, height: 26)
          .background(PetPalette.sun.opacity(0.14), in: Capsule())
          .accessibilityIdentifier("live.framing.zoom")
      }
      ForEach(LiveFraming.allCases, id: \.self) { item in
        let current = motion.crop.zoom == nil && mode == item
        Button { choose(item) } label: {
          Text(item.title).font(.caption.bold()).lineLimit(1)
            .frame(minWidth: 44, minHeight: 26)
            .foregroundStyle(current ? PetPalette.mediaShade : .white)
            .background(current ? PetPalette.sun : Color.clear, in: Capsule())
            .frame(height: 44).contentShape(Rectangle())
        }.accessibilityIdentifier("live.framing." + item.rawValue)
          .accessibilityAddTraits(current ? .isSelected : [])
      }
    }.padding(.horizontal, 3).buttonStyle(.plain)
      .background { Capsule().fill(.black.opacity(0.55)).frame(height: 32) }
      .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }
}

/// Video dimensions are the actual decoded size, independent of the
/// selected quality and viewport.
struct LiveTelemetry: View {
  let playing: Bool
  let water: PetService.LiveRoom.Water?
  let resolution: String?
  var narrow = false

  // Keep native dimensions for VoiceOver and the quality panel. The badge
  // uses the short side so portrait and landscape sources have the same label.
  var shortResolution: String?

  private var missingWater: some View {
    Text("暂无水温").foregroundStyle(.white.opacity(0.8)).fixedSize()
      .accessibilityIdentifier("live.water.unavailable")
  }

  private func reading(_ water: PetService.LiveRoom.Water, seconds: Int) -> some View {
    let value = String(format: "%.1f °C", water.celsius)
    let sample = seconds == 0 ? "刚刚采样" : "\(seconds)秒前采样"
    let temperature = Text(value)
    // Reserve the widest age so the layout stays put when the counter hits 10.
    let age = ZStack {
      Text("29秒前采样").hidden()
      Text(sample)
    }.font(.system(size: 11, weight: .medium, design: .rounded)).foregroundStyle(.white.opacity(0.85))
    return HStack(spacing: 2) {
      Image(systemName: "thermometer.medium").foregroundStyle(PetPalette.sun).accessibilityHidden(true)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 4) { temperature; age }.fixedSize()
        VStack(spacing: 0) { temperature; age }.fixedSize()
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("最新水温 " + value)
    .accessibilityValue(sample)
    .accessibilityIdentifier("live.water")
  }

  var body: some View {
    HStack(spacing: narrow ? 5 : 8) {
      if playing {
        HStack(spacing: 4) {
          if !narrow { Image(systemName: "waveform").accessibilityHidden(true) }
          Text("直播中").bold().accessibilityIdentifier("live.status")
        }.fixedSize().padding(.horizontal, 8).frame(height: 26)
          .background(Color(red: 0.83, green: 0.08, blue: 0.24), in: Capsule())
      }
      if let water {
        TimelineView(.periodic(from: .now, by: 1)) { time in
          // Only a new probe timestamp resets the age, even if the value stays the same.
          if let seconds = water.age(at: time.date) {
            reading(water, seconds: seconds)
          } else {
            missingWater
          }
        }
      } else if playing {
        missingWater
      }
      if let resolution {
        Text(shortResolution ?? resolution).foregroundStyle(.white.opacity(0.92)).fixedSize()
          .accessibilityLabel(resolution).accessibilityIdentifier("live.resolution")
      }
    }
    .font(.system(size: narrow ? 12 : 13, weight: .semibold, design: .rounded)).monospacedDigit()
    .lineLimit(1).padding(.leading, playing ? 3 : 9).padding(.trailing, 10)
    .frame(height: 32).background(.black.opacity(0.52), in: Capsule())
  }
}

/// Only the video and the accessibility value need a refresh for each
/// gesture sample. The room, its chat and HLS connection stay mounted.
@Observable final class LiveMotion {
  struct Crop {
    var zoom: CGFloat?
    var x: CGFloat = 0.5
    var y: CGFloat = 0.5
  }
  var crop = Crop()
  var custom = false
  var pinching = false

  func reset() {
    crop = Crop()
    custom = false
    pinching = false
  }
}

struct LivePicture: View {
  let player: AVPlayer
  let mode: LiveFraming
  let motion: LiveMotion
  let look: LiveLook
  let preview: LiveLookPreview
  let onDisplay: (LiveDisplay) -> Void
  @AppStorage(LiveLook.strengthKey) private var strength = LiveLook.defaultStrength
  var body: some View {
    let crop = motion.crop
    LiveVideoSurface(player: player, fill: crop.zoom == nil && mode == .fill,
                     look: preview.comparing ? .original : look, strength: preview.draft ?? strength,
                     horizontalFocus: crop.x, fitZoom: crop.zoom ?? mode.zoom, verticalFocus: crop.y,
                     onDisplay: onDisplay)
      .overlay {
        if motion.pinching, let zoom = crop.zoom {
          Text(String(format: "%.1f×", zoom)).font(.headline.monospacedDigit())
            .padding(.horizontal, 16).padding(.vertical, 8).background(.black.opacity(0.55), in: Capsule())
        }
      }.allowsHitTesting(false)
  }
}

/// Preserve the source pixel under the pinch midpoint. Any exposed margin
/// stays centered until the video is large enough to move in that direction.
struct LiveCanvas: UIViewRepresentable {
  let title: String
  let mode: LiveFraming
  let source: CGSize
  let motion: LiveMotion
  let hubPreview: Bool
  let dragRoom: ((CGFloat, Bool) -> Void)?
  let clean: Bool
  let navigate: (PageSwipe) -> Void
  let tap: () -> Void
  let reset: () -> Void
  private var enabled: Bool { source.width > 0 && source.height > 0 }

  final class TouchView: UIView {
    var activate: (() -> Void)?
    override func accessibilityActivate() -> Bool {
      guard let activate else { return false }
      activate()
      return true
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> TouchView {
    let view = TouchView()
    view.isMultipleTouchEnabled = true
    view.isAccessibilityElement = true
    view.accessibilityTraits = .button
    view.accessibilityIdentifier = hubPreview ? "live.hub.open" : "live.canvas"
    context.coordinator.install(on: view)
    return view
  }

  func updateUIView(_ view: TouchView, context: Context) {
    let coordinator = context.coordinator
    view.activate = tap
    coordinator.canvas = self
    coordinator.doubleTap.isEnabled = enabled
    coordinator.pinch.isEnabled = enabled
    view.accessibilityLabel = title
    let crop = motion.crop
    let value = crop.zoom.map { String(format: "缩放 %.1f×", $0) } ?? mode.title
    view.accessibilityValue = "\(value)，水平位置 \(Int((crop.x * 100).rounded()))%"
    view.accessibilityHint = enabled
      ? "上下滑切换直播，右滑清屏，左滑恢复或打开广场。双指缩放，慢拖取景，双击还原"
      : nil
  }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    var canvas: LiveCanvas
    let doubleTap = UITapGestureRecognizer()
    let pinch = UIPinchGestureRecognizer()
    let pan = UIPanGestureRecognizer()
    private var original = LiveMotion.Crop()
    private var anchor = CGPoint.zero
    private var originalZoom: CGFloat = 1
    private var navigation: PageSwipe?

    init(_ canvas: LiveCanvas) { self.canvas = canvas }

    func install(on view: UIView) {
      let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
      doubleTap.numberOfTapsRequired = 2
      doubleTap.addTarget(self, action: #selector(restore))
      tap.require(toFail: doubleTap)
      pan.maximumNumberOfTouches = 1
      pan.addTarget(self, action: #selector(dragged))
      pinch.addTarget(self, action: #selector(zoomed))
      for recognizer in [tap, doubleTap, pan, pinch] as [UIGestureRecognizer] {
        recognizer.delegate = self
        view.addGestureRecognizer(recognizer)
      }
    }

    @objc private func tapped() { canvas.tap() }
    @objc private func restore() { canvas.reset() }

    private func frame(_ crop: LiveMotion.Crop, in bounds: CGRect) -> CGRect {
      LiveViewport(source: canvas.source, bounds: bounds, fill: crop.zoom == nil && canvas.mode == .fill,
                   horizontalFocus: crop.x, fitZoom: crop.zoom ?? canvas.mode.zoom,
                   verticalFocus: crop.y).videoFrame
    }

    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
      guard gesture === pan else { return true }
      guard let view = pan.view else { return false }
      let velocity = pan.velocity(in: view)
      let horizontal = abs(velocity.x) > abs(velocity.y) * 1.25
      navigation = horizontal ? (velocity.x > 0 ? .right : .left) : (velocity.y > 0 ? .down : .up)
      if canvas.hubPreview { return true }
      // Inline previews leave vertical movement to the mixed feed.
      guard canvas.enabled else { return horizontal || canvas.dragRoom != nil }
      let crop = canvas.motion.crop
      let frame = frame(crop, in: view.bounds)
      let point = pan.location(in: view), delta = pan.translation(in: view)
      let origin = CGPoint(x: point.x - delta.x, y: point.y - delta.y)
      // Decide once, before moving the crop. Margins, edge swipes and fast flicks
      // always navigate. A slow drag inside the picture can only pan available pixels.
      let edge = min(48, view.bounds.width * 0.12)
      let inside = frame.contains(origin) && origin.x > edge && origin.x < view.bounds.width - edge
      if horizontal {
        let canMove = frame.width > view.bounds.width + 1 && (velocity.x > 0 ? crop.x > 0 : crop.x < 1)
        if inside && canMove && abs(velocity.x) < 800 && !(canvas.clean && velocity.x < 0) {
          navigation = nil
        }
        return true
      }
      if inside && abs(velocity.y) < 800 && crop.zoom != nil && frame.height > view.bounds.height + 1
        && (velocity.y > 0 ? crop.y > 0 : crop.y < 1) {
        navigation = nil
        return true
      }
      return canvas.dragRoom != nil
    }

    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
      guard let pager = other.view as? UICollectionView else { return false }
      return other === pager.panGestureRecognizer && (gesture === pan || gesture === pinch)
    }

    private func clamp(_ value: CGFloat) -> CGFloat { min(1, max(0, value)) }

    @objc private func dragged(_ gesture: UIPanGestureRecognizer) {
      guard let view = gesture.view else { return }
      if let navigation {
        if let dragRoom = canvas.dragRoom, navigation == .up || navigation == .down {
          let dy = gesture.translation(in: view.window).y
          switch gesture.state {
          case .began, .changed: dragRoom(dy, false)
          case .ended: dragRoom(PageSwipe(gesture) == navigation ? dy : 0, true)
          case .cancelled, .failed: dragRoom(0, true)
          default: break
          }
        } else if gesture.state == .ended, PageSwipe(gesture) == navigation {
          canvas.navigate(navigation)
        }
        return
      }
      guard canvas.enabled else { return }
      if gesture.state == .began { original = canvas.motion.crop }
      guard gesture.state == .began || gesture.state == .changed || gesture.state == .ended else { return }
      let frame = frame(original, in: view.bounds)
      let dx = frame.width - view.bounds.width, dy = frame.height - view.bounds.height
      let delta = gesture.translation(in: view)
      var next = original
      if dx > 1 { next.x = clamp(original.x - delta.x / dx) }
      if dy > 1 { next.y = clamp(original.y - delta.y / dy) }
      canvas.motion.crop = next
    }

    @objc private func zoomed(_ gesture: UIPinchGestureRecognizer) {
      guard let view = gesture.view, canvas.enabled, !view.bounds.isEmpty else { return }
      let motion = canvas.motion
      if gesture.state == .ended || gesture.state == .cancelled || gesture.state == .failed {
        motion.pinching = false
        if gesture.state != .ended {
          motion.crop = original
          motion.custom = original.zoom != nil
        } else if (motion.crop.zoom ?? 1) < 1.02 { canvas.reset() }
        return
      }
      guard gesture.numberOfTouches >= 2 else { return }
      let bounds = view.bounds
      let point = gesture.location(in: view)
      let base = min(bounds.width / canvas.source.width, bounds.height / canvas.source.height)
      if gesture.state == .began {
        original = motion.crop
        let frame = frame(original, in: bounds)
        originalZoom = frame.width / (base * canvas.source.width)
        anchor = CGPoint(x: clamp((point.x - frame.minX) / frame.width),
                         y: clamp((point.y - frame.minY) / frame.height))
        motion.pinching = true
        motion.custom = true
      }
      let zoom = min(6, max(1, originalZoom * gesture.scale))
      func focus(_ anchor: CGFloat, _ finger: CGFloat, _ source: CGFloat, _ available: CGFloat) -> CGFloat {
        let span = source * base * zoom
        return span > available + 1 ? clamp((anchor * span - finger) / (span - available)) : 0.5
      }
      motion.crop = LiveMotion.Crop(zoom: zoom,
        x: focus(anchor.x, point.x, canvas.source.width, bounds.width),
        y: focus(anchor.y, point.y, canvas.source.height, bounds.height))
    }
  }
}
