#if DEBUG
  import AVFoundation
  import CoreImage
  import UIKit

  /// One read-only run on the public timeline. Exported names do not depend on server input.
  @MainActor enum PetPlaybackProbe {
    static let inspectItem = ProcessInfo.processInfo.arguments.contains("-inspectThemePlayback")
    private static let runID: UUID? = {
      let args = ProcessInfo.processInfo.arguments
      guard PetService.fixturePrefix.isEmpty,
        let i = args.firstIndex(of: "-TrialPublishedPlayback"), i + 1 < args.count
      else { return nil }
      return UUID(uuidString: args[i + 1])
    }()

    static var enabled: Bool { runID != nil }

    struct Sample: Codable {
      let name, title, clip: String
      var preloadedSeconds: Double?
      var selectionToLayerReady: Double?
      var selectionToPlayingObserved: Double?
      var reportedStalls, reportedDroppedFrames: Int?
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
        for (index, pet) in films.enumerated() {
          try Task.checkCancellation()
          guard let url = pet.movie, let clip = pet.clip else { continue }
          select(pet.id)
          var result = Sample(name: pet.displayName, title: pet.title ?? "", clip: clip)
          let start = ProcessInfo.processInfo.systemUptime
          do {
            var active: AVPlayerItem?
            for _ in 0..<100 {
              if let item = playback.player.currentItem, playback.source == url, !playback.fallback,
                (item.asset as? AVURLAsset)?.url == url
              {
                active = item
                break
              }
              try await Task.sleep(for: .milliseconds(80))
            }
            guard let item = active else { throw ProbeError.itemUnavailable }
            result.preloadedSeconds = playback.bufferedAtSelection
            let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
              kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
            ])
            item.add(output)
            defer { item.remove(output) }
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
                time.seconds >= (result.playbackTimes.last.map { $0 + 1 } ?? 0),
                output.hasNewPixelBuffer(forItemTime: time)
              else { continue }
              var pts = CMTime.invalid
              guard let pixel = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &pts),
                pts.seconds.isFinite
              else { continue }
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
            let endTime = item.currentTime().seconds
            if endTime.isFinite { result.finalPlayerTime = endTime }
            result.waitingReason = playback.player.reasonForWaitingToPlay?.rawValue
            if let event = item.accessLog()?.events.last {
              if event.numberOfStalls >= 0 { result.reportedStalls = event.numberOfStalls }
              if event.numberOfDroppedVideoFrames >= 0 {
                result.reportedDroppedFrames = event.numberOfDroppedVideoFrames
              }
            }
            if result.playbackTimes.count != 2 { throw ProbeError.timedOut }
          } catch is CancellationError { return } catch { result.error = String(describing: error) }
          results.append(result)
          try JSONEncoder().encode(results).write(
            to: dir.appendingPathComponent("samples.json"), options: .atomic)
        }
        if let first = groups.first { select(first.id) }
        try Data("complete".utf8).write(
          to: dir.appendingPathComponent("complete.txt"), options: .atomic)
      } catch { return }
    }

    private enum ProbeError: Error {
      case itemUnavailable, itemReplaced, imageUnavailable, timedOut
    }
  }
#endif
