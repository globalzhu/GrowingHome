import AVFoundation
import SwiftUI
import os

private let movieLog = OSLog(subsystem: "org.growinghome.trial", category: .pointsOfInterest)

/// One visible decoder and one cancellable prepared item. Only promote the item for its exact URL.
@MainActor final class TrialPlayback: ObservableObject {
  static let bloom = Bundle.main.url(forResource: "Bloom", withExtension: "mp4")!
  let player = AVPlayer()
  private var prepared: (URL, AVPlayerItem)?
  private var preload: Task<Void, Never>?
  private var candidate: URL?
  private var end: NSObjectProtocol?
  private var status: NSKeyValueObservation?
  private var initialBuffer: NSKeyValueObservation?
  private var timeout: Task<Void, Never>?
  private var sign: OSSignpostID?
  private(set) var source: URL?
  @Published private(set) var ready = false
  enum LoadingHint { case none, slow, stalled, failed }
  @Published private(set) var hint: LoadingHint = .none
  var fallback: Bool { source == Self.bloom }

  #if DEBUG
    private var selectionUptime = 0.0
    private(set) var layerLatency: TimeInterval?
  #endif

  init() { player.isMuted = true }
  func warm(_ url: URL?) {
    guard candidate != url else { return }
    clearPreload()
    guard let url, url != source else { return }
    candidate = url
    preload = Task {
      let asset = AVURLAsset(url: url)
      guard (try? await asset.load(.isPlayable)) == true, !Task.isCancelled, candidate == url else { return }
      let item = AVPlayerItem(asset: asset)
      item.preferredForwardBufferDuration = 1
      self.prepared = (url, item)
    }
  }
  func clearPreload() {
    preload?.cancel()
    preload = nil
    prepared = nil
    candidate = nil
  }
  func display(_ url: URL?, play: Bool) {
    guard let url else {
      release()
      return
    }
    if source != url {
      let item = (prepared?.0 == url ? prepared?.1 : nil) ?? AVPlayerItem(url: url)
      release()
      if candidate == url { clearPreload() }
      source = url
      #if DEBUG
        selectionUptime = ProcessInfo.processInfo.systemUptime
        layerLatency = nil
      #endif
      item.preferredForwardBufferDuration = 2
      let id = OSSignpostID(log: movieLog)
      sign = id
      os_signpost(.begin, log: movieLog, name: "VideoFirstFrame", signpostID: id)
      install(item)
      if !url.isFileURL {
        timeout = Task {
          do { try await Task.sleep(for: .milliseconds(1200)) } catch { return }
          guard !self.ready, self.player.currentItem === item, self.hint == .none else { return }
          self.hint = .slow
          do { try await Task.sleep(for: .seconds(7)) } catch { return }
          if !self.ready && self.player.currentItem === item && self.hint == .slow { self.hint = .stalled }
        }
      }
    }
    if play && player.timeControlStatus == .paused {
      player.play()
      if let item = player.currentItem { startBufferedItemIfNeeded(item) }
    } else if !play && player.timeControlStatus != .paused {
      player.pause()
    }
  }
  private func install(_ item: AVPlayerItem) {
    if let end { NotificationCenter.default.removeObserver(end) }
    status = nil
    player.replaceCurrentItem(with: item)
    end = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
    ) { [weak self, weak item] _ in
      Task { @MainActor in
        guard let self, let item, self.player.currentItem === item else { return }
        self.player.seek(to: .zero)
      }
    }
    player.actionAtItemEnd = .none
    status = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
      guard item.status == .failed else { return }
      Task { @MainActor in
        guard let self, self.player.currentItem === item else { return }
        self.timeout?.cancel()
        self.ready = false
        self.hint = .failed
      }
    }
  }
  func retry(_ url: URL, play: Bool) {
    guard source == url, hint == .failed || hint == .stalled else { return }
    release()
    display(url, play: play)
  }
  func displayed(for url: URL) {
    guard source == url, !ready, hint != .failed, let item = player.currentItem,
      item.status == .readyToPlay, (item.asset as? AVURLAsset)?.url == url else { return }
    if hint != .none { hint = .none }
    ready = true
    #if DEBUG
      if !fallback { layerLatency = ProcessInfo.processInfo.systemUptime - selectionUptime }
    #endif
    timeout?.cancel()
    if !url.isFileURL {
      initialBuffer = item.observe(\.loadedTimeRanges, options: [.initial, .new]) {
        [weak self] item, _ in
        Task { @MainActor in self?.startBufferedItemIfNeeded(item) }
      }
    }
    if let sign {
      os_signpost(.end, log: movieLog, name: "VideoFirstFrame", signpostID: sign)
      self.sign = nil
    }
  }
  // Progressive MP4 sometimes stays at time zero waiting for a larger safety buffer.
  // Once half a second is contiguous, permit one early start; AVPlayer handles later stalls.
  private func startBufferedItemIfNeeded(_ item: AVPlayerItem) {
    guard initialBuffer != nil, player.currentItem === item, ready else { return }
    if player.timeControlStatus == .playing || item.currentTime().seconds > 0 {
      initialBuffer = nil
      return
    }
    guard player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
      player.reasonForWaitingToPlay == .toMinimizeStalls else { return }
    let now = item.currentTime()
    let buffered = item.loadedTimeRanges.contains {
      let range = $0.timeRangeValue
      return range.containsTime(now) && CMTimeSubtract(range.end, now).seconds >= 0.5
    }
    if buffered {
      initialBuffer = nil
      player.playImmediately(atRate: 1)
    }
  }

  func release() {
    guard source != nil else { return }
    initialBuffer = nil
    if let sign {
      os_signpost(.end, log: movieLog, name: "VideoFirstFrame", signpostID: sign, "cancelled")
      self.sign = nil
    }
    timeout?.cancel()
    timeout = nil
    if let end {
      NotificationCenter.default.removeObserver(end)
      self.end = nil
    }
    status = nil
    player.pause()
    player.replaceCurrentItem(with: nil)
    source = nil
    if ready { ready = false }
    if hint != .none { hint = .none }
  }
}
#if canImport(UIKit)
private final class TrialSurface: UIView {
  override class var layerClass: AnyClass { AVPlayerLayer.self }
  private var screen: AVPlayerLayer { layer as! AVPlayerLayer }
  private weak var playback: TrialPlayback?
  private weak var boundItem: AVPlayerItem?
  private var expected: URL?
  private var selectionObserver, itemObserver, layerObserver: NSKeyValueObservation?

