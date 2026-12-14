import AVFoundation
import SwiftUI
import os

private let movieLog = OSLog(subsystem: "org.growinghome.trial", category: .pointsOfInterest)

enum TrialMediaAudio {
  static let muteKey = "trial.media.muted"

  static func configurePlayback() {
    #if os(iOS)
      let session = AVAudioSession.sharedInstance()
      if session.category != .playback || session.mode != .moviePlayback {
        try? session.setCategory(.playback, mode: .moviePlayback)
      }
    #endif
  }
}

/// One visible player, one upcoming work and one recently viewed work.
@MainActor final class TrialPlayback: ObservableObject {
  static let bloom = Bundle.main.url(forResource: "Bloom", withExtension: "mp4")!
  private(set) var player = AVPlayer()
  fileprivate var prepared: (url: URL, player: AVPlayer, card: String?)?
  private var previous: (url: URL, player: AVPlayer)?
  private var clips: [TrialClipStream] = []
  private func item(for url: URL, prefetch: Bool = false) -> AVPlayerItem {
    if let file = OpeningClips.localCopy(url) { return AVPlayerItem(url: file) }
    guard TrialClipStream.supports(url) else { return AVPlayerItem(url: url) }
    let stream: TrialClipStream
    if let index = clips.firstIndex(where: { $0.url == url }) {
      stream = clips.remove(at: index)
    } else {
      stream = TrialClipStream(url: url) { [weak self] finished in
        Task { @MainActor in
          guard let self, self.source == finished else { return }
          if let item = self.player.currentItem {
            if self.wantsPlayback && self.player.timeControlStatus == .waitingToPlayAtSpecifiedRate
              && item.status == .readyToPlay && self.hasCompleteClip(finished) {
              self.player.playImmediately(atRate: self.playbackRate)
            } else {
              self.startBufferedItemIfNeeded(item)
            }
          }
          if let upcoming = self.deferredPreload { self.warm(upcoming.url, card: upcoming.card) }
        }
      }
    }
    clips.append(stream)
    if clips.count > 4, let index = clips.firstIndex(where: {
      $0.url != source && $0.url != prepared?.url && $0.url != previous?.url && $0.url != url
    }) {
      clips.remove(at: index).invalidate()
    }
    stream.setPrefetch(prefetch)
    return stream.item()
  }
  #if canImport(UIKit)
    fileprivate let surfaces = NSHashTable<TrialSurface>.weakObjects()
  #endif
  private(set) var activeCard: String?
  private var deferredPreload: (url: URL, card: String?)?
  private var wantsPlayback = false
  private var acceleratedStart = false
  private var preloadStatus: NSKeyValueObservation?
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
    var itemStamp: String {
      guard let item = player.currentItem else { return "等待画面" }
      return "画面就绪 " + String(selectionUptime) + " " + String(describing: ObjectIdentifier(item))
    }
    private(set) var layerLatency: TimeInterval?
    private(set) var bufferedAtSelection: Double?
    private(set) var selectionPath = "cold"
    private(set) var bytesAtSelection: Int?
    private(set) var fullyReceivedAtSelection = false
  #endif

  init() { player.isMuted = true }
  private var muted = false
  func setMuted(_ value: Bool) {
    guard muted != value else { return }
    muted = value
    if !value && wantsPlayback { TrialMediaAudio.configurePlayback() }
    player.isMuted = value || source == nil
  }
  private var playbackRate: Float = 1
  func setSpeed(_ rate: Float) {
    guard rate != playbackRate else { return }
    playbackRate = rate
    player.defaultRate = rate
    if wantsPlayback && player.rate > 0 { player.rate = rate }
  }
  func warm(_ url: URL?, card: String? = nil) {
    deferredPreload = nil
    if prepared?.url == url {
      if prepared?.card != card {
        prepared?.card = card
        refreshSurfaces()
      }
      return
    }
    discardUpcoming()
    guard let url, url != source, url != previous?.url else { return }
    if let source, TrialClipStream.supports(source), !hasCompleteClip(source), !hasCompleteClip(url),
      !url.isFileURL, OpeningClips.localCopy(url) == nil {
      deferredPreload = (url, card)
      return
    }
    let item = item(for: url, prefetch: true)
    item.preferredForwardBufferDuration = 3
    let next = AVPlayer(playerItem: item)
    next.isMuted = true
    prepared = (url, next, card)
    refreshSurfaces()
    preloadStatus = next.observe(\.status, options: [.initial, .new]) { [weak self] next, _ in
      Task { @MainActor in
        guard let self, self.prepared?.player === next else { return }
        if next.status == .failed { self.discardUpcoming(); return }
        guard next.status == .readyToPlay else { return }
        self.preloadStatus = nil
        next.preroll(atRate: 1) { _ in }
      }
    }
  }
  // Choose once per visit. Reuse an active, prepared, or cached rendition before opening another transfer.
  func automaticMovie(master: URL, compact: URL, limited: Bool) -> URL {
    if let source, source == master || source == compact { return source }
    if hasCompleteClip(master) || OpeningClips.isSelected(master) && OpeningClips.localCopy(master) != nil { return master }
    if hasCompleteClip(compact) { return compact }
    if limited { return compact }
    if let warmed = prepared?.url, warmed == master || warmed == compact { return warmed }
    // Current HD encodes peak at 3.5 Mbit/s. Leave headroom for concurrent cover/audio requests.
    let latest = clips.compactMap(\.recentThroughput).max { $0.time < $1.time }
    return (latest?.bytesPerSecond ?? 0) >= 640 * 1024 ? master : compact
  }

