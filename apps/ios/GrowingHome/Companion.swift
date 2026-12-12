import Foundation

/// All inputs use monotonic uptime. Only intervals bounded by playback events accrue time.
struct CompanionClock {
    enum State { case waiting, running, paused, interrupted, finished }
    enum Event { case playing, buffering, tick, pause, resume, interrupt, finish }

    static let length = 25 * 60
    private static let second: UInt64 = 1_000_000_000
    private static let limit = UInt64(length) * second
    private var previous: UInt64?
    private(set) var elapsed: UInt64 = 0
    private(set) var state: State = .waiting
    var seconds: Int { Int(elapsed / Self.second) }
    var remaining: Int { Self.length - seconds }
    var minutes: Int { seconds / 60 }
    var complete: Bool { remaining == 0 }

    mutating func send(_ event: Event, at time: UInt64) {
        guard state != .finished else { return }
        let last = previous ?? time
        let now = max(time, last)
        previous = now
        if state == .running {
            elapsed += min(now - last, Self.limit - elapsed)
            if complete { state = .finished; return }
        }
        switch event {
        case .playing where state == .waiting: state = .running
        case .buffering where state == .running: state = .waiting
        case .pause: state = .paused
        case .interrupt where state != .paused: state = .interrupted
        case .resume where state == .paused || state == .interrupted: state = .waiting
        case .finish: state = .finished
        default: break
        }
    }
}

#if !COMPANION_TEST
import SwiftUI
import AVKit
import Combine
#if os(iOS)
import UIKit
#endif

private func companionText(_ key: String, _ arguments: CVarArg...) -> String {
    let text = NSLocalizedString(key, tableName: "Companion", comment: "")
    return arguments.isEmpty ? text : String(format: text, locale: .current, arguments: arguments)
}

struct CompanionButton: View {
    @Binding var isPresented: Bool

    var body: some View {
        Button { isPresented = true } label: {
            Label(companionText("start"), systemImage: "timer")
                .frame(minHeight: 44)
        }
        .accessibilityHint(companionText("startHint"))
    }
}

extension View {
    func companionMode(isPresented: Binding<Bool>, pet: Resident, player: AVPlayer?, online: Bool) -> some View {
        self
            .allowsHitTesting(!isPresented.wrappedValue)
            .accessibilityHidden(isPresented.wrappedValue)
            .overlay {
                if isPresented.wrappedValue {
                    CompanionSession(pet: pet, player: player, online: online, isPresented: isPresented)
                        .id(pet.id)
                }
            }
            #if os(iOS)
            .toolbar(isPresented.wrappedValue ? .hidden : .automatic, for: .navigationBar, .tabBar)
            .statusBarHidden(isPresented.wrappedValue)
            #endif
    }
}

#if os(iOS)
final class CompanionSurface: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var video: AVPlayerLayer { layer as! AVPlayerLayer }
}

struct CompanionVideo: UIViewRepresentable {
    let player: AVPlayer
    var fill = false
    func makeUIView(context: Context) -> CompanionSurface {
        let surface = CompanionSurface()
        surface.video.videoGravity = fill ? .resizeAspectFill : .resizeAspect
        surface.video.player = player
        return surface
    }
    func updateUIView(_ view: CompanionSurface, context: Context) {
        view.video.videoGravity = fill ? .resizeAspectFill : .resizeAspect
        if view.video.player !== player { view.video.player = player }
    }
    static func dismantleUIView(_ view: CompanionSurface, coordinator: ()) { view.video.player = nil }
}
#else
struct CompanionVideo: View {
    let player: AVPlayer
    var fill = false
    var body: some View { VideoPlayer(player: player).allowsHitTesting(false) }
}
#endif

private enum Ambience: String, CaseIterable {
    case silence, rain, fire
    var icon: String {
        switch self {
        case .silence: "speaker.slash"
        case .rain: "cloud.rain"
        case .fire: "flame"
        }
    }
}

/// A quiet, non-tonal noise bed with irregular droplets or short crackles.
/// No stream audio, microphone, external files or network access.
@MainActor private final class CompanionNoise {
    private var engine: AVAudioEngine?
    private var node: AVAudioPlayerNode?
    private var current = Ambience.silence

    func stop() {
        node?.stop()
        engine?.stop()
        engine = nil
        node = nil
        current = .silence
    }

