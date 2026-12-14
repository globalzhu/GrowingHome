import AVFoundation
import SwiftUI

enum LiveLook: String, CaseIterable, Identifiable {
  case original = "原画", clear = "清透", warm = "暖阳", soft = "柔光"
  var id: String { rawValue }
}

/// Match AVPlayerLayer's centered framing. Round the crop outwards so the
/// visible pixels stay at their original scale even for fractional bounds.
struct LiveViewport: Equatable {
  let source: CGSize
  let crop: CGRect
  let frame: CGRect

  init(source: CGSize, bounds: CGRect, fill: Bool) {
    self.source = source
    let x = bounds.width / source.width, y = bounds.height / source.height
    let scale = fill ? max(x, y) : min(x, y)
    let dx = fill ? max(0, floor((source.width - bounds.width / scale) / 2)) : 0
    let dy = fill ? max(0, floor((source.height - bounds.height / scale) / 2)) : 0
    crop = CGRect(origin: .zero, size: source).insetBy(dx: dx, dy: dy)
    let width = crop.width * scale, height = crop.height * scale
    frame = CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
  }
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
    // Typing and chat updates must not reconfigure the player or its layers.
    let gravity: AVLayerVideoGravity = fill ? .resizeAspectFill : .resizeAspect
    guard native.player !== player || self.look != look || native.videoGravity != gravity else { return }
    if native.player !== player {
      detach()
      native.player = player
      observation = player?.observe(\.currentItem, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.synchronize() }
      }
      playback = player?.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in self?.updateDisplayLink() }
      }
    }
    if native.videoGravity != gravity {
      native.videoGravity = gravity
      setNeedsLayout()
    }
    self.look = look
    synchronize()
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
    if let overlay, let viewport, !bounds.isEmpty {
      let placement = LiveViewport(source: viewport.source, bounds: bounds, fill: native.videoGravity == .resizeAspectFill)
      if placement.crop == viewport.crop { overlay.frame = placement.frame }
      else { revealEnhanced(false) }
      self.viewport = placement
    }
    CATransaction.commit()
  }

  private func synchronize() {
    let process = ProcessInfo.processInfo
    guard window != nil, look != .original, !process.isLowPowerModeEnabled,
          process.thermalState != .serious, process.thermalState != .critical,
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
    display.preferredFramesPerSecond = 30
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
    let rate = link.timestamp - lastFrame > 2 ? 4 : 30
    if link.preferredFramesPerSecond != rate { link.preferredFramesPerSecond = rate }
    guard !rendering else { return }
    let time = output.itemTime(forHostTime: link.targetTimestamp)
    guard time.isNumeric, output.hasNewPixelBuffer(forItemTime: time),
          let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) else { return }
    let size = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
    guard size.width > 0, size.height > 0 else { return }
    if viewport?.source != size {
      viewport = LiveViewport(source: size, bounds: bounds, fill: native.videoGravity == .resizeAspectFill)
      setNeedsLayout()
    }
    guard let viewport else { return }
    if overlay?.drawableSize != viewport.crop.size {
      overlay?.removeFromSuperlayer()
      accessibilityIdentifier = nil
      let metal = CAMetalLayer()
      metal.device = gpu.queue.device
      metal.framebufferOnly = false
      metal.drawableSize = viewport.crop.size
      metal.frame = viewport.frame
      metal.isHidden = true
      metal.colorspace = gpu.colors
      layer.addSublayer(metal)
      overlay = metal
    }
    guard let overlay else { return }
    let requested = look, timestamp = link.timestamp
    // Tint unused space on a wide camera without decoding a second stream.
    let tint = native.videoGravity == .resizeAspect && size.width > size.height
      && bounds.height > bounds.width && timestamp - lastAmbient > 2
    if tint { lastAmbient = timestamp }
    rendering = true
    gpu.render(buffer, crop: viewport.crop, look: requested, to: overlay, tint: tint) { [weak self, weak overlay] success, wash in
      guard let self, let overlay, self.overlay === overlay else { return }
      self.rendering = false
      let fresh = success && self.look == requested && self.viewport == viewport && self.item === self.native.player?.currentItem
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
  // Initial Metal and Core Image setup must not delay native playback.
  static let shared = Task.detached(priority: .userInitiated) { LiveGPU() }
  let queue: MTLCommandQueue
  let colors = CGColorSpace(name: CGColorSpace.sRGB)
  private let context: CIContext
  private let worker = DispatchQueue(label: "LiveVideoSurface.render", qos: .userInitiated)

  // Retain one read-only decoded frame until encoding. Only nextDrawable()
  // runs on the worker, layer configuration and layout stay on main.
  private struct Frame: @unchecked Sendable {
    let pixels: CVPixelBuffer
    let layer: CAMetalLayer
  }

  private init?() {
    guard let queue = MTLCreateSystemDefaultDevice()?.makeCommandQueue() else { return nil }
    self.queue = queue
    context = CIContext(mtlCommandQueue: queue, options: [.cacheIntermediates: false])
  }

  func render(_ buffer: CVPixelBuffer, crop: CGRect, look: LiveLook, to layer: CAMetalLayer, tint: Bool,
              finished: @escaping @MainActor @Sendable (Bool, CGImage?) -> Void) {
    worker.async { [self, frame = Frame(pixels: buffer, layer: layer)] in
      guard let drawable = frame.layer.nextDrawable(), let command = queue.makeCommandBuffer() else {
        DispatchQueue.main.async { finished(false, nil) }
        return
      }
      let source = CIImage(cvPixelBuffer: frame.pixels)
      let destination = CIRenderDestination(mtlTexture: drawable.texture, commandBuffer: command)
      destination.colorSpace = colors
      destination.isFlipped = true
      do {
        // Limit the requested output region after filtering, preserving the
        // neighbors needed by the sharpen kernel at the visible edges.
        try context.startTask(toRender: look.apply(to: source), from: crop, to: destination, at: .zero)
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