  func hasCompleteClip(_ url: URL) -> Bool {
    if source == url, (player.currentItem?.asset as? AVURLAsset)?.url.isFileURL == true { return true }
    return clips.contains { $0.url == url && $0.hasAllBytes }
  }

  func clearPreload(keepCompleted: Bool = false, keepRecent: Bool = false) {
    deferredPreload = nil
    clips.removeAll { clip in
      guard clip.url != source, !(keepRecent && clip.url == previous?.url), !keepCompleted || !clip.hasAllBytes else { return false }
      clip.invalidate()
      return true
    }
    discardUpcoming()
    if !keepRecent {
      previous?.player.replaceCurrentItem(with: nil)
      previous = nil
    }
  }
  private func discardUpcoming(refreshingSurfaces: Bool = true) {
    preloadStatus = nil
    guard let upcoming = prepared else { return }
    let next = upcoming.player
    if upcoming.url != source, let index = clips.firstIndex(where: { $0.url == upcoming.url && !$0.hasAllBytes }) {
      clips.remove(at: index).invalidate()
    }
    prepared = nil
    next.cancelPendingPrerolls()
    next.replaceCurrentItem(with: nil)
    if refreshingSurfaces { refreshSurfaces() }
  }
  #if DEBUG || TRIAL_PLAYBACK_CHECK
    var pendingBufferedSeconds: Double {
      prepared?.player.currentItem?.loadedTimeRanges.first?.timeRangeValue.duration.seconds ?? 0
    }
  #endif
  func display(_ url: URL?, play: Bool, retainRecent: Bool = false, card: String? = nil) {
    let cardChanged = activeCard != card
    activeCard = card
    wantsPlayback = play
    guard let url else {
      release(keepCurrent: retainRecent)
      return
    }
    // The catalogue can resolve the exact film which has already started from the app bundle.
    // Adopt its published URL while preserving the decoder, clock and audio session.
    if let local = source, local.isFileURL, local.lastPathComponent == url.lastPathComponent,
      OpeningClips.localCopy(url) == local,
      let item = player.currentItem, item.status != .failed {
      source = url
    }
    let sourceChanged = source != url
    if sourceChanged {
      let resume = !cardChanged && card != nil && source != nil ? player.currentTime() : .zero
      let isUpcoming = prepared?.url == url
      let candidate = isUpcoming ? prepared?.player : (previous?.url == url ? previous?.player : nil)
      let next = candidate?.currentItem?.status == .failed ? nil : candidate
      if isUpcoming {
        prepared = nil
        preloadStatus = nil
        candidate?.cancelPendingPrerolls()
      } else if previous?.url == url {
        previous = nil
      }
      // A jump or quality change can bypass a prefetch. Don't let that
      // request compete with the new foreground GET until its first frame.
      if !isUpcoming, next == nil, !url.isFileURL, !hasCompleteClip(url) {
        discardUpcoming(refreshingSurfaces: false)
      }
      #if DEBUG
        if next != nil { selectionPath = isUpcoming ? "upcoming" : "revisit" }
        else { selectionPath = clips.contains { $0.url == url } ? "recentBytes" : "cold" }
        bufferedAtSelection = next?.currentItem.map { Self.bufferedAhead($0) }
        let progress = clips.first { $0.url == url }?.progress
        bytesAtSelection = progress?.bytes
        fullyReceivedAtSelection = progress?.complete == true
      #endif
      detachCurrent(keepCurrent: retainRecent, replacingPlayer: next != nil)
      if let next {
        player = next
        clips.first { $0.url == url }?.setPrefetch(false)
      }
      player.defaultRate = playbackRate
      let item = next?.currentItem ?? item(for: url)
      source = url
      #if DEBUG
        selectionUptime = ProcessInfo.processInfo.systemUptime
        layerLatency = nil
      #endif
      item.preferredForwardBufferDuration = 4
      let id = OSSignpostID(log: movieLog)
      sign = id
      os_signpost(.begin, log: movieLog, name: "VideoFirstFrame", signpostID: id)
      install(item)
      if resume.isNumeric && resume.seconds > 0 { player.seek(to: resume) }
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
    if play && !muted && (sourceChanged || player.timeControlStatus == .paused) { TrialMediaAudio.configurePlayback() }
    let silence = muted || !play
    if player.isMuted != silence { player.isMuted = silence }
    if sourceChanged || cardChanged { refreshSurfaces() }
    if play && player.timeControlStatus == .paused {
      if let item = player.currentItem, canStartImmediately(item) {
        acceleratedStart = true
        initialBuffer = nil
        player.playImmediately(atRate: playbackRate)
      } else {
        player.play()
      }
    } else if !play && player.timeControlStatus != .paused {
      player.pause()
    }
  }
  private func install(_ item: AVPlayerItem) {
    if let end { NotificationCenter.default.removeObserver(end) }
    status = nil
    if player.currentItem !== item { player.replaceCurrentItem(with: item) }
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
      Task { @MainActor in
        guard let self, self.player.currentItem === item else { return }
        if item.status != .failed { self.startBufferedItemIfNeeded(item); return }
        self.timeout?.cancel()
        self.ready = false
        self.hint = .failed
      }
    }
    initialBuffer = item.observe(\.loadedTimeRanges, options: [.initial, .new]) { [weak self] item, _ in
      Task { @MainActor in self?.startBufferedItemIfNeeded(item) }
    }
  }
  func retry(_ url: URL, play: Bool) {
    guard source == url, hint == .failed || hint == .stalled else { return }
    release()
    clips.removeAll { clip in
      guard clip.url == url else { return false }
      clip.invalidate()
      return true
    }
    display(url, play: play, card: activeCard)
  }
  func displayed(for url: URL) {
    guard source == url, !ready, hint != .failed, let item = player.currentItem,
      item.status == .readyToPlay, TrialClipStream.matches(item, url) else { return }
    if hint != .none { hint = .none }
    ready = true
    startBufferedItemIfNeeded(item)
    #if DEBUG
      #if canImport(UIKit)
        if PetPlaybackProbe.enabled && PetPlaybackProbe.openingFrame == nil {
          PetPlaybackProbe.openingFrame = ProcessInfo.processInfo.systemUptime - PetPlaybackProbe.appStart
        }
      #endif
      if !fallback { layerLatency = ProcessInfo.processInfo.systemUptime - selectionUptime }
    #endif
    timeout?.cancel()
    if let sign {
      os_signpost(.end, log: movieLog, name: "VideoFirstFrame", signpostID: sign)
      self.sign = nil
    }
  }
  private static func bufferedAhead(_ item: AVPlayerItem) -> Double {
    let now = item.currentTime()
    var seconds = 0.0
    for value in item.loadedTimeRanges {
      let range = value.timeRangeValue
      if range.containsTime(now) { seconds = max(seconds, CMTimeSubtract(range.end, now).seconds) }
    }
    return seconds
  }

