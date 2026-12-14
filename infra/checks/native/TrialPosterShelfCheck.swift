import Combine
import Foundation

/// Exercise cache keys, promotion on swipe, cancellation and memory-pressure eviction without a device.
@main struct TrialPosterShelfCheck {
  @MainActor static func main() async throws {
    let shelf = TrialPosterShelf<NSString>()
    let a = URL(string: "https://example.invalid/a.jpg")!
    let b = URL(string: "https://example.invalid/b.jpg")!
    let c = URL(string: "https://example.invalid/c.jpg")!
    var calls: [URL: Int] = [:]
    func request(_ key: URL, delay: Int = 0) -> TrialPosterShelf<NSString>.Request {
      .init(url: key) {
        calls[key, default: 0] += 1
        if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
        return (key.lastPathComponent as NSString, 400)
      }
    }
    func wait(_ condition: () -> Bool) async throws {
      for _ in 0..<100 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
      }
      throw NSError(domain: "TrialPosterShelfCheck", code: 1)
    }
    shelf.update([request(a, delay: 40), request(b, delay: 40), request(c)])
    try await wait { calls.count == 2 }
    shelf.update([request(b), request(a)])
    try await wait { shelf.image(a) != nil && shelf.image(b) != nil }
    precondition(calls == [a: 1, b: 1], "swiping should reuse pending requests")
    shelf.update([request(b), request(c, delay: 70)])
    try await wait { calls[c] == 1 }
    shelf.trim(keeping: b)
    shelf.update([request(b)])
    try await Task.sleep(for: .milliseconds(100))
    precondition(shelf.image(a) == nil && shelf.image(c) == nil, "cancelled work must not reappear")
    precondition(shelf.image(b) == "b.jpg" && calls[b] == 1, "keep the visible decoded cover")
    shelf.update([request(a), request(b)])
    try await wait { shelf.image(a) != nil }
    precondition(calls[a] == 2 && calls[b] == 1)
    shelf.update([.init(url: c) { ("oversize", 64 << 20) }])
    try await Task.sleep(for: .milliseconds(50))
    precondition(shelf.image(c) == nil)
    precondition(shelf.failed.contains(c))
    shelf.trim(keeping: nil)
    calls.removeAll()
    shelf.update([request(a, delay: 80), request(b, delay: 80)], afterVisible: request(c))
    try await wait { calls.count == 2 }
    precondition(calls[c] == nil)
    try await wait { shelf.image(c) != nil }
    shelf.update([request(c), request(b)], afterVisible: request(a))
    try await Task.sleep(for: .milliseconds(30))
    precondition(calls == [a: 1, b: 1, c: 1])
    print("PASS · two covers at most, reuse while swiping, cancellation, size limit and memory pressure")

    shelf.trim(keeping: nil)
    let visible = shelf.signal(for: a), other = shelf.signal(for: b)
    var visibleUpdates = 0, otherUpdates = 0
    let firstObserver = visible.objectWillChange.sink { visibleUpdates += 1 }
    let otherObserver = other.objectWillChange.sink { otherUpdates += 1 }
    defer { firstObserver.cancel(); otherObserver.cancel() }
    shelf.update([request(a), request(c)])
    try await wait { shelf.image(a) != nil && shelf.image(c) != nil }
    precondition(visibleUpdates == 1 && otherUpdates == 0, "invalidate only matching cover views")
    shelf.trim(keeping: a)
    precondition(visibleUpdates == 2 && otherUpdates == 1, "pressure refreshes retained views")

    // Model a synchronous ImageIO operation that cannot stop mid-decode.
    var decodes: [URL: CheckedContinuation<Void, Never>] = [:]
    func slowDecode(_ key: URL) -> TrialPosterShelf<NSString>.Request {
      .init(url: key) {
        await withCheckedContinuation { decodes[key] = $0 }
        return (key.lastPathComponent as NSString, 400)
      }
    }
    shelf.trim(keeping: nil)
    shelf.update([slowDecode(a), slowDecode(b)])
    try await wait { decodes.count == 2 }
    shelf.update([slowDecode(c)])
    try await Task.sleep(for: .milliseconds(20))
    precondition(decodes[c] == nil, "cancelled decoders still occupy their slots")
    decodes.removeValue(forKey: a)?.resume()
    try await wait { decodes[c] != nil }
    decodes.removeValue(forKey: b)?.resume()
    decodes.removeValue(forKey: c)?.resume()
    try await wait { shelf.image(c) != nil }
    precondition(shelf.image(a) == nil && shelf.image(b) == nil)

    let pool = TrialPosterPool<String>(concurrency: 1, maxBytes: 128, count: 2)
    var gate: CheckedContinuation<Void, Never>?
    let held = Task {
      await pool.value(a) {
        await withCheckedContinuation { gate = $0 }
        return ("kept", 8)
      }
    }
    try await wait { gate != nil }
    var joined = false, queued = false
    let duplicate = Task {
      joined = true
      return await pool.value(a) { preconditionFailure("a URL in flight must be shared") }
    }
    let recycled = Task {
      queued = true
      return await pool.value(b) { preconditionFailure("cancelled queued work should never start") }
    }
    try await wait { joined && queued }
    duplicate.cancel()
    recycled.cancel()
    let joinedResult = await duplicate.value, queuedResult = await recycled.value
    precondition(joinedResult == nil && queuedResult == nil)
    gate?.resume()
    let kept = await held.value
    precondition(kept == "kept" && pool.cached(a) == "kept")
    let oversize = await pool.value(c) { ("uncached", 129) }
    precondition(oversize == "uncached" && pool.cached(c) == nil)
    var started = false, cancelled = false
    let last = Task {
      await pool.value(b) {
        started = true
        do { try await Task.sleep(for: .seconds(10)) } catch { cancelled = true }
        return ("late", 8)
      }
    }
    try await wait { started }
    last.cancel()
    try await wait { cancelled }
    let late = await last.value
    let replacement = await pool.value(b) { ("fresh", 8) }
    precondition(late == nil && replacement == "fresh" && pool.cached(b) == "fresh")
    print("PASS · URL-scoped invalidation, bounded queue, last-consumer cancellation and replacement")

    let source = TrialPosterSource()
    let jpeg = try Data(contentsOf: URL(fileURLWithPath: "apps/ios/GrowingHome/BloomPoster.jpg"))
    var fetches = 0
    func fetch() async -> Data? {
      fetches += 1
      try? await Task.sleep(for: .milliseconds(30))
      return jpeg
    }
    let cover = Task { await source.image(a, maxPixelSize: 1280, load: fetch) }
    let tile = await source.image(a, maxPixelSize: 580, load: fetch)
    let large = await cover.value
    precondition(large?.height == 1280 && tile?.height == 580 && fetches == 1)
    let replay = await source.image(a, maxPixelSize: 1280, load: fetch)
    precondition(replay?.height == 1280 && fetches == 1)
    source.trim()
    let corrupt = await source.image(a, maxPixelSize: 1280) { Data([0, 1]) }
    let recovered = await source.image(a, maxPixelSize: 1280, load: fetch)
    precondition(corrupt == nil && recovered?.height == 1280 && fetches == 2)
    print("PASS · 1280px cover + 580px tile share one \(jpeg.count)-byte JPEG fetch, trim and corruption retry")
  }
}
