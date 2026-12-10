import AVFoundation
import CryptoKit
import Foundation
import os

// Keep one complete public opening film across launches. The live catalogue still selects the URL.
enum OpeningClips {
  private static let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("PublicOpeningFilm", isDirectory: true)
  private static let writer = DispatchQueue(label: "org.growinghome.opening-clip", qos: .utility)
  private static let wanted = OSAllocatedUnfairLock<URL?>(initialState: nil)
  private static func eligible(_ url: URL) -> Bool {
    TrialClipStream.supports(url) && url.absoluteString == "https://petgrowing.com/app/v1/assets/" + url.lastPathComponent
  }
  static func select(_ url: URL?) {
    wanted.withLock { $0 = url.flatMap { eligible($0) ? $0 : nil } }
  }
  static func isSelected(_ url: URL) -> Bool { wanted.withLock { $0 == url } }
  static func localCopy(_ url: URL) -> URL? {
    guard eligible(url) else { return nil }
    if let bundled = Bundle.main.url(forResource: url.deletingPathExtension().lastPathComponent, withExtension: "mp4") {
      return bundled
    }
    let file = directory.appendingPathComponent(url.lastPathComponent)
    return FileManager.default.fileExists(atPath: file.path) ? file : nil
  }
  static func retain(_ data: Data, for url: URL) {
    guard wanted.withLock({ $0 == url }) else { return }
    writer.async {
      let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard url.lastPathComponent == "asset-" + digest + ".mp4", wanted.withLock({ $0 == url }) else { return }
      do {
        let files = FileManager.default
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        let target = directory.appendingPathComponent(url.lastPathComponent)
        try data.write(to: target, options: .atomic)
        for entry in try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        where entry.lastPathComponent != target.lastPathComponent { try? files.removeItem(at: entry) }
      } catch { /* Purgeable cache; streaming remains available. */ }
    }
  }
}

/// Published short MP4s have a content-addressed name and a 7 MiB upload limit.
/// A single progressive GET serves AVFoundation's header, seek and sample requests.
/// Keep the bytes in this feed session only. A range can be served before the GET ends.
final class TrialClipStream: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate, @unchecked Sendable {
  static let limit = 7 * 1024 * 1024
  let url: URL
  private let completedTransfer: @Sendable (URL) -> Void
  private let queue = DispatchQueue(label: "org.growinghome.short-clip", qos: .userInitiated)
  private var session: URLSession?
  private var transfer: URLSessionDataTask?
  private let download = OSAllocatedUnfairLock(initialState: (start: 0.0, last: 0.0, bytes: 0, total: 0))

  // Include connection setup in the observed goodput and expire estimates from idle sessions.
  var recentThroughput: (time: TimeInterval, bytesPerSecond: Double)? {
    download.withLock { sample in
      let elapsed = sample.last - sample.start
      guard sample.start > 0, elapsed >= 0.20, sample.bytes >= 64 * 1024,
        ProcessInfo.processInfo.systemUptime - sample.last < 30 else { return nil }
      return (sample.last, Double(sample.bytes) / elapsed)
    }
  }

  var estimatedSecondsRemaining: Double? {
    download.withLock { sample in
      guard sample.start > 0, sample.bytes > 0, sample.total >= sample.bytes else { return nil }
      let elapsed = ProcessInfo.processInfo.systemUptime - sample.start
      guard elapsed >= 0.25 else { return nil }
      return elapsed * Double(sample.total - sample.bytes) / Double(sample.bytes)
    }
  }

  var nearlyComplete: Bool {
    download.withLock { sample in
      let remaining = sample.total - sample.bytes
      return sample.total > 0 && remaining >= 0 && remaining <= 256 * 1024 &&
        sample.bytes >= sample.total * 9 / 10
    }
  }

  private var priority = URLSessionTask.highPriority

  func setPrefetch(_ prefetch: Bool) {
    queue.async {
      self.priority = prefetch ? URLSessionTask.lowPriority : URLSessionTask.highPriority
      self.transfer?.priority = self.priority
    }
  }

  private var bytes = Data()
  private let completed = OSAllocatedUnfairLock(initialState: false)
  var hasAllBytes: Bool { completed.withLock { $0 } }
  private var length: Int?
  private var failure: Error?
  private var requests: [AVAssetResourceLoadingRequest] = []

  init(url: URL, completedTransfer: @escaping @Sendable (URL) -> Void) {
    self.url = url
    self.completedTransfer = completedTransfer
  }