  private func canStartImmediately(_ item: AVPlayerItem) -> Bool {
    guard item.status == .readyToPlay else { return false }
    if source?.isFileURL == true || source.map(hasCompleteClip) == true { return true }
    let buffered = Self.bufferedAhead(item)
    if let clip = clips.first(where: { $0.url == source }) {
      // For an incomplete transfer, only override AVPlayer's stall protection if the
      // remaining bytes should arrive with headroom at the requested playback speed.
      let remaining = (item.duration.seconds - item.currentTime().seconds) / Double(playbackRate)
      guard remaining.isFinite, let eta = clip.estimatedSecondsRemaining, eta < remaining * 0.8 else { return false }
      // One full second of samples at the selected rate is enough when
      // the measured transfer can finish in half of the remaining play time.
      if buffered >= max(1, Double(playbackRate)) && eta < remaining * 0.5 { return true }
    }
    return buffered >= 3 || (item.isPlaybackLikelyToKeepUp && buffered >= 1.5)
  }

  private func startBufferedItemIfNeeded(_ item: AVPlayerItem) {
    guard !acceleratedStart, player.currentItem === item, wantsPlayback else { return }
    if player.timeControlStatus == .playing || item.currentTime().seconds >= 0.1 {
      initialBuffer = nil
      return
    }
    guard canStartImmediately(item) else { return }
    acceleratedStart = true
    initialBuffer = nil
    player.playImmediately(atRate: playbackRate)
  }

