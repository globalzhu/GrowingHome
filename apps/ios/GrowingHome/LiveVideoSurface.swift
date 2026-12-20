import AVFoundation
import CoreImage
import SwiftUI

enum LiveLook: String, CaseIterable, Identifiable {
  case original = "原画", clear = "清透", neutral = "去粉", aqua = "碧水"
  case warm = "暖阳", soft = "柔光", night = "夜观"
  var id: String { rawValue }
  static let strengthKey = "live.look.strength"
  static let defaultStrength = 0.7

  /// Scale the filter parameters themselves, avoiding a second full-frame
  /// render for the unmodified image. Core Image works in linear light.
  func apply(to source: CIImage, strength: Double) -> CIImage {
    let amount = min(1, max(0, strength))
    guard amount > 0 else { return source }
    func balance(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> CIImage {
      source.applyingFilter("CIColorMatrix", parameters: [
        "inputRVector": CIVector(x: 1 + (r - 1) * amount, y: 0, z: 0, w: 0),
        "inputGVector": CIVector(x: 0, y: 1 + (g - 1) * amount, z: 0, w: 0),
        "inputBVector": CIVector(x: 0, y: 0, z: 1 + (b - 1) * amount, w: 0)])
    }
    switch self {
    case .original: return source
    case .clear:
      return source.clampedToExtent()
        .applyingFilter("CISharpenLuminance", parameters: [kCIInputSharpnessKey: 0.5 * amount])
        .cropped(to: source.extent)
        .applyingFilter("CIColorControls", parameters: [
          kCIInputContrastKey: 1 + 0.06 * amount, kCIInputSaturationKey: 1 + 0.14 * amount,
          kCIInputBrightnessKey: 0.03 * amount])
    case .neutral:
      // Magenta casts are common under aquarium lights. Keep black neutral.
      return balance(0.82, 1.26, 0.89)
    case .aqua:
      return balance(0.70, 1.12, 1.27)
        .applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: 1 + 0.24 * amount])
    case .warm: return balance(1.19, 1.04, 0.81)
    case .soft:
      return source.applyingFilter("CIColorControls", parameters: [
        kCIInputContrastKey: 1 - 0.085 * amount, kCIInputSaturationKey: 1 - 0.14 * amount,
        kCIInputBrightnessKey: 0.017 * amount])
    case .night:
      // Lift shadows without raising true black or adding artificial detail.
      return source.applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: 1 - amount])
        .applyingFilter("CIGammaAdjust", parameters: ["inputPower": 1 - 0.38 * amount])
    }
  }
}

/// Both the native player and the cropped Metal texture use this transform.
/// Each focus travels from the leading edge (left, top) to the opposite edge.
struct LiveViewport: Equatable {
  let source: CGSize
  let fittedSize: CGSize
  let videoFrame: CGRect
  let crop: CGRect
  let frame: CGRect

  /// The original player draws at the native screen scale. Rendering a
  /// filtered 2K frame into a phone-sized preview needs no extra pixels.
  func drawableSize(scale: CGFloat) -> CGSize {
    CGSize(width: min(crop.width, ceil(frame.width * scale)),
           height: min(crop.height, ceil(frame.height * scale)))
  }

  init(source: CGSize, bounds: CGRect, fill: Bool, horizontalFocus: CGFloat = 0.5,
       fitZoom: CGFloat = 1, verticalFocus: CGFloat = 0.5) {
    self.source = source
    guard source.width > 0, source.height > 0, !bounds.isEmpty else {
      fittedSize = .zero
      videoFrame = .zero
      crop = .zero
      frame = .zero
      return
    }
    let x = bounds.width / source.width, y = bounds.height / source.height
    let fit = min(x, y)
    fittedSize = CGSize(width: source.width * fit, height: source.height * fit)
    let scale = fill ? max(x, y) : fit * min(6, max(1, fitZoom))
    func axis(_ pixels: CGFloat, _ length: CGFloat, _ focus: CGFloat) -> (shift: CGFloat, inset: CGFloat, offset: CGFloat) {
      let overhang = max(0, pixels * scale - length)
      let shift = (min(1, max(0, focus)) - 0.5) * overhang
      // Keep a constant drawable size while panning. One spare source pixel
      // accommodates rounding the texture origin without exposing a seam.
      let inset = max(0, floor((overhang / scale - 1) / 2))
      return (shift, inset, min(inset, max(-inset, (shift / scale).rounded())))
    }
    let h = axis(source.width, bounds.width, horizontalFocus)
    let v = axis(source.height, bounds.height, verticalFocus)
    videoFrame = CGRect(x: bounds.midX - source.width * scale / 2 - h.shift,
                        y: bounds.midY - source.height * scale / 2 - v.shift,
                        width: source.width * scale, height: source.height * scale)
    // Core Image's source origin is bottom-left. Both layers on screen
    // use UIKit's top-left origin, including the flipped Metal destination.
    crop = CGRect(x: h.inset + h.offset, y: v.inset - v.offset,
                  width: source.width - 2 * h.inset, height: source.height - 2 * v.inset)
    let width = crop.width * scale, height = crop.height * scale
    frame = CGRect(x: bounds.midX - width / 2 + (h.offset * scale - h.shift),
                   y: bounds.midY - height / 2 + (v.offset * scale - v.shift), width: width, height: height)
  }
}

