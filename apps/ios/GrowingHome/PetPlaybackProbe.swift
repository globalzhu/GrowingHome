#if DEBUG
  import AVFoundation
  import CoreImage
  import UIKit

  /// One read-only run on the public timeline. Exported names do not depend on server input.
  @MainActor enum PetPlaybackProbe {
    static var appStart = 0.0
    static var appeared: Double?
    static var openingFrame: Double?
    static let inspectItem = ProcessInfo.processInfo.arguments.contains("-inspectThemePlayback")
    private static let runID: UUID? = {
      let args = ProcessInfo.processInfo.arguments
      var flag = "-TrialPublishedPlayback"
      if !PetService.fixturePrefix.isEmpty {
        #if targetEnvironment(simulator)
          guard PetService.apiBase.hasPrefix("http://127.0.0.1:") else { return nil }
          flag = "-TrialLoopbackPlayback"
        #else
          return nil
        #endif
      }
      guard let i = args.firstIndex(of: flag), i + 1 < args.count
      else { return nil }
      return UUID(uuidString: args[i + 1])
    }()

    static var enabled: Bool { runID != nil }

    struct GapState: Codable {
      let rate: Float
      let controlStatus: Int
      let waitingReason: String?
      let bufferEmpty: Bool
      let completeClip: Bool
    }

    struct Sample: Codable {
      let name, title, clip: String
      var selectedRendition: String?
      var selectionPath: String?
      var bytesAtSelection: Int?
      var fullyReceivedAtSelection: Bool?
      var selectionToMovingFrameObserved: Double?
      var preloadedSeconds: Double?
      var selectionToLayerReady: Double?
      var selectionToPlayingObserved: Double?
      var reportedStalls, reportedDroppedFrames: Int?
      var observedPlaybackSeconds: Double?
      var pausesOver250ms: Int?
      var longestFrameGap: Double?
      var longestGapPTSBefore: Double?
      var longestGapPTSAfter: Double?
      var longestGapSamplingInterval: Double?
      var longestGapState: GapState?
      var longestSamplingInterval: Double?
      var loops: Int?
      var playbackTimes: [Double] = []
      var decodedTimes: [Double] = []
      var finalPlayerTime: Double?
      var waitingReason: String?
      var error: String?
    }

    static func run(
      groups: [PetChannel], playback: TrialPlayback, select: (String) -> Void
    ) async {
      guard let runID, !groups.isEmpty else { return }
      let films = groups.filter { $0.format == "video" && $0.clip?.hasPrefix("asset-") == true }
      let fm = FileManager.default
      let dir = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("TrialPublishedPlayback", isDirectory: true)
        .appendingPathComponent(runID.uuidString, isDirectory: true)
      let ctx = CIContext()
      var results: [Sample] = []
      do {
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var sequence = films
        if films.count >= 2 {
          // Two immediate reverse visits exercise retained player items from both directions.
          sequence += [films[films.count - 2], films[films.count - 1]]
        }
        for (index, pet) in sequence.enumerated() {
          try Task.checkCancellation()
          guard let url = pet.movie, let clip = pet.clip else { continue }
          select(pet.id)
          var result = Sample(name: pet.displayName, title: pet.title ?? "", clip: clip)
          let start = ProcessInfo.processInfo.systemUptime
          do {
            var active: AVPlayerItem?
            for _ in 0..<100 {
              if let item = playback.player.currentItem, let actual = playback.source, playback.activeCard == pet.id,
                (actual == url || actual == pet.compactMovie), !playback.fallback, TrialClipStream.matches(item, actual)
              {
                active = item
                break
              }
              try await Task.sleep(for: .milliseconds(80))
            }
            guard let item = active else { throw ProbeError.itemUnavailable }
            result.selectedRendition = playback.source?.lastPathComponent
            result.selectionPath = playback.selectionPath
            result.bytesAtSelection = playback.bytesAtSelection
            result.fullyReceivedAtSelection = playback.fullyReceivedAtSelection
            result.preloadedSeconds = playback.bufferedAtSelection
            let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
              kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
            ])
            item.add(output)
            defer { item.remove(output) }
            if ProcessInfo.processInfo.arguments.contains("-TrialContinuity") {
              try await measureContinuity(playback, item, output, start, &result)
            } else {
              for _ in 0..<160 {
                try await Task.sleep(for: .milliseconds(100))
                guard playback.player.currentItem === item, !playback.fallback else {
                  throw ProbeError.itemReplaced
                }
                if playback.ready { result.selectionToLayerReady = playback.layerLatency }
                if playback.player.timeControlStatus == .playing, result.selectionToPlayingObserved == nil {
                  result.selectionToPlayingObserved = ProcessInfo.processInfo.systemUptime - start
                }
                guard playback.ready, playback.player.timeControlStatus == .playing else { continue }
                let time = item.currentTime()
                guard time.seconds.isFinite, time.seconds > 0,
                  result.playbackTimes.last.map({ abs(time.seconds - $0) >= min(1, item.duration.seconds / 3) }) ?? true,
                  output.hasNewPixelBuffer(forItemTime: time)
                else { continue }
                var pts = CMTime.invalid
                guard let pixel = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &pts),
                  pts.seconds.isFinite
                else { continue }
                if result.selectionToMovingFrameObserved == nil {
                  result.selectionToMovingFrameObserved = ProcessInfo.processInfo.systemUptime - start
                }
                let image = CIImage(cvPixelBuffer: pixel)
                guard let cg = ctx.createCGImage(image, from: image.extent),
                  let data = UIImage(cgImage: cg).pngData()
                else { throw ProbeError.imageUnavailable }
                let stem = "film-\(index + 1)-\(result.playbackTimes.count + 1)"
                try data.write(
                  to: dir.appendingPathComponent(stem + "-decoded.png"), options: .atomic)
                if let scene = UIApplication.shared.connectedScenes.compactMap({
                  $0 as? UIWindowScene
                })
                .first(where: { $0.activationState == .foregroundActive }),
                  let window = scene.keyWindow
                {
                  let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
                  let ui = renderer.image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                  }
                  try ui.pngData()?.write(
                    to: dir.appendingPathComponent(stem + "-window.png"), options: .atomic)
                }
                result.playbackTimes.append(time.seconds)
                result.decodedTimes.append(pts.seconds)
                if result.playbackTimes.count == 2 { break }
              }
            }
            let endTime = item.currentTime().seconds
            if endTime.isFinite { result.finalPlayerTime = endTime }
            result.waitingReason = playback.player.reasonForWaitingToPlay?.rawValue
            if let event = item.accessLog()?.events.last {
              if event.numberOfStalls >= 0 { result.reportedStalls = event.numberOfStalls }
              if event.numberOfDroppedVideoFrames >= 0 {
                result.reportedDroppedFrames = event.numberOfDroppedVideoFrames
              }
            }
            if result.observedPlaybackSeconds == nil && result.playbackTimes.count != 2 { throw ProbeError.timedOut }
          } catch is CancellationError { return } catch { result.error = String(describing: error) }
          if index == 0, appStart > 0, let motion = result.selectionToMovingFrameObserved {
            let reading = ["homeAppeared": appeared, "openingLayerReady": openingFrame,
                           "publishedFilmMoving": start + motion - appStart].compactMapValues { $0 }
            try JSONEncoder().encode(reading).write(to: dir.appendingPathComponent("cold-start.json"), options: .atomic)
          }
          results.append(result)
          try JSONEncoder().encode(results).write(
            to: dir.appendingPathComponent("samples.json"), options: .atomic)
        }
        if let first = groups.first { select(first.id) }
        try Data("complete".utf8).write(
          to: dir.appendingPathComponent("complete.txt"), options: .atomic)
      } catch { return }
    }

    // Observe decoded frames without rendering PNGs or reading back the window on the UI thread.
    private static func measureContinuity(_ playback: TrialPlayback, _ item: AVPlayerItem,
      _ output: AVPlayerItemVideoOutput, _ selected: Double, _ sample: inout Sample) async throws {
      let clock = ProcessInfo.processInfo
      var first: Double?, last: Double?, previousPTS: Double?
      var pauses = 0, loops = 0, longest = 0.0, maxInterval = 0.0
      var intervalSinceFrame = 0.0
      var gapState: GapState?
      var tick = clock.systemUptime
      while clock.systemUptime - selected < 30 {
        try await Task.sleep(for: .milliseconds(35))
        let now = clock.systemUptime
        guard UIApplication.shared.applicationState == .active else { throw ProbeError.appInterrupted }
        intervalSinceFrame = max(intervalSinceFrame, now - tick)
        maxInterval = max(maxInterval, now - tick)
        tick = now
        guard playback.player.currentItem === item else { throw ProbeError.itemReplaced }
        if playback.ready { sample.selectionToLayerReady = playback.layerLatency }
        if playback.player.timeControlStatus == .playing && sample.selectionToPlayingObserved == nil {
          sample.selectionToPlayingObserved = now - selected
        }
        if let last, now - last >= 0.25, gapState == nil {
          gapState = GapState(rate: playback.player.rate,
            controlStatus: playback.player.timeControlStatus.rawValue,
            waitingReason: playback.player.reasonForWaitingToPlay?.rawValue,
            bufferEmpty: item.isPlaybackBufferEmpty,
            completeClip: playback.source.map(playback.hasCompleteClip) ?? false)
        }
        let time = item.currentTime()
        if playback.ready, time.seconds > 0, output.hasNewPixelBuffer(forItemTime: time) {
          var pts = CMTime.invalid
          if output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &pts) != nil,
            pts.seconds.isFinite, pts.seconds != previousPTS {
            if let last {
              let gap = now - last
              if gap > longest {
                longest = gap
                sample.longestGapState = gapState
                sample.longestGapPTSBefore = previousPTS
                sample.longestGapPTSAfter = pts.seconds
                sample.longestGapSamplingInterval = intervalSinceFrame
              }
              if gap > 0.25 { pauses += 1 }
            }
            if let previousPTS, pts.seconds < previousPTS { loops += 1 }
            if first == nil {
              first = now
              sample.selectionToMovingFrameObserved = now - selected
            }
            previousPTS = pts.seconds
            last = now
            intervalSinceFrame = 0
            gapState = nil
          }
        }
        if let first, let last, now - first >= 6 {
          let tail = now - last
          if tail > longest {
            sample.longestGapState = gapState
            sample.longestGapPTSBefore = previousPTS
            sample.longestGapPTSAfter = nil
            sample.longestGapSamplingInterval = intervalSinceFrame
          }
          sample.observedPlaybackSeconds = now - first
          sample.pausesOver250ms = pauses + (tail > 0.25 ? 1 : 0)
          sample.longestFrameGap = max(longest, tail)
          sample.longestSamplingInterval = maxInterval
          sample.loops = loops
          return
        }
      }
      throw ProbeError.timedOut
    }

    private enum ProbeError: Error {
      case itemUnavailable, itemReplaced, imageUnavailable, timedOut, appInterrupted
    }
  }

  // Opt-in diagnostic for a single cold visit. Captures only timing, never account data.
  @MainActor final class FriendsSwitchProbe: NSObject {
    static let shared = FriendsSwitchProbe()
    private var link: CADisplayLink?
    private var start = 0.0
    private var previous = 0.0
    private var first = 0.0
    private var longest = 0.0
    private var resultID: UUID?

    private var marks: [String: Double] = [:]
    private var clockEpoch = 0.0
    private var updates: UIUpdateLink?
    private var touch: FriendsTouchClock?

    // A compositor-driven ruler lets USB screen frames and UIKit touch timestamps
    // share the device's timebase without updating the app on every frame.
    func prepareScreenMeasurement() {
      guard ProcessInfo.processInfo.arguments.contains("-TrialFriendsPixels"), touch == nil,
            let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.keyWindow != nil }),
            let window = scene.keyWindow else { return }
      let observer = FriendsTouchClock()
      observer.cancelsTouchesInView = false
      observer.delaysTouchesBegan = false
      observer.delaysTouchesEnded = false
      window.addGestureRecognizer(observer)
      touch = observer
      let track = CALayer()
      track.frame = CGRect(x: 12, y: window.bounds.height - window.safeAreaInsets.bottom - 58, width: 260, height: 5)
      track.backgroundColor = UIColor.magenta.cgColor
      let tick = CALayer()
      tick.frame = CGRect(x: 0, y: 0, width: 4, height: 5)
      tick.backgroundColor = UIColor.green.cgColor
      track.addSublayer(tick)
      window.layer.addSublayer(track)
      let motion = CABasicAnimation(keyPath: "position.x")
      motion.fromValue = 2
      motion.toValue = 258
      motion.duration = 2
      motion.repeatCount = .infinity
      motion.timingFunction = CAMediaTimingFunction(name: .linear)
      clockEpoch = CACurrentMediaTime()
      motion.beginTime = tick.convertTime(clockEpoch, from: nil)
      tick.add(motion, forKey: "deviceClock")
      let updates = UIUpdateLink(windowScene: scene)
      updates.addAction(to: .beforeCATransactionCommit) { [weak self] _, _ in self?.mark("beforeCommit") }
      updates.addAction(to: .afterCATransactionCommit) { [weak self] _, _ in self?.mark("afterCommit") }
      self.updates = updates
      updates.isEnabled = true
    }

    func mark(_ name: String) {
      guard start > 0, link != nil, marks[name] == nil else { return }
      marks[name] = (CACurrentMediaTime() - start) * 1000
    }

    func begin() {
      let args = ProcessInfo.processInfo.arguments
      guard resultID == nil, let i = args.firstIndex(of: "-TrialFriendsTiming"),
            args.indices.contains(i + 1), let id = UUID(uuidString: args[i + 1]) else { return }
      resultID = id
      start = CACurrentMediaTime()
      previous = start
      let link = CADisplayLink(target: self, selector: #selector(tick))
      self.link = link
      link.add(to: .main, forMode: .common)
    }

    @objc private func tick() {
      let now = CACurrentMediaTime()
      if first == 0 { first = now - start }
      longest = max(longest, now - previous)
      previous = now
      guard now - start >= 1, let id = resultID else { return }
      link?.invalidate()
      link = nil
      var sample = marks
      sample["firstCallbackMS"] = first * 1000
      sample["longestGapMS"] = longest * 1000
      if clockEpoch > 0, let touch {
        sample["actionPhaseMS"] = (start - clockEpoch) * 1000
        sample["touchDownPhaseMS"] = (touch.down - clockEpoch) * 1000
        sample["touchUpPhaseMS"] = (touch.up - clockEpoch) * 1000
      }
      updates?.isEnabled = false
      Task.detached(priority: .utility) {
        let dir = FileManager.default.temporaryDirectory
        try? JSONEncoder().encode(sample).write(to: dir.appendingPathComponent(id.uuidString + ".json"), options: .atomic)
      }
    }
  }
  @MainActor private final class FriendsTouchClock: UIGestureRecognizer {
    var down = 0.0
    var up = 0.0
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { down = touches.first?.timestamp ?? 0 }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
      up = touches.first?.timestamp ?? 0
      state = .failed
    }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
  }
#endif
