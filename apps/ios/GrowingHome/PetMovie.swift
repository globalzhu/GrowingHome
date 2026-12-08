import SwiftUI
import AVFoundation

private final class MovieSurface: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var screen: AVPlayerLayer { layer as! AVPlayerLayer }
    let player = AVQueuePlayer()
    var loop: AVPlayerLooper?
    var status: NSKeyValueObservation?
    var ready: NSKeyValueObservation?
    var currentURL: URL?
    var active = false

    func show(_ url: URL?, playing: Bool, onReady: @escaping (Bool) -> Void) {
        active = playing
        if let url, currentURL != url {
            currentURL = url
            status = nil
            ready = nil
            loop?.disableLooping()
            player.removeAllItems()
            player.isMuted = true
            screen.videoGravity = .resizeAspectFill
            screen.player = player
            let item = AVPlayerItem(url: url)
            loop = AVPlayerLooper(player: player, templateItem: item)
            ready = screen.observe(\.isReadyForDisplay, options: [.initial,.new]) { [weak self] _,_ in
                DispatchQueue.main.async {
                    guard let self, self.currentURL == url, self.screen.isReadyForDisplay else { return }
                    onReady(true)
                }
            }
            status = loop?.observe(\.status, options: [.initial,.new]) { [weak self] loop,_ in
                if loop.status == .failed {
                    DispatchQueue.main.async { if self?.currentURL == url { onReady(false) } }
                }
            }
        }
        if active { player.play() } else { player.pause() }
    }
    func stop() {
        currentURL = nil
        ready = nil
        status = nil
        player.pause()
        loop?.disableLooping()
        player.removeAllItems()
        screen.player = nil
    }
}

private struct MovieLayer: UIViewRepresentable {
    let url: URL?
    let playing: Bool
    let onReady: (Bool) -> Void
    func makeUIView(context: Context) -> MovieSurface { MovieSurface() }
    func updateUIView(_ view: MovieSurface, context: Context) {
        view.show(url, playing: playing, onReady: onReady)
    }
    static func dismantleUIView(_ view: MovieSurface, coordinator: ()) { view.stop() }
}

struct PetMovie: View {
    let clip: URL?
    let playing: Bool
    @State private var ready = false
    @State private var failed = false
    @State private var localReady = false
    static let fallback = Bundle.main.url(forResource: "Bloom", withExtension: "mp4")
    var body: some View {
        ZStack {
            GeometryReader { geo in
                Image("BloomPoster.jpg").resizable().scaledToFill()
                    .frame(width: geo.size.width, height: geo.size.height).clipped()
            }
            if !ready || failed {
                MovieLayer(url: Self.fallback, playing: playing) { localReady = $0 }
                    .opacity(localReady ? 1 : 0)
            }
            if let clip, !failed {
                MovieLayer(url: clip, playing: playing) { ok in
                    ready = ok
                    failed = !ok
                }.opacity(ready ? 1 : 0)
            }
        }
        .overlay {
            LinearGradient(colors: [.black.opacity(0.32), .clear, .clear, .black.opacity(0.72)],
                           startPoint: .top, endPoint: .bottom)
        }
        .overlay(alignment: .bottomLeading) {
            Label(ready && !failed ? "爱宠影像" : "动态插画", systemImage: ready && !failed ? "play.fill" : "sparkles")
                .font(.caption.weight(.medium)).padding(.horizontal, 10).padding(.vertical, 6)
                .background(.black.opacity(0.27), in: Capsule()).foregroundStyle(.white)
                .padding(.leading, 22).padding(.bottom, 168)
        }
        .allowsHitTesting(false)
    }
}