#if os(iOS)
import Metal
import UIKit

extension ProcessInfo {
  var liveEffectsSuspended: Bool {
    isLowPowerModeEnabled || thermalState == .serious || thermalState == .critical
  }
}

/// A player can advance its clock before the room's own layer has a frame.
struct LiveDisplay: Equatable {
  let player: ObjectIdentifier
  let size: CGSize
  let ready: Bool
  let playing: Bool
}

struct LiveVideoSurface: UIViewRepresentable {
  let player: AVPlayer
  let fill: Bool
  let look: LiveLook
  var strength = LiveLook.defaultStrength
  var horizontalFocus: CGFloat = 0.5
  var fitZoom: CGFloat = 1
  var verticalFocus: CGFloat = 0.5
  let onDisplay: (LiveDisplay) -> Void

  func makeUIView(context: Context) -> LiveSurfaceView { LiveSurfaceView(frame: .zero) }

  func updateUIView(_ view: LiveSurfaceView, context: Context) {
    view.onDisplay = onDisplay
    view.configure(player: player, fill: fill, look: strength > 0 ? look : .original,
                   strength: strength, horizontalFocus: horizontalFocus, fitZoom: fitZoom,
                   verticalFocus: verticalFocus)
  }

  static func dismantleUIView(_ view: LiveSurfaceView, coordinator: ()) {
    view.onDisplay = nil
    view.configure(player: nil, fill: false, look: .original)
  }
}

