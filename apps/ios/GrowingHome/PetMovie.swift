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
  private var timeout: Task<Void, Never>?
  private var sign: OSSignpostID?
  private(set) var source: URL?
  @Published private(set) var ready = false
  @Published private(set) var fallback = false

  init() { player.isMuted = true }
  func warm(_ url: URL?) {
    guard candidate != url else { return }
    clearPreload()
    guard let url, url != source else { return }
    candidate = url
    preload = Task {
      let asset = AVURLAsset(url: url)
      guard (try? await asset.load(.isPlayable)) == true, !Task.isCancelled else { return }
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
      item.preferredForwardBufferDuration = 2
      let id = OSSignpostID(log: movieLog)
      sign = id
      os_signpost(.begin, log: movieLog, name: "VideoFirstFrame", signpostID: id)
      install(item)
      if !url.isFileURL {
        timeout = Task {
          do { try await Task.sleep(for: .seconds(4)) } catch { return }
          if !self.ready && self.source == url { self.useBloom() }
        }
      }
    }
    if play && player.timeControlStatus == .paused {
      player.play()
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
    ) { [weak self] _ in
      self?.player.seek(to: .zero)
    }
    player.actionAtItemEnd = .none
    status = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      guard item.status == .failed else { return }
      Task { @MainActor in if self?.player.currentItem === item { self?.useBloom() } }
    }
  }
  private func useBloom() {
    guard !fallback, source != Self.bloom else { return }
    fallback = true
    let playing = player.rate != 0 || player.timeControlStatus == .waitingToPlayAtSpecifiedRate
    install(AVPlayerItem(url: Self.bloom))
    if playing { player.play() }
  }
  func displayed() {
    guard source != nil, !ready else { return }
    ready = true
    timeout?.cancel()
    if let sign {
      os_signpost(.end, log: movieLog, name: "VideoFirstFrame", signpostID: sign)
      self.sign = nil
    }
  }
  func release() {
    guard source != nil else { return }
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
    if fallback { fallback = false }
  }
}
private final class TrialSurface: UIView {
  override class var layerClass: AnyClass { AVPlayerLayer.self }
  var screen: AVPlayerLayer { layer as! AVPlayerLayer }
  var observer: NSKeyValueObservation?
}
struct PetMovie: UIViewRepresentable {
  let playback: TrialPlayback
  func makeUIView(context: Context) -> UIView {
    let view = TrialSurface()
    view.screen.videoGravity = .resizeAspectFill
    view.screen.player = playback.player
    view.observer = view.screen.observe(\.isReadyForDisplay, options: [.initial, .new]) {
      [weak view, weak playback] _, _ in
      Task { @MainActor in if view?.screen.isReadyForDisplay == true { playback?.displayed() } }
    }
    return view
  }
  func updateUIView(_ uiView: UIView, context: Context) {}
  static func dismantleUIView(_ uiView: UIView, coordinator: ()) {
    guard let view = uiView as? TrialSurface else { return }
    view.observer = nil
    view.screen.player = nil
  }
}