    func play(_ choice: Ambience) throws {
        guard choice != current else { return }
        stop()
        guard choice != .silence else { return }
        let frames: AVAudioFrameCount = 22_050 * 9
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 22_050, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
              let samples = buffer.floatChannelData?[0] else { throw CocoaError(.coderInvalidValue) }
        buffer.frameLength = frames
        var seed = UInt64.random(in: 1...UInt64.max)
        func random() -> Float {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return Float(seed >> 40) / 16_777_216
        }
        var wash: Float = 0
        var crackle: Float = 0
        let rain = choice == .rain
        for i in 0..<Int(frames) {
            let noise = random() * 2 - 1
            wash += (noise - wash) * (rain ? 0.44 : 0.045)
            if random() < (rain ? 0.0013 : 0.00038) { crackle = random() * (rain ? 0.034 : 0.11) }
            crackle *= rain ? 0.992 : 0.963
            let edge = min(1, Float(min(i, Int(frames) - i - 1)) / 128)
            samples[i] = (wash * (rain ? 0.075 : 0.12) + noise * crackle) * edge
        }
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.ambient, mode: .default)
        try session.setActive(true)
        #endif
        let engine = AVAudioEngine()
        let node = AVAudioPlayerNode()
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        node.scheduleBuffer(buffer, at: nil, options: .loops)
        try engine.start()
        node.play()
        self.engine = engine
        self.node = node
        current = choice
    }
}

private struct CompanionSession: View {
    let pet: Resident
    let player: AVPlayer?
    let online: Bool
    @Binding var isPresented: Bool
    @Environment(\.scenePhase) private var phase
    @State private var clock = CompanionClock()
    @State private var choice = Ambience.silence
    @State private var audio = CompanionNoise()
    @State private var soundError = false
    @State private var ended: Date?
    @State private var exported: Image?
    @State private var originalIdleSetting: Bool?
    @AccessibilityFocusState private var summaryFocused: Bool

    private var live: Bool { online && pet.health == "active" && player != nil }
    private var eligible: Bool { live && phase == .active }
    private var paused: Bool { clock.state == .paused || clock.state == .interrupted }
    private var message: String {
        if pet.health != "active" { return companionText("rest", pet.name) }
        if !live { return companionText("offline") }
        switch clock.state {
        case .waiting: return companionText("waiting")
        case .interrupted: return companionText("interrupted")
        case .paused: return companionText("paused")
        default: return companionText("with", pet.name)
        }
    }

    private struct PlaybackKey: Equatable {
        let source: ObjectIdentifier?
        let eligible: Bool
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if clock.state == .finished {
                result
            } else {
                if live, let player {
                    CompanionVideo(player: player).ignoresSafeArea()
                        .accessibilityHidden(true)
                }
                VStack(spacing: 0) {
                    HStack {
                        Label(pet.name, systemImage: "pawprint.fill").font(.headline).lineLimit(2)
                        Spacer()
                        Button { send(.finish) } label: {
                            Label(companionText("end"), systemImage: "xmark")
                                .frame(minWidth: 44, minHeight: 44)
                        }
                    }
                    .padding(.horizontal).padding(.vertical, 6)
                    .background(.black.opacity(0.72))
                    Spacer(minLength: 0)
                    controls
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(.white)
        .tint(.white)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { close() }
        .task(id: PlaybackKey(source: player.map(ObjectIdentifier.init), eligible: eligible)) {
            guard eligible, let player else { send(.interrupt); return }
            if paused || clock.state == .finished { player.pause() }
            else { player.play() }
            for await status in player.publisher(for: \.timeControlStatus).values {
                guard !Task.isCancelled, isPresented else { return }
                if status == .playing {
                    if paused || clock.state == .finished { player.pause() }
                    else { send(.playing) }
                } else if status == .paused && !paused {
                    send(.interrupt)
                } else { send(.buffering) }
            }
        }
        .task(id: clock.state) {
            guard clock.state == .running else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard !Task.isCancelled else { return }
                send(player?.timeControlStatus == .playing ? .tick : .buffering)
            }
        }
        .onChange(of: phase) { _, new in if new != .active { send(.interrupt) } }
        .onChange(of: choice) { _, _ in updateSound() }
        .onDisappear {
            if isPresented { send(.interrupt) }
            audio.stop()
            keepAwake(false)
        }
        #if os(iOS)
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
            if let raw = event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
               raw == AVAudioSession.InterruptionType.began.rawValue { send(.interrupt) }
        }
        #endif
    }

    private var controls: some View {
        VStack(spacing: 8) {
            Text(message).font(.subheadline.weight(.semibold)).multilineTextAlignment(.center)
            ProgressView(value: Double(clock.seconds), total: Double(CompanionClock.length))
                .tint(.mint).accessibilityHidden(true)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { countdown; Spacer(); ambient; pauseButton }
                VStack(spacing: 6) { countdown; HStack { ambient; pauseButton } }
            }
            if soundError { Text(companionText("audioError")).font(.caption) }
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
        .background(.black.opacity(0.8))
    }