/// HLS playback and audio always stay with the existing player. The optional
/// Metal layer only covers the player once a fresh frame has been rendered.
final class LiveSurfaceView: UIView {
  var onDisplay: ((LiveDisplay) -> Void)?
  private var lastDisplay: LiveDisplay?
  private let ambient = CALayer()
  private let native = AVPlayerLayer()
  private var look = LiveLook.original
  private var strength = LiveLook.defaultStrength
  private var horizontalFocus: CGFloat = 0.5
  private var fitZoom: CGFloat = 1
  private var verticalFocus: CGFloat = 0.5
  private var observation: NSKeyValueObservation?
  private var sizeObservation: NSKeyValueObservation?
  private var statusObservation: NSKeyValueObservation?
  private var layerObservation: NSKeyValueObservation?
  private var playback: NSKeyValueObservation?
  private var preparation: Task<Void, Never>?
  private var gpu: LiveGPU?
  private var item: AVPlayerItem?
  private var output: AVPlayerItemVideoOutput?
  private var overlay: CAMetalLayer?
  private var viewport: LiveViewport?
  private var link: CADisplayLink?
  private var rendering = false
  private var lastFrame: CFTimeInterval = 0
  private var lastAmbient: CFTimeInterval = 0
  private var resumeFilters: CFTimeInterval = 0
  private var extendsBackdrop = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    isUserInteractionEnabled = false
    ambient.opacity = 0.72
    ambient.isHidden = true
    ambient.magnificationFilter = .linear
    layer.addSublayer(ambient)
    layer.addSublayer(native)
    layerObservation = native.observe(\.isReadyForDisplay, options: [.initial, .new]) { [weak self] _, _ in
      DispatchQueue.main.async { [weak self] in self?.reportDisplay() }
    }
    for name in [Notification.Name.NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(powerChanged), name: name, object: nil)
    }
  }

  required init?(coder: NSCoder) { nil }

  @objc private nonisolated func powerChanged(_ notification: Notification) {
    DispatchQueue.main.async { [weak self] in self?.synchronize() }
  }

  func configure(player: AVPlayer?, fill: Bool, look: LiveLook, strength: Double = LiveLook.defaultStrength,
                 horizontalFocus: CGFloat = 0.5, fitZoom: CGFloat = 1, verticalFocus: CGFloat = 0.5) {
    // Typing and chat updates must not reconfigure the player or its layers.
    let gravity: AVLayerVideoGravity = fill ? .resizeAspectFill : .resizeAspect
    let moved = self.horizontalFocus != horizontalFocus || self.verticalFocus != verticalFocus || self.fitZoom != fitZoom
    self.strength = strength
    guard moved || native.player !== player || self.look != look || native.videoGravity != gravity else { return }
    if native.player !== player {
      detach()
      lastDisplay = nil
      native.player = player
      observation = player?.observe(\.currentItem, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.observeItem(); self?.synchronize() }
      }
      observeItem()
      playback = player?.observe(\.timeControlStatus, options: [.initial, .new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.updateDisplayLink(); self?.reportDisplay() }
      }
    }
    if moved || native.videoGravity != gravity {
      self.horizontalFocus = horizontalFocus
      self.verticalFocus = verticalFocus
      self.fitZoom = fitZoom
      // Let the compositor move the native frame at display speed. Resume
      // filtering after the finger settles instead of rendering stale crops.
      resumeFilters = CACurrentMediaTime() + 0.09
      revealEnhanced(false)
      native.videoGravity = gravity
      setNeedsLayout()
    }
    if self.look != look {
      revealEnhanced(false)
      link?.preferredFramesPerSecond = look == .original ? 4 : 30
    }
    self.look = look
    synchronize()
  }

  private func observeItem() {
    sizeObservation = native.player?.currentItem?.observe(\.presentationSize, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { [weak self] in self?.setNeedsLayout(); self?.reportDisplay() }
    }
    statusObservation = native.player?.currentItem?.observe(\.status, options: [.initial, .new]) { [weak self] _, _ in
      DispatchQueue.main.async { [weak self] in self?.reportDisplay() }
    }
    setNeedsLayout()
  }

  // Read the current binding on the main queue. A preview leaving the window
  // must never mark the full-screen room's shared player as unavailable.
  private func reportDisplay() {
    guard let onDisplay, window != nil, !bounds.isEmpty, !native.bounds.isEmpty,
          let player = native.player, let item = player.currentItem else { return }
    let ready = item.status == .readyToPlay && native.isReadyForDisplay
    let display = LiveDisplay(player: ObjectIdentifier(player), size: item.presentationSize,
                              ready: ready, playing: ready && player.timeControlStatus == .playing)
    guard display != lastDisplay else { return }
    lastDisplay = display
    onDisplay(display)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastDisplay = nil
    if window != nil { setNeedsLayout() }
    synchronize()
  }

  private func placement(for source: CGSize) -> LiveViewport {
    LiveViewport(source: source, bounds: bounds, fill: native.videoGravity == .resizeAspectFill,
                 horizontalFocus: horizontalFocus, fitZoom: fitZoom, verticalFocus: verticalFocus)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ambient.frame = bounds
    var extend = false
    if let source = native.player?.currentItem?.presentationSize,
       source.width > 0, source.height > 0, !bounds.isEmpty {
      let view = placement(for: source)
      // Keep layer bounds at the fitted size throughout a pinch. Magnification
      // changes only the compositor transform, never the decoded surface size.
      let zoom = view.videoFrame.width / view.fittedSize.width
      native.bounds = CGRect(origin: .zero, size: view.fittedSize)
      native.position = CGPoint(x: view.videoFrame.midX, y: view.videoFrame.midY)
      native.setAffineTransform(CGAffineTransform(scaleX: zoom, y: zoom))
      extend = source.width > source.height && bounds.height > bounds.width
        && view.videoFrame.height < bounds.height - 1
    } else {
      native.setAffineTransform(.identity)
      native.frame = bounds
    }
    ambient.isHidden = !extend
    if let overlay, let viewport, !bounds.isEmpty {
      let next = placement(for: viewport.source)
      if next.crop != viewport.crop { revealEnhanced(false) }
      overlay.frame = next.frame
      self.viewport = next
    }
    CATransaction.commit()
    if lastDisplay == nil, window != nil, !bounds.isEmpty {
      DispatchQueue.main.async { [weak self] in self?.reportDisplay() }
    }
    if extendsBackdrop != extend {
      extendsBackdrop = extend
      lastAmbient = 0
      if look == .original { synchronize() }
    }
  }

  private func synchronize() {
    guard window != nil, look != .original || extendsBackdrop, !ProcessInfo.processInfo.liveEffectsSuspended,
          let current = native.player?.currentItem else {
      detach()
      return
    }
    guard gpu != nil else {
      if preparation == nil {
        preparation = Task { [weak self] in
          let gpu = await LiveGPU.shared.value
          guard let self, !Task.isCancelled else { return }
          self.preparation = nil
          if let gpu {
            self.gpu = gpu
            self.synchronize()
          }
        }
      }
      return
    }
    guard current !== item else { return }
    detach()
    item = current
    let display = CADisplayLink(target: self, selector: #selector(tick))
    display.preferredFramesPerSecond = look == .original ? 4 : 30
    display.add(to: .main, forMode: .common)
    link = display
    updateDisplayLink()
  }

  private func updateDisplayLink() {
    guard let link else { return }
    link.isPaused = native.player?.timeControlStatus != .playing
    if link.isPaused { revealEnhanced(false) }
    else { lastFrame = CACurrentMediaTime() }
  }

  private func detach() {
    preparation?.cancel()
    preparation = nil
    link?.invalidate()
    link = nil
    if let output { item?.remove(output) }
    item = nil
    output = nil
    overlay?.removeFromSuperlayer()
    overlay = nil
    viewport = nil
    ambient.contents = nil
    lastAmbient = 0
    accessibilityIdentifier = nil
    rendering = false
    lastFrame = 0
  }

  private func revealEnhanced(_ show: Bool) {
    guard let overlay, overlay.isHidden == show else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    overlay.isHidden = !show
    CATransaction.commit()
    accessibilityIdentifier = show ? "live.video.filtered" : nil
  }

  @objc private func tick(_ link: CADisplayLink) {
    guard item === native.player?.currentItem else { synchronize(); return }
    guard let gpu, let item, item.status == .readyToPlay, !bounds.isEmpty else {
      revealEnhanced(false)
      return
    }
    if output == nil {
      let frames = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferMetalCompatibilityKey as String: true])
      frames.suppressesPlayerRendering = false
      item.add(frames)
      output = frames
      lastFrame = link.timestamp
    }
    guard let output else { return }
    if link.timestamp - lastFrame > 0.3 { revealEnhanced(false) }
    // Some streams cannot vend pixels. Keep the native layer visible and probe sparingly.
    let rate = look == .original || link.timestamp - lastFrame > 2 ? 4 : 30
    if link.preferredFramesPerSecond != rate { link.preferredFramesPerSecond = rate }
    let tint = extendsBackdrop && link.timestamp - lastAmbient >= 0.75
    guard !rendering, link.timestamp >= resumeFilters, look != .original || tint else { return }
    let time = output.itemTime(forHostTime: rate == 4 ? link.timestamp : link.targetTimestamp)
    guard time.isNumeric, output.hasNewPixelBuffer(forItemTime: time),
          let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) else { return }
    let size = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
    guard size.width > 0, size.height > 0 else { return }
    // Queue the optional backdrop behind the visible video frame. In
    // original mode the same path works without a foreground texture.
    defer {
      if tint {
        lastAmbient = link.timestamp
        gpu.backdrop(buffer) { [weak self, weak output] wash in
          guard let self, let output, self.output === output, self.extendsBackdrop, let wash else { return }
          CATransaction.begin()
          CATransaction.setAnimationDuration(0.45)
          self.ambient.contents = wash
          CATransaction.commit()
        }
      }
    }
    guard look != .original else { return }
    if viewport?.source != size {
      viewport = placement(for: size)
      setNeedsLayout()
    }
    guard let viewport else { return }
    let sizeInPixels = viewport.drawableSize(scale: traitCollection.displayScale)
    guard sizeInPixels.width > 0, sizeInPixels.height > 0 else { return }
    if overlay?.drawableSize != sizeInPixels {
      overlay?.removeFromSuperlayer()
      accessibilityIdentifier = nil
      let metal = CAMetalLayer()
      metal.device = gpu.queue.device
      metal.framebufferOnly = false
      metal.drawableSize = sizeInPixels
      metal.frame = viewport.frame
      metal.isHidden = true
      metal.colorspace = gpu.colors
      layer.addSublayer(metal)
      overlay = metal
    }
    guard let overlay else { return }
    let requested = look, timestamp = link.timestamp
    rendering = true
    gpu.render(buffer, crop: viewport.crop, look: requested, strength: strength, to: overlay) { [weak self, weak overlay] success in
      guard let self, let overlay, self.overlay === overlay else { return }
      self.rendering = false
      let fresh = success && self.look == requested && self.viewport == viewport && self.item === self.native.player?.currentItem
        && self.native.player?.timeControlStatus == .playing && CACurrentMediaTime() - timestamp < 0.3
      if fresh { self.lastFrame = timestamp }
      self.revealEnhanced(fresh)
    }
  }
}

