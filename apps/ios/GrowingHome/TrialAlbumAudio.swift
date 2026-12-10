import AVFoundation
import Foundation

/// The photo pager only changes the selected work on a vertical swipe. Keep its
/// soundtrack and playhead independent of the current photo.
@MainActor final class TrialAlbumAudio {
  private var source: URL?
  private var work: String?
  private var load: Task<Void, Never>?
  private var player: AVQueuePlayer?
  private var loop: AVPlayerLooper?
  private var paused = true
  private let files = TrialTrackFiles()

  func select(_ url: URL?, work id: String? = nil, play: Bool = false) {
    if url != source || id != work {
      load?.cancel()
      load = nil
      player?.pause()
      loop?.disableLooping()
      loop = nil
      player = nil
      source = url
      work = id
    }
    paused = !play
    guard play, let url else { player?.pause(); return }
    if let player {
      if player.timeControlStatus == .paused { player.play() }
      return
    }
    guard load == nil else { return }
    load = Task { [weak self, files] in
      do {
        let local = try await files.file(for: url)
        try Task.checkCancellation()
        guard let self, source == url, work == id else { return }
        let queue = AVQueuePlayer()
        player = queue
        loop = AVPlayerLooper(player: queue, templateItem: AVPlayerItem(url: local))
        if !paused { TrialMediaAudio.configurePlayback(); queue.play() }
        load = nil
      } catch {
        guard !Task.isCancelled else { return }
        self?.load = nil
      }
    }
  }
}

private actor TrialTrackFiles {
  private let directory = FileManager.default.temporaryDirectory
    .appendingPathComponent("SunloafAlbumSound", isDirectory: true)
  private var recent: [URL] = []

  func file(for url: URL) async throws -> URL {
    // Only accept immutable filenames validated by PetChannel.albumTrack.
    let local = directory.appendingPathComponent(url.lastPathComponent)
    let fm = FileManager.default
    if !fm.fileExists(atPath: local.path) {
      let (temp, response) = try await URLSession.shared.download(from: url)
      defer { try? fm.removeItem(at: temp) }
      try Task.checkCancellation()
      guard (response as? HTTPURLResponse)?.statusCode == 200,
            let size = try temp.resourceValues(forKeys: [.fileSizeKey]).fileSize,
            size > 0 && size <= 7 * 1024 * 1024 else { throw URLError(.badServerResponse) }
      try fm.createDirectory(at: directory, withIntermediateDirectories: true)
      if !fm.fileExists(atPath: local.path) { try fm.moveItem(at: temp, to: local) }
    }
    recent.removeAll { $0 == local }
    recent.append(local)
    if recent.count > 8 { recent.removeFirst() }
    for file in (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] where !recent.contains(file) {
      try? fm.removeItem(at: file)
    }
    return local
  }
}
