import AVFoundation
import Foundation
import os

/// Published short MP4s have a content-addressed name and a 7 MiB upload limit.
/// A single progressive GET serves AVFoundation's header, seek and sample requests.
/// Keep the bytes in this feed session only. A range can be served before the GET ends.
final class TrialClipStream: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate, @unchecked Sendable {
  static let limit = 7 * 1024 * 1024
  let url: URL
  private let completedTransfer: @Sendable (URL) -> Void
  private let queue = DispatchQueue(label: "org.growinghome.short-clip", qos: .userInitiated)
  private var session: URLSession?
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
    guard var parts = URLComponents(url: asset.url, resolvingAgainstBaseURL: true),
      let scheme = parts.scheme, scheme.hasPrefix("ghclip-") else { return false }
    parts.scheme = String(scheme.dropFirst("ghclip-".count))
    return parts.url == url
  }

  #if DEBUG
    var progress: (bytes: Int, complete: Bool) {
      queue.sync { (bytes.count, failure == nil && length != nil && bytes.count == length) }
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
      transport.dataTask(with: url).resume()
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
      completedTransfer(url)
    }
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
