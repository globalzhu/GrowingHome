import Combine
import Foundation

/// Decoded public covers are keyed by immutable asset URL. At most two images decode concurrently.
@MainActor final class TrialPosterShelf<Bitmap: AnyObject> {
  // A prefetch completing should only invalidate views displaying that URL,
  // not the TabView and every other album page. The views own their signals.
  final class Signal: ObservableObject {
    let objectWillChange = ObservableObjectPublisher()
  }
  private let signals = NSMapTable<NSURL, Signal>.strongToWeakObjects()

  func signal(for url: URL) -> Signal {
    if let signal = signals.object(forKey: url as NSURL) { return signal }
    let signal = Signal()
    signals.setObject(signal, forKey: url as NSURL)
    return signal
  }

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
  // A cancelled ImageIO call can still be running after its URL leaves the plan.
  private var running = 0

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
    var seen = Set(active.keys)
    queue = plan.filter { seen.insert($0.url).inserted }
    startPending()
  }

  private func startPending() {
    while running < 2 && !queue.isEmpty {
      let request = queue.removeFirst()
      let url = request.url
      guard image(url) == nil, active[url] == nil else { continue }
      let id = UUID()
      running += 1
      let task = Task { [weak self] in
        let result = Task.isCancelled ? nil : await request.load()
        guard let self else { return }
        self.running -= 1
        defer { self.startPending() }
        guard !Task.isCancelled, self.active[url]?.id == id else { return }
        self.active.removeValue(forKey: url)
        defer { self.signals.object(forKey: url as NSURL)?.objectWillChange.send() }
        guard let (bitmap, cost) = result, cost > 0, cost <= self.cache.totalCostLimit else {
          self.failed.insert(url)
          return
        }
        self.failed.remove(url)
        let entry = Entry(bitmap, cost)
        if self.displayedURL == url { self.displayedEntry = entry }
        self.cache.setObject(entry, forKey: url as NSURL, cost: cost)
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
    for case let signal as Signal in signals.objectEnumerator()?.allObjects ?? [] {
      signal.objectWillChange.send()
    }
  }
}

/// URL-keyed work shared by visible views. Cancelling a recycled tile must not
/// cancel a download still needed by a fullscreen cover (or another tile).
@MainActor final class TrialPosterPool<Value> {
  typealias Load = @MainActor () async -> (Value, Int)?

  private final class Entry {
    let value: Value
    init(_ value: Value) { self.value = value }
  }
  private final class Job {
    let load: Load
    var waiters: [UUID: CheckedContinuation<Value?, Never>] = [:]
    var task: Task<Void, Never>?
    var cacheable = true
    init(load: @escaping Load) { self.load = load }
  }

  private let cache = NSCache<NSURL, Entry>()
  private let concurrency: Int
  private var jobs: [URL: Job] = [:]
  private var queue: [URL] = []
  private var running = 0

  init(concurrency: Int, maxBytes: Int, count: Int) {
    self.concurrency = concurrency
    cache.totalCostLimit = maxBytes
    cache.countLimit = count
  }

  func cached(_ url: URL) -> Value? { cache.object(forKey: url as NSURL)?.value }
  func discard(_ url: URL) { cache.removeObject(forKey: url as NSURL) }
  func trim() {
    cache.removeAllObjects()
    for job in jobs.values { job.cacheable = false }
  }

  func value(_ url: URL, load: @escaping Load) async -> Value? {
    guard !Task.isCancelled else { return nil }
    if let value = cached(url) { return value }
    let id = UUID()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { waiter in
        if let job = jobs[url] {
          job.waiters[id] = waiter
        } else {
          let job = Job(load: load)
          job.waiters[id] = waiter
          jobs[url] = job
          queue.append(url)
          startPending()
        }
      }
    } onCancel: {
      Task { @MainActor in self.cancel(url, id: id) }
    }
  }

  private func cancel(_ url: URL, id: UUID) {
    guard let job = jobs[url], let waiter = job.waiters.removeValue(forKey: id) else { return }
    waiter.resume(returning: nil)
    if job.waiters.isEmpty {
      jobs[url] = nil
      if let task = job.task { task.cancel() }
      else { queue.removeAll { $0 == url } }
    }
  }

  private func startPending() {
    while running < concurrency, !queue.isEmpty {
      let url = queue.removeFirst()
      guard let job = jobs[url] else { continue }
      running += 1
      job.task = Task {
        let result = Task.isCancelled ? nil : await job.load()
        // Keep a cancelled decode's slot until ImageIO actually returns.
        running -= 1
        job.task = nil
        defer { startPending() }
        guard jobs[url] === job else { return }
        jobs[url] = nil
        if let (value, bytes) = result, job.cacheable, bytes > 0, bytes <= cache.totalCostLimit {
          cache.setObject(Entry(value), forKey: url as NSURL, cost: bytes)
        }
        for waiter in job.waiters.values { waiter.resume(returning: result?.0) }
      }
    }
  }
}