/// One Metal device and command queue across rooms. Never block main on a
/// drawable or accumulate a backlog of old frames when the GPU is busy.
private final class LiveGPU: Sendable {
  // Initial Metal and Core Image setup must not delay native playback.
  static let shared = Task.detached(priority: .userInitiated) { LiveGPU() }
  let queue: MTLCommandQueue
  let colors = CGColorSpace(name: CGColorSpace.sRGB)
  private let context: CIContext
  private let worker = DispatchQueue(label: "LiveVideoSurface.render", qos: .userInitiated)

  // Retain a read-only decoded frame until encoding. Layer configuration
  // and layout stay on the main thread.
  private struct Frame: @unchecked Sendable {
    let pixels: CVPixelBuffer
    let layer: CAMetalLayer?
  }

  private init?() {
    guard let queue = MTLCreateSystemDefaultDevice()?.makeCommandQueue() else { return nil }
    self.queue = queue
    context = CIContext(mtlCommandQueue: queue, options: [.cacheIntermediates: false])
  }

  func render(_ buffer: CVPixelBuffer, crop: CGRect, look: LiveLook, strength: Double, to layer: CAMetalLayer,
              finished: @escaping @MainActor @Sendable (Bool) -> Void) {
    worker.async { [self, frame = Frame(pixels: buffer, layer: layer)] in
      guard let drawable = frame.layer?.nextDrawable(), let command = queue.makeCommandBuffer() else {
        DispatchQueue.main.async { finished(false) }
        return
      }
      let size = CGSize(width: drawable.texture.width, height: drawable.texture.height)
      let source = CIImage(cvPixelBuffer: frame.pixels)
        .transformed(by: .init(translationX: -crop.minX, y: -crop.minY))
        .transformed(by: .init(scaleX: size.width / crop.width, y: size.height / crop.height))
      let destination = CIRenderDestination(mtlTexture: drawable.texture, commandBuffer: command)
      destination.colorSpace = colors
      destination.isFlipped = true
      do {
        // Limit the requested output region after filtering, preserving the
        // neighbors needed by the sharpen kernel at the visible edges.
        try context.startTask(toRender: look.apply(to: source, strength: strength),
                              from: CGRect(origin: .zero, size: size), to: destination, at: .zero)
      } catch {
        DispatchQueue.main.async { finished(false) }
        return
      }
      command.addCompletedHandler { buffer in
        let ok = buffer.status == .completed
        DispatchQueue.main.async { finished(ok) }
      }
      command.present(drawable)
      command.commit()
    }
  }

