import AVFoundation
import SwiftUI

enum LiveLook: String, CaseIterable, Identifiable {
  case original = "原画", clear = "清透", warm = "暖阳", soft = "柔光"
  var id: String { rawValue }
}

#if os(iOS)
import CoreImage
import Metal
import UIKit

struct LiveVideoSurface: UIViewRepresentable {
  let player: AVPlayer
  let fill: Bool
  let look: LiveLook

  func makeUIView(context: Context) -> LiveSurfaceView { LiveSurfaceView(frame: .zero) }

  func updateUIView(_ view: LiveSurfaceView, context: Context) {
    view.configure(player: player, fill: fill, look: look)
  }

  static func dismantleUIView(_ view: LiveSurfaceView, coordinator: ()) {
    view.configure(player: nil, fill: false, look: .original)
  }
}

/// HLS playback and audio always stay with the existing player. The optional
/// Metal layer only covers the player once a fresh frame has been rendered.
final class LiveSurfaceView: UIView {
  private let ambient = CALayer()
  private let native = AVPlayerLayer()
  private var look = LiveLook.original
  private var observation: NSKeyValueObservation?
  private var item: AVPlayerItem?
  private var output: AVPlayerItemVideoOutput?
  private var overlay: CAMetalLayer?
  private var link: CADisplayLink?
  private var rendering = false
  private var lastFrame: CFTimeInterval = 0
  private var lastAmbient: CFTimeInterval = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    isUserInteractionEnabled = false
    ambient.opacity = 0.42
    layer.addSublayer(ambient)
    layer.addSublayer(native)
    for name in [Notification.Name.NSProcessInfoPowerStateDidChange, ProcessInfo.thermalStateDidChangeNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(powerChanged), name: name, object: nil)
    }
  }

  required init?(coder: NSCoder) { nil }

  @objc private nonisolated func powerChanged(_ notification: Notification) {
    DispatchQueue.main.async { [weak self] in self?.synchronize() }
  }

  func configure(player: AVPlayer?, fill: Bool, look: LiveLook) {
    if native.player !== player {
      detach()
      native.player = player
      observation = player?.observe(\.currentItem, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.synchronize() }
      }
    }
    native.videoGravity = fill ? .resizeAspectFill : .resizeAspect
    self.look = look
    synchronize()
    setNeedsLayout()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    synchronize()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    ambient.frame = bounds
    native.frame = bounds
    if let overlay {
      let size = overlay.drawableSize
      let x = bounds.width / size.width, y = bounds.height / size.height
      let scale = native.videoGravity == .resizeAspectFill ? max(x, y) : min(x, y)
      let w = size.width * scale, h = size.height * scale
      overlay.frame = CGRect(x: bounds.midX - w/2, y: bounds.midY - h/2, width: w, height: h)
    }
    CATransaction.commit()
  }

  private func synchronize() {
    let process = ProcessInfo.processInfo
    guard window != nil, look != .original, !process.isLowPowerModeEnabled,
          process.thermalState != .serious, process.thermalState != .critical,
          let current = native.player?.currentItem, LiveGPU.shared != nil else {
      detach()
      return
    }
    guard current !== item else { return }
    detach()
    item = current
    let display = CADisplayLink(target: self, selector: #selector(tick))
    display.preferredFramesPerSecond = 30
    display.add(to: .main, forMode: .common)
    link = display
  }

  private func detach() {
    link?.invalidate()
    link = nil
    if let output { item?.remove(output) }
    item = nil
    output = nil
    overlay?.removeFromSuperlayer()
    overlay = nil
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
    guard let gpu = LiveGPU.shared, let item, item.status == .readyToPlay, !bounds.isEmpty else {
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
    guard let output, native.player?.timeControlStatus == .playing else {
      revealEnhanced(false)
      return
    }
    if link.timestamp - lastFrame > 0.3 { revealEnhanced(false) }
    // Some streams cannot vend pixels. Keep the native layer visible and probe sparingly.
    let rate = link.timestamp - lastFrame > 2 ? 4 : 30
    if link.preferredFramesPerSecond != rate { link.preferredFramesPerSecond = rate }
    guard !rendering else { return }
    let time = output.itemTime(forHostTime: link.targetTimestamp)
    guard time.isNumeric, output.hasNewPixelBuffer(forItemTime: time),
          let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) else { return }
    let source = CIImage(cvPixelBuffer: buffer)
    let size = source.extent.size
    guard size.width > 0, size.height > 0 else { return }
    if overlay?.drawableSize != size {
      overlay?.removeFromSuperlayer()
      accessibilityIdentifier = nil
      let metal = CAMetalLayer()
      metal.device = gpu.queue.device
      metal.framebufferOnly = false
      metal.drawableSize = size
      metal.isHidden = true
      metal.colorspace = gpu.colors
      layer.addSublayer(metal)
      overlay = metal
      setNeedsLayout()
    }
    guard let overlay else { return }
    let requested = look, timestamp = link.timestamp
    // Tint unused space on a wide camera without decoding a second stream.
    let tint = native.videoGravity == .resizeAspect && size.width > size.height
      && bounds.height > bounds.width && timestamp - lastAmbient > 2
    if tint { lastAmbient = timestamp }
    rendering = true
    gpu.render(source, look: requested, to: overlay, tint: tint) { [weak self, weak overlay] success, wash in
      guard let self, let overlay, self.overlay === overlay else { return }
      self.rendering = false
      let fresh = success && self.look == requested && self.item === self.native.player?.currentItem
        && self.native.player?.timeControlStatus == .playing && CACurrentMediaTime() - timestamp < 0.3
      if fresh {
        self.lastFrame = timestamp
        if let wash { self.ambient.contents = wash }
      }
      self.revealEnhanced(fresh)
    }
  }
}

