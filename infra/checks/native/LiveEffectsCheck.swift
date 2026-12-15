// macOS: swiftc -target "$(uname -m)-apple-macos15.0" apps/ios/GrowingHome/LiveVideoSurface.swift \
//   infra/checks/native/LiveEffectsCheck.swift -o /tmp/live-effects-check && /tmp/live-effects-check
import CoreImage
import Foundation

@main struct LiveEffectsCheck {
  static func main() {
    let screen = CGRect(x: 0, y: 0, width: 375, height: 812)
    let source = CGSize(width: 2304, height: 1296)
    let full = LiveViewport(source: source, bounds: screen, fill: false)
    let small = full.drawableSize(scale: 3)
    precondition(small == CGSize(width: 1125, height: 633))
    for zoom in [1.5, 2, 3, 6] {
      let centered = LiveViewport(source: source, bounds: screen, fill: false, fitZoom: zoom)
      let shifted = LiveViewport(source: source, bounds: screen, fill: false, horizontalFocus: 1,
                                 fitZoom: zoom, verticalFocus: 0)
      let draw = centered.drawableSize(scale: 3)
      precondition(draw == shifted.drawableSize(scale: 3))
      precondition(draw.width <= centered.crop.width && draw.height <= centered.crop.height)
      if zoom >= 3 { precondition(draw == centered.crop.size) }
    }

    // Use a deterministic magenta-grey swatch in linear light.
    let colors = CGColorSpace(name: CGColorSpace.linearSRGB)!
    let context = CIContext(options: [.useSoftwareRenderer: true, .workingColorSpace: colors])
    let sample = CIImage(color: CIColor(red: 0.62, green: 0.48, blue: 0.58))
      .cropped(to: CGRect(x: 0, y: 0, width: 16, height: 16))
    func value(_ look: LiveLook, amount: Double = 1) -> [Float] {
      let output = look.apply(to: sample, strength: amount)
      precondition(output.extent == sample.extent)
      var pixel = [Float](repeating: 0, count: 4)
      context.render(output, toBitmap: &pixel, rowBytes: 16,
                     bounds: CGRect(x: 6, y: 6, width: 1, height: 1), format: .RGBAf, colorSpace: colors)
      precondition(pixel[3] == 1 && pixel.allSatisfy(\.isFinite))
      return pixel
    }
    let plain = value(.original)
    for look in LiveLook.allCases where look != .original {
      precondition(value(look, amount: 0) == plain && value(look, amount: -1) == plain)
      precondition(value(look) == value(look, amount: 2))
      precondition(value(look) != plain && value(look, amount: 0.5) != value(look))
    }
    let pink = value(.neutral)
    precondition(pink[0] < plain[0] && pink[1] > plain[1] && pink[2] < plain[2])
    precondition(value(.warm)[0] > plain[0] && value(.aqua)[2] > plain[2])
    let night = value(.night)
    precondition(night[1] > plain[1] && abs(night[0] - night[1]) < 0.002 && abs(night[1] - night[2]) < 0.002)
    print("Live effects verified across \(LiveLook.allCases.count) styles and 2K viewport scales")
  }
}
