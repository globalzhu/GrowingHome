import ImageIO
import UIKit

enum TrialPoster {
  static func decode(_ data: Data, maxPixelSize: Int = 1280) -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    else { return nil }
    return UIImage(cgImage: image)
  }
}

import SwiftUI

/// Observing the cache here avoids rebuilding the feed and action buttons when a cover arrives.
struct TrialPosterPhoto<Placeholder: View>: View {
  @ObservedObject var shelf: TrialPosterShelf<UIImage>
  let url: URL?
  var mode: ContentMode = .fill
  @ViewBuilder let placeholder: () -> Placeholder

  var body: some View {
    if let bitmap = shelf.image(url) {
      Image(uiImage: bitmap).resizable().aspectRatio(contentMode: mode)
    } else {
      placeholder()
    }
  }
}
