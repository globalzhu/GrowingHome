import Combine
import Foundation

/// Decoded public covers are keyed by immutable asset URL. Only the visible and next cover may load.
@MainActor final class TrialPosterShelf<Bitmap: AnyObject>: ObservableObject {
  struct Request {
    let url: URL
    let load: @MainActor () async -> (Bitmap, Int)?
  }
  private final class Entry {
    let bitmap: Bitmap
    let bytes: Int
    init(_ bitmap: Bitmap, _ bytes: Int) { self.bitmap = bitmap; self.bytes = bytes }
  }
  private let cache = NSCache<NSURL, Entry>()
  private var active: [URL: (id: UUID, task: Task<Void, Never>)] = [:]

  init() {
    cache.countLimit = 4
    cache.totalCostLimit = 12 * 1024 * 1024
  }
  func image(_ url: URL?) -> Bitmap? {
    guard let url else { return nil }
    return cache.object(forKey: url as NSURL)?.bitmap
  }
  func update(_ requests: [Request]) {
    let plan = requests.prefix(2)
    let wanted = Set(plan.map(\.url))
    for url in Array(active.keys) where !wanted.contains(url) {
      active.removeValue(forKey: url)?.task.cancel()
    }
    for request in plan {
      let url = request.url
      guard image(url) == nil, active[url] == nil else { continue }
      let id = UUID()
      let task = Task { [weak self] in
        let result = await request.load()
        guard let self, !Task.isCancelled, self.active[url]?.id == id else { return }
        self.active.removeValue(forKey: url)
        guard let (bitmap, cost) = result, cost > 0, cost <= self.cache.totalCostLimit else { return }
        self.cache.setObject(Entry(bitmap, cost), forKey: url as NSURL, cost: cost)
        self.objectWillChange.send()
      }
      active[url] = (id, task)
    }
  }
  func trim(keeping url: URL?) {
    for key in Array(active.keys) where key != url { active.removeValue(forKey: key)?.task.cancel() }
    let visible = url.flatMap { cache.object(forKey: $0 as NSURL) }
    cache.removeAllObjects()
    if let url, let visible { cache.setObject(visible, forKey: url as NSURL, cost: visible.bytes) }
    objectWillChange.send()
  }
}
