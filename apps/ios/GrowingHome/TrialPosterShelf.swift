import Combine
import Foundation

/// Decoded public covers are keyed by immutable asset URL. At most two images decode concurrently.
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

  // Keep the visible bitmap alive if speculative images trigger NSCache eviction.
  private var displayedURL: URL?
  private var displayedEntry: Entry?
  private var queue: [Request] = []
  private(set) var failed = Set<URL>()

  init() {
    cache.countLimit = 4
    cache.totalCostLimit = 12 * 1024 * 1024
  }
  func image(_ url: URL?) -> Bitmap? {
    guard let url else { return nil }
    if url == displayedURL, let displayedEntry { return displayedEntry.bitmap }
    return cache.object(forKey: url as NSURL)?.bitmap
  }
  func update(_ requests: [Request], afterVisible: Request? = nil) {
    let first = requests.first?.url
    if first != displayedURL {
      displayedEntry = first.flatMap { cache.object(forKey: $0 as NSURL) }
      displayedURL = first
    }
    var plan = Array(requests.prefix(2))
    if let afterVisible { plan.append(afterVisible) }
    let wanted = Set(plan.map(\.url))
    for url in Array(active.keys) where !wanted.contains(url) {
      active.removeValue(forKey: url)?.task.cancel()
    }
    failed.formIntersection(wanted)
    queue = plan
    startPending()
  }

  private func startPending() {
    while active.count < 2 && !queue.isEmpty {
      let request = queue.removeFirst()
      let url = request.url
      guard image(url) == nil, active[url] == nil else { continue }
      let id = UUID()
      let task = Task { [weak self] in
        let result = await request.load()
        guard let self, !Task.isCancelled, self.active[url]?.id == id else { return }
        self.active.removeValue(forKey: url)
        defer { self.startPending() }
        guard let (bitmap, cost) = result, cost > 0, cost <= self.cache.totalCostLimit else {
          self.failed.insert(url)
          self.objectWillChange.send()
          return
        }
        self.failed.remove(url)
        let entry = Entry(bitmap, cost)
        if self.displayedURL == url { self.displayedEntry = entry }
        self.cache.setObject(entry, forKey: url as NSURL, cost: cost)
        self.objectWillChange.send()
      }
      active[url] = (id, task)
    }
  }
  func trim(keeping url: URL?) {
    queue.removeAll()
    failed.removeAll()
    for key in Array(active.keys) where key != url { active.removeValue(forKey: key)?.task.cancel() }
    let visible = url == displayedURL ? displayedEntry : url.flatMap { cache.object(forKey: $0 as NSURL) }
    displayedURL = url
    displayedEntry = visible
    cache.removeAllObjects()
    if let url, let visible { cache.setObject(visible, forKey: url as NSURL, cost: visible.bytes) }
    objectWillChange.send()
  }
}
