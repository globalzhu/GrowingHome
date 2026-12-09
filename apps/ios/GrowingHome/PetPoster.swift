import ImageIO
import UIKit

enum TrialPoster {
  static func decode(_ data: Data) -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: 1280,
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
  @ViewBuilder let placeholder: () -> Placeholder

  var body: some View {
    if let bitmap = shelf.image(url) {
      Image(uiImage: bitmap).resizable().scaledToFill()
    } else {
      placeholder()
    }
  }
}