    private var countdown: some View {
        Text(String(format: "%02d:%02d", clock.remaining / 60, clock.remaining % 60))
            .font(.title.monospacedDigit().bold())
            .fixedSize()
            .accessibilityLabel(companionText("remaining", clock.remaining / 60, clock.remaining % 60))
    }

    private var ambient: some View {
        Menu {
            Picker(companionText("sound"), selection: $choice) {
                ForEach(Ambience.allCases, id: \.self) { value in
                    Label(companionText(value.rawValue), systemImage: value.icon).tag(value)
                }
            }
        } label: {
            Label(companionText(choice.rawValue), systemImage: choice.icon)
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel(companionText("sound"))
        .accessibilityValue(companionText(choice.rawValue))
    }

    private var pauseButton: some View {
        Button {
            if paused {
                guard eligible else { return }
                send(.resume)
                player?.play()
                if player?.timeControlStatus == .playing { send(.playing) }
            } else { send(.pause) }
        } label: {
            Label(companionText(paused ? "resume" : "pause"), systemImage: paused ? "play.fill" : "pause.fill")
                .frame(minWidth: 44, minHeight: 44)
        }
        .disabled(!eligible)
    }

    private var result: some View {
        ScrollView {
            VStack(spacing: 24) {
                card
                    .accessibilityFocused($summaryFocused)
                if let exported {
                    ShareLink(item: exported, preview: SharePreview(String(localized: "brand.name"), image: exported)) {
                        Label(companionText("share"), systemImage: "square.and.arrow.up")
                    }
                }
                Button(companionText("return"), action: close).buttonStyle(.bordered)
            }.padding(24).frame(maxWidth: .infinity)
        }
        .task {
            summaryFocused = true
            let renderer = ImageRenderer(content: card.environment(\.dynamicTypeSize, .large).frame(width: 380).padding(16).background(.white))
            renderer.scale = 3
            if let cg = renderer.cgImage { exported = Image(decorative: cg, scale: 1) }
        }
    }

    private var card: some View {
        CompanionCard(name: pet.name, minutes: clock.minutes, complete: clock.complete, date: ended ?? Date())
    }

    private func send(_ event: CompanionClock.Event) {
        let before = clock.state
        clock.send(event, at: DispatchTime.now().uptimeNanoseconds)
        guard before != clock.state else { return }
        if paused || clock.state == .finished { player?.pause() }
        if clock.state == .finished { ended = Date() }
        keepAwake(clock.state == .running)
        updateSound()
    }

    private func updateSound() {
        soundError = false
        do { try audio.play(clock.state == .running ? choice : .silence) }
        catch { audio.stop(); soundError = true }
    }

    private func keepAwake(_ on: Bool) {
        #if os(iOS)
        if on {
            if originalIdleSetting == nil { originalIdleSetting = UIApplication.shared.isIdleTimerDisabled }
            UIApplication.shared.isIdleTimerDisabled = true
        } else if let previous = originalIdleSetting {
            UIApplication.shared.isIdleTimerDisabled = previous
            originalIdleSetting = nil
        }
        #endif
    }

    private func close() {
        audio.stop()
        keepAwake(false)
        isPresented = false
        if eligible { player?.play() }
    }
}

private struct CompanionCard: View {
    let name: String
    let minutes: Int
    let complete: Bool
    let date: Date

    var body: some View {
        VStack(spacing: 20) {
            Label(String(localized: "brand.name"), systemImage: "leaf.fill").font(.headline)
            ZStack {
                Circle().fill(.white.opacity(0.7))
                Image(systemName: "pawprint.fill").font(.system(size: 54))
                    .foregroundStyle(Color(red: 0.24, green: 0.46, blue: 0.36))
            }.frame(width: 102, height: 102).accessibilityHidden(true)
            Text(companionText(complete ? "completed" : "ended")).font(.subheadline)
            Text(minutes == 0 ? companionText("brief", name) : companionText(minutes == 1 ? "minute" : "minutes", name, minutes))
                .font(.title.bold()).multilineTextAlignment(.center)
            Text(date, format: .dateTime.year().month(.wide).day()).font(.subheadline)
        }
        .foregroundStyle(Color(red: 0.09, green: 0.24, blue: 0.20))
        .padding(28).frame(maxWidth: 420)
        .background(LinearGradient(colors: [Color(red: 0.84, green: 0.95, blue: 0.89), Color(red: 1, green: 0.93, blue: 0.77)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing), in: .rect(cornerRadius: 30))
        .accessibilityElement(children: .combine)
    }
}
#endif