  func bind(_ playback: TrialPlayback, to url: URL) {
    self.playback = playback
    expected = url
    screen.videoGravity = .resizeAspectFill
    selectionObserver = playback.player.observe(\.currentItem, options: [.initial, .new]) {
      [weak self] _, _ in Task { @MainActor in self?.refresh() }
    }
    layerObserver = screen.observe(\.isReadyForDisplay, options: [.initial, .new]) {
      [weak self] _, _ in Task { @MainActor in self?.refresh() }
    }
  }

  // Reconcile both readiness signals, in either order, against this exact card and item.
  private func refresh() {
    guard let playback, let expected, playback.source == expected,
      let item = playback.player.currentItem, (item.asset as? AVURLAsset)?.url == expected else {
      itemObserver = nil
      boundItem = nil
      if screen.player != nil { screen.player = nil }
      return
    }
    if boundItem !== item {
      itemObserver = nil
      screen.player = nil
      boundItem = item
      screen.player = playback.player
      itemObserver = item.observe(\.status, options: [.initial, .new]) {
        [weak self] _, _ in Task { @MainActor in self?.refresh() }
      }
    }
    if item.status == .readyToPlay && screen.isReadyForDisplay {
      playback.displayed(for: expected)
    }
  }

  func detach() {
    playback = nil
    expected = nil
    selectionObserver = nil
    itemObserver = nil
    layerObserver = nil
    boundItem = nil
    screen.player = nil
  }
}
struct PetMovie: UIViewRepresentable {
  let playback: TrialPlayback
  let url: URL
  func makeUIView(context: Context) -> UIView {
    let view = TrialSurface()
    view.bind(playback, to: url)
    return view
  }
  func updateUIView(_ uiView: UIView, context: Context) {}
  static func dismantleUIView(_ uiView: UIView, coordinator: ()) {
    (uiView as? TrialSurface)?.detach()
  }
}
#endif
