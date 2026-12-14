import AVFoundation
import Speech
import SwiftUI

/// Audio goes directly into Apple's speech request. The plan API receives only
/// text, and only after a separate tap on the draft button.
@MainActor final class KeeperDictation: ObservableObject {
  enum Phase { case idle, requesting, listening, finishing }
  @Published private(set) var phase: Phase = .idle
  @Published private(set) var issue: String?
  private var generation = 0
  private var engine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var task: SFSpeechRecognitionTask?
  private var audio: SFSpeechAudioBufferRecognitionRequest?
  private var limit: Task<Void, Never>?
  private var changed = false
  private var ownsSession = false
  var active: Bool { phase != .idle }
  var label: String {
    switch phase {
    case .idle: "语音输入"
    case .requesting: "正在请求权限"
    case .listening: "结束语音输入"
    case .finishing: "正在转写"
    }
  }

  func start(update: @escaping @MainActor (String) -> Void) async {
    guard !active else { return }
    issue = nil; changed = false
    generation += 1
    let id = generation
    phase = .requesting
    let authorization = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    guard generation == id else { return }
    guard authorization == .authorized else {
      cancel(); issue = "语音识别未获授权。可在系统设置中允许，或直接输入文字。"; return
    }
    let granted = await AVAudioApplication.requestRecordPermission()
    guard generation == id else { return }
    guard granted else {
      cancel(); issue = "麦克风未获授权。可在系统设置中允许，或直接输入文字。"; return
    }
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
          recognizer.isAvailable else {
      cancel(); issue = "中文语音识别暂不可用，请直接输入文字。"; return
    }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.record, mode: .measurement)
      ownsSession = true
      try session.setActive(true)
      let engine = AVAudioEngine()
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0 else {
        cancel(); issue = "没有可用的麦克风，请直接输入文字。"; return
      }
      let audio = SFSpeechAudioBufferRecognitionRequest()
      audio.shouldReportPartialResults = true
      audio.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
      self.audio = audio; self.engine = engine; self.recognizer = recognizer
      Self.installTap(input, format: format, audio: audio)
      task = recognizer.recognitionTask(with: audio) { [weak self] result, error in
        let text = result?.bestTranscription.formattedString ?? ""
        let complete = result?.isFinal == true || error != nil
        Task { @MainActor in
          guard let self, self.generation == id else { return }
          if !text.isEmpty { self.changed = true; update(text) }
          if complete { self.complete() }
        }
      }
      engine.prepare()
      try engine.start()
      phase = .listening
      limit = Task { [weak self] in
        try? await Task.sleep(for: .seconds(30))
        if !Task.isCancelled { self?.stop() }
      }
    } catch {
      cancel(); issue = "麦克风暂不可用，请直接输入文字。"
    }
  }

  nonisolated private static func installTap(_ input: AVAudioInputNode, format: AVAudioFormat,
                                             audio: SFSpeechAudioBufferRecognitionRequest) {
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in audio.append(buffer) }
  }
  func stop() {
    guard phase == .listening else { return }
    phase = .finishing
    releaseAudio()
    limit?.cancel()
    limit = Task { [weak self] in
      try? await Task.sleep(for: .seconds(3))
      if !Task.isCancelled { self?.complete() }
    }
  }
  private func complete() {
    if !changed { issue = "没有识别到内容，可以再试一次或输入文字。" }
    cancel()
  }
  private func releaseAudio() {
    engine?.stop()
    engine?.inputNode.removeTap(onBus: 0)
    engine = nil
    audio?.endAudio(); audio = nil
    if ownsSession {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      TrialMediaAudio.configurePlayback()
      ownsSession = false
    }
  }
  func cancel() {
    generation += 1
    limit?.cancel(); limit = nil
    releaseAudio()
    task?.cancel(); task = nil; recognizer = nil
    phase = .idle
  }
}