  func backdrop(_ buffer: CVPixelBuffer, finished: @escaping @MainActor @Sendable (CGImage?) -> Void) {
    worker.async { [self, frame = Frame(pixels: buffer, layer: nil)] in
      let source = CIImage(cvPixelBuffer: frame.pixels)
      // Retain soft regions of colour from the tank rather than averaging
      // the entire frame. Dark edges preserve contrast behind white controls.
      let rect = CGRect(x: 0, y: 0, width: 64, height: 48)
      let small = source.transformed(by: .init(scaleX: rect.width / source.extent.width,
                                               y: rect.height / source.extent.height))
      let tint = small.clampedToExtent()
        .applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: 4.2])
        .cropped(to: rect)
        .applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: 1.32, kCIInputContrastKey: 1.08])
        .applyingFilter("CIVignette", parameters: [kCIInputIntensityKey: 0.85, kCIInputRadiusKey: 1.2])
      let wash = context.createCGImage(tint, from: rect)
      DispatchQueue.main.async { finished(wash) }
    }
  }
}

#else
import AVKit

struct LiveVideoSurface: View {
  let player: AVPlayer
  let fill: Bool
  let look: LiveLook
  var strength = LiveLook.defaultStrength
  var horizontalFocus: CGFloat = 0.5
  var fitZoom: CGFloat = 1
  var verticalFocus: CGFloat = 0.5
  var body: some View { VideoPlayer(player: player).allowsHitTesting(false) }
}
#endif