  private func refreshSurfaces() {
    #if canImport(UIKit)
      for surface in surfaces.allObjects { surface.refresh() }
    #endif
  }

  // A notification or system overlay briefly interrupts the feed without leaving it.
  func suspend() {
    wantsPlayback = false
    player.pause()
  }

  func release(keepCurrent: Bool = false) {
    guard source != nil else { return }
    detachCurrent(keepCurrent: keepCurrent, replacingPlayer: false)
    refreshSurfaces()
  }

  private func detachCurrent(keepCurrent: Bool, replacingPlayer: Bool) {
    guard let source else { return }
    deferredPreload = nil
    let stream = clips.first { $0.url == source }
    let retainPlayer = keepCurrent && player.currentItem?.status == .readyToPlay &&
      (!TrialClipStream.supports(source) || hasCompleteClip(source) || stream?.nearlyComplete == true)
    if let stream, !stream.hasAllBytes {
      if retainPlayer {
        // Finish a small tail at low priority instead of refetching the whole film on return.
        stream.setPrefetch(true)
      } else {
        clips.removeAll { $0 === stream }
        stream.invalidate()
      }
    }
    initialBuffer = nil
    acceleratedStart = false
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
    player.isMuted = true
    if retainPlayer {
      if let old = previous, let index = clips.firstIndex(where: { $0.url == old.url && !$0.hasAllBytes }) {
        clips.remove(at: index).invalidate()
      }
      previous?.player.replaceCurrentItem(with: nil)
      previous = (source, player)
      player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
      // A prepared/revisited player is installed immediately by display().
      // Avoid constructing and disposing an empty AVPlayer on every warm swipe.
      if !replacingPlayer {
        player = AVPlayer()
        player.isMuted = true
      }
    } else {
      player.replaceCurrentItem(with: nil)
    }
    self.source = nil
    if ready { ready = false }
    if hint != .none { hint = .none }
  }
}
#if canImport(UIKit)
fileprivate final class TrialSurface: UIView {
  override class var layerClass: AnyClass { AVPlayerLayer.self }
  private var screen: AVPlayerLayer { layer as! AVPlayerLayer }
  private weak var playback: TrialPlayback?
  private weak var boundItem: AVPlayerItem?
  private var expected: URL?
  private var card: String?
  private var itemObserver, layerObserver: NSKeyValueObservation?

  func bind(_ playback: TrialPlayback, to url: URL, card: String?) {
    guard self.playback !== playback || expected != url || self.card != card else { return }
    detach()
    self.playback = playback
    playback.surfaces.add(self)
    expected = url
    self.card = card
    screen.videoGravity = .resizeAspect
    screen.backgroundColor = UIColor.black.cgColor
    refresh()
    layerObserver = screen.observe(\.isReadyForDisplay, options: [.initial, .new]) {
      [weak self] _, _ in Task { @MainActor in self?.refresh() }
    }
  }

  // Reconcile both readiness signals, in either order, against this exact card and item.
  func refresh() {
    guard let playback, let expected else { return }
    let active = playback.source == expected && playback.activeCard == card
    let target: AVPlayer?
    if active {
      target = playback.player
    } else if let card, let upcoming = playback.prepared, upcoming.card == card, upcoming.url == expected {
      target = upcoming.player
    } else {
      target = nil
    }
    guard let target, let item = target.currentItem, TrialClipStream.matches(item, expected) else {
      alpha = 0
      itemObserver = nil
      boundItem = nil
      if screen.player != nil { screen.player = nil }
      return
    }
    if boundItem !== item {
      itemObserver = nil
      screen.player = nil
      boundItem = item
      screen.player = target
      itemObserver = item.observe(\.status, options: [.initial, .new]) {
        [weak self] _, _ in Task { @MainActor in self?.refresh() }
      }
    }
    let visible = item.status == .readyToPlay && screen.isReadyForDisplay
    alpha = visible ? 1 : 0
    if active && visible {
      playback.displayed(for: expected)
    }
  }

  func detach() {
    playback?.surfaces.remove(self)
    playback = nil
    expected = nil
    itemObserver = nil
    layerObserver = nil
    boundItem = nil
    screen.player = nil
  }
}
struct PetMovie: UIViewRepresentable {
  let playback: TrialPlayback
  let url: URL
  var card: String? = nil
  func makeUIView(context: Context) -> UIView {
    let view = TrialSurface()
    view.bind(playback, to: url, card: card)
    return view
  }
  func updateUIView(_ uiView: UIView, context: Context) {
    (uiView as? TrialSurface)?.bind(playback, to: url, card: card)
  }
  static func dismantleUIView(_ uiView: UIView, coordinator: ()) {
    (uiView as? TrialSurface)?.detach()
  }
}
#endif
