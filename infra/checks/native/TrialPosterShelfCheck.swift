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
  }
}
