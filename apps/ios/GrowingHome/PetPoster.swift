import Foundation
import ImageIO

/// Public asset URLs include the content hash and origin. Share compressed
/// bytes across the two decode sizes, never a thumbnail as a full cover.
@MainActor final class TrialPosterSource {
  private let sources = TrialPosterPool<Data>(concurrency: 4, maxBytes: 4 << 20, count: 16)

  func trim() { sources.trim() }

  func image(_ url: URL, maxPixelSize: Int, load: @escaping @MainActor () async -> Data?) async -> CGImage? {
    let data = await sources.value(url) {
      guard let bytes = await load(), !bytes.isEmpty else { return nil }
      return (bytes, bytes.count)
    }
    guard let data, !Task.isCancelled else { return nil }
    let decode = Task.detached(priority: .utility) {
      Task.isCancelled ? nil : TrialPosterSource.decode(data, maxPixelSize: maxPixelSize)
    }
    let image = await withTaskCancellationHandler { await decode.value } onCancel: { decode.cancel() }
    guard !Task.isCancelled else { return nil }
    guard let image else {
      sources.discard(url) // A retry after an invalid response must fetch again.
      return nil
    }
    return image
  }

  nonisolated private static func decode(_ data: Data, maxPixelSize: Int) -> CGImage? {
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
  }
}

#if canImport(UIKit)
import SwiftUI
import UIKit

@MainActor enum TrialPoster {
  private static let sources = TrialPosterSource()
  private static let thumbnails = TrialPosterPool<UIImage>(concurrency: 2, maxBytes: 12 << 20, count: 48)

  static func trim() {
    sources.trim()
    thumbnails.trim()
  }

  static func cachedThumbnail(_ url: URL) -> UIImage? { thumbnails.cached(url) }
  static func thumbnail(_ page: TrialPage, url: URL) async -> UIImage? {
    await thumbnails.value(url) { await image(page, url: url, maxPixelSize: 580) }
  }

  static func image(_ page: TrialPage, url: URL, maxPixelSize: Int = 1280) async -> (UIImage, Int)? {
    let cg = await sources.image(url, maxPixelSize: maxPixelSize) {
      if url.isFileURL {
        return await Task.detached(priority: .utility) { try? Data(contentsOf: url) }.value
      }
      return try? await PetService.shared.poster(page)
    }
    guard let cg else { return nil }
    return (UIImage(cgImage: cg), cg.bytesPerRow * cg.height)
  }
}

struct TrialPosterPhoto<Content: View>: View {
  private let shelf: TrialPosterShelf<UIImage>
  private let url: URL
  private let content: (UIImage?) -> Content
  @ObservedObject private var signal: TrialPosterShelf<UIImage>.Signal

  init(shelf: TrialPosterShelf<UIImage>, url: URL, @ViewBuilder content: @escaping (UIImage?) -> Content) {
    self.shelf = shelf
    self.url = url
    self.content = content
    self.signal = shelf.signal(for: url)
  }
  var body: some View { content(shelf.image(url)) }
}
#endif