  static func supports(_ url: URL) -> Bool {
    (url.scheme == "https" || url.scheme == "http")
      && url.lastPathComponent.wholeMatch(of: #/asset-[a-f0-9]{64}\.mp4/#) != nil
  }

  func item() -> AVPlayerItem {
    var parts = URLComponents(url: url, resolvingAgainstBaseURL: true)!
    parts.scheme = "ghclip-" + parts.scheme!
    let asset = AVURLAsset(url: parts.url!)
    asset.resourceLoader.setDelegate(self, queue: queue)
    return AVPlayerItem(asset: asset)
  }

  static func matches(_ item: AVPlayerItem, _ url: URL) -> Bool {
    guard let asset = item.asset as? AVURLAsset else { return false }
    if asset.url == url { return true }
    if asset.url.isFileURL && !url.isFileURL { return asset.url.lastPathComponent == url.lastPathComponent && TrialClipStream.supports(url) }
    guard var parts = URLComponents(url: asset.url, resolvingAgainstBaseURL: true),
      let scheme = parts.scheme, scheme.hasPrefix("ghclip-") else { return false }
    parts.scheme = String(scheme.dropFirst("ghclip-".count))
    return parts.url == url
  }

  #if DEBUG
    var progress: (bytes: Int, complete: Bool) {
      (download.withLock { $0.bytes }, hasAllBytes)
    }
  #endif

  func invalidate() {
    queue.async {
      self.fail(URLError(.cancelled))
      self.bytes = Data()
      self.session?.invalidateAndCancel()
      self.session = nil
    }
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
    shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
    if let failure {
      request.finishLoading(with: failure)
      return true
    }
    requests.append(request)
    if session == nil && length == nil {
      let config = URLSessionConfiguration.ephemeral
      config.urlCache = nil
      config.timeoutIntervalForRequest = 15
      config.timeoutIntervalForResource = 45
      let callbacks = OperationQueue()
      callbacks.maxConcurrentOperationCount = 1
      callbacks.underlyingQueue = queue
      let transport = URLSession(configuration: config, delegate: self, delegateQueue: callbacks)
      session = transport
      let task = transport.dataTask(with: url)
      task.priority = priority
      transfer = task
      download.withLock { $0.start = ProcessInfo.processInfo.systemUptime }
      task.resume()
    }
    serve()
    return true
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
    requests.removeAll { $0 === request }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    let size = response.expectedContentLength
    guard failure == nil, (response as? HTTPURLResponse)?.statusCode == 200,
      (size == -1 || size > 0), size <= Self.limit else {
      fail(URLError(.badServerResponse))
      completionHandler(.cancel)
      return
    }
    length = size > 0 ? Int(size) : nil
    completionHandler(.allow)
    serve()
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard failure == nil else { return }
    guard bytes.count + data.count <= (length ?? Self.limit) else {
      fail(URLError(.dataLengthExceedsMaximum))
      dataTask.cancel()
      return
    }
    bytes.append(data)
    download.withLock {
      $0.bytes = bytes.count
      $0.total = length ?? 0
      $0.last = ProcessInfo.processInfo.systemUptime
    }
    serve()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error { fail(error) }
    else if bytes.isEmpty || (length != nil && bytes.count != length) {
      fail(URLError(.networkConnectionLost))
    } else if length == nil && failure == nil {
      length = bytes.count
      serve()
    }
    if failure == nil {
      completed.withLock { $0 = true }
      OpeningClips.retain(bytes, for: url)
      completedTransfer(url)
    }
    transfer = nil
    session.finishTasksAndInvalidate()
    self.session = nil
  }

  private func fail(_ error: Error) {
    failure = error
    for request in requests { request.finishLoading(with: error) }
    requests.removeAll()
  }

  private func serve() {
    guard let length else { return }
    requests.removeAll { request in
      if let info = request.contentInformationRequest {
        info.contentType = AVFileType.mp4.rawValue
        info.contentLength = Int64(length)
        info.isByteRangeAccessSupported = true
      }
      if let read = request.dataRequest {
        let offset = Int(read.currentOffset)
        let end = read.requestsAllDataToEndOfResource ? length : min(length, Int(read.requestedOffset) + read.requestedLength)
        let available = min(end, bytes.count)
        if offset < available { read.respond(with: bytes.subdata(in: offset..<available)) }
        if read.currentOffset < Int64(end) { return false }
      }
      request.finishLoading()
      return true
    }
  }
}