/// One Metal device and command queue across rooms. Never block main on a
/// drawable or accumulate a backlog of old frames when the GPU is busy.
private final class LiveGPU: Sendable {
  static let shared = LiveGPU()
  let queue: MTLCommandQueue
  let colors = CGColorSpace(name: CGColorSpace.sRGB)
  private let context: CIContext
  private let worker = DispatchQueue(label: "LiveVideoSurface.render", qos: .userInitiated)

  // Rendering may only acquire drawables. Layer configuration and layout stay
  // on main, with a new layer for every item or decoded size change.
  private struct Drawables: @unchecked Sendable {
    private let layer: CAMetalLayer
    init(_ layer: CAMetalLayer) { self.layer = layer }
    func next() -> CAMetalDrawable? { layer.nextDrawable() }
  }

  private init?() {
    guard let queue = MTLCreateSystemDefaultDevice()?.makeCommandQueue() else { return nil }
    self.queue = queue
    context = CIContext(mtlCommandQueue: queue, options: [.cacheIntermediates: false])
  }

  func render(_ source: CIImage, look: LiveLook, to layer: CAMetalLayer, tint: Bool,
              finished: @escaping @MainActor @Sendable (Bool, CGImage?) -> Void) {
    worker.async { [self, drawables = Drawables(layer)] in
      guard let drawable = drawables.next(), let command = queue.makeCommandBuffer() else {
        DispatchQueue.main.async { finished(false, nil) }
        return
      }
      let destination = CIRenderDestination(mtlTexture: drawable.texture, commandBuffer: command)
      destination.colorSpace = colors
      destination.isFlipped = true
      do {
        try context.startTask(toRender: look.apply(to: source), to: destination)
      } catch {
        DispatchQueue.main.async { finished(false, nil) }
        return
      }
      let wash = tint ? backdrop(source) : nil
      command.addCompletedHandler { buffer in
        let ok = buffer.status == .completed
        DispatchQueue.main.async { finished(ok, wash) }
      }
      command.present(drawable)
      command.commit()
    }
  }

  private func backdrop(_ source: CIImage) -> CGImage? {
    let small = source.transformed(by: .init(scaleX: 24 / source.extent.width, y: 24 / source.extent.height))
    let tint = small.clampedToExtent().applyingFilter("CIGaussianBlur", parameters: [kCIInputRadiusKey: 5])
    return context.createCGImage(tint, from: CGRect(x: 0, y: 0, width: 24, height: 24))
  }
}

private extension LiveLook {
  func apply(to source: CIImage) -> CIImage {
    switch self {
    case .original: return source
    case .clear:
      return source.clampedToExtent()
        .applyingFilter("CISharpenLuminance", parameters: [kCIInputSharpnessKey: 0.34])
        .cropped(to: source.extent)
        .applyingFilter("CIColorControls", parameters: [
          kCIInputContrastKey: 1.045, kCIInputSaturationKey: 1.12, kCIInputBrightnessKey: 0.02])
    case .warm:
      return source.applyingFilter("CIColorMatrix", parameters: [
        "inputRVector": CIVector(x: 1.13, y: 0, z: 0, w: 0),
        "inputGVector": CIVector(x: 0, y: 1.03, z: 0, w: 0),
        "inputBVector": CIVector(x: 0, y: 0, z: 0.87, w: 0)])
    case .soft:
      return source.applyingFilter("CIColorControls", parameters: [
        kCIInputContrastKey: 0.94, kCIInputSaturationKey: 0.9, kCIInputBrightnessKey: 0.012])
    }
  }
}
#else
import AVKit

struct LiveVideoSurface: View {
  let player: AVPlayer
  let fill: Bool
  let look: LiveLook
  var body: some View { VideoPlayer(player: player).allowsHitTesting(false) }
}
#endif
