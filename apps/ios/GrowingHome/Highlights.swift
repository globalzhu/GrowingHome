import SwiftUI
import AVFoundation
import Combine

private func filmText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Highlights", comment: "")
}

private struct Highlight: Decodable, Identifiable, Hashable {
    let id, pet, name, kind, title: String
    let poster, video_url, low_url: URL
    let duration_ms: Int
    let published_ms: Double
}

private struct HighlightPage: Decodable {
    let items: [Highlight]
    let next_cursor: String?
}

@MainActor @Observable private final class HighlightFeed {
    enum Request { case reload, refresh, next }
    var clips: [Highlight] = []
    var selected: String?
    var busy = false
    var failure: Request?
    private var revision = 0
    private var after: String?
    private var pages: [String: String] = [:]
    var index: Int { clips.firstIndex { $0.id == selected } ?? 0 }
    var current: Highlight? { clips.isEmpty ? nil : clips[index] }
    var next: Highlight? { index + 1 < clips.count ? clips[index + 1] : nil }
    var nearEnd: Bool { after != nil && index >= clips.count - 2 }

    func fetch(_ request: Request, park: Park, pet: String?) async {
        if request == .next && (busy || after == nil) { return }
        revision += 1
        let generation = revision
        busy = true
        failure = nil
        defer { if generation == revision { busy = false } }
        let cursor: String
        switch request {
        case .reload: cursor = ""
        case .refresh: cursor = pages[current?.id ?? ""] ?? ""
        case .next: cursor = after ?? ""
        }
        var query: [URLQueryItem] = []
        if let pet { query.append(.init(name: "pet", value: pet)) }
        if !cursor.isEmpty { query.append(.init(name: "cursor", value: cursor)) }
        do {
            let response: HighlightPage = try await park.client.request(.highlights, authenticated: false, query: query)
            guard generation == revision, !Task.isCancelled else { return }
            // Refresh the visible page, including clips reached through older cursors.
            let old = clips.filter { pages[$0.id] == cursor }
            if request == .refresh && old == response.items && (!old.isEmpty || clips.isEmpty) { return }
            let position = index
            let prefix = request == .next ? clips : Array(clips.prefix { pages[$0.id] != cursor })
            var seen = Set(prefix.map(\.id))
            let items = response.items.filter { seen.insert($0.id).inserted }
            pages = pages.filter { seen.contains($0.key) }
            for row in items { pages[row.id] = cursor }
            clips = prefix + items
            after = response.next_cursor
            if request == .reload || clips.isEmpty { selected = clips.first?.id }
            else if !clips.contains(where: { $0.id == selected }) {
                selected = clips[min(position, clips.count - 1)].id
            }
        } catch {
            if generation == revision && !Task.isCancelled { failure = request }
        }
    }
}

// Keep only the visible player and one muted, pre-buffered successor.
@MainActor @Observable private final class HighlightPlayback {
    var player: AVPlayer?
    var activeID: String?
    var paused = false
    var failed = false
    private var source: URL?
    private var warm: AVPlayer?
    private var warmURL: URL?
    private var warming: AnyCancellable?
    private var events: Set<AnyCancellable> = []
    private var useLow = false

    func stop() {
        events.removeAll()
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        source = nil
        activeID = nil
        discardWarm()
    }
    private func discardWarm() {
        warming = nil
        warm?.cancelPendingPrerolls()
        warm?.replaceCurrentItem(with: nil)
        warm = nil
        warmURL = nil
    }
    func prepare(_ clip: Highlight, next: Highlight?, low: Bool, retry: Bool = false) {
        if activeID != clip.id {
            paused = false
            useLow = false
        }
        let url = low || useLow ? clip.low_url : clip.video_url
        if source != url || activeID != clip.id || retry {
            events.removeAll()
            player?.pause()
            player?.replaceCurrentItem(with: nil)
            let live: AVPlayer
            if let prepared = warm, warmURL == url, prepared.status != .failed {
                warming = nil
                prepared.cancelPendingPrerolls()
                live = prepared
                warm = nil
                warmURL = nil
            } else { live = AVPlayer(url: url) }
            activeID = clip.id
            player = live
            source = url
            failed = false
            live.isMuted = true
            live.actionAtItemEnd = .pause
            if let item = live.currentItem {
                observe(item, clip: clip, next: next)
            }
            if !paused { live.play() }
        }
        let preload = (low || useLow) ? next?.low_url : next?.video_url
        guard preload != warmURL else { return }
        discardWarm()
        if let preload {
            let item = AVPlayerItem(url: preload)
            item.preferredForwardBufferDuration = 3
            let upcoming = AVPlayer(playerItem: item)
            upcoming.isMuted = true
            warmURL = preload
            warm = upcoming
            warming = upcoming.publisher(for: \.status).filter { $0 == .readyToPlay }.first()
                .receive(on: DispatchQueue.main).sink { [weak self, weak upcoming] _ in
                    guard let upcoming, self?.warm === upcoming, upcoming.status == .readyToPlay else { return }
                    upcoming.preroll(atRate: 1) { _ in }
                }
        }
    }
    private func observe(_ item: AVPlayerItem, clip: Highlight, next: Highlight?) {
        let center = NotificationCenter.default
        center.publisher(for: AVPlayerItem.didPlayToEndTimeNotification, object: item)
            .receive(on: DispatchQueue.main).sink { [weak self, weak item] _ in
                guard let self, let item, self.player?.currentItem === item, !self.paused else { return }
                self.player?.seek(to: .zero)
                self.player?.play()
            }.store(in: &events)
        let error = item.publisher(for: \.status).filter { $0 == .failed }.map { _ in () }
        let ended = center.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification, object: item).map { _ in () }
        let stall = center.publisher(for: AVPlayerItem.playbackStalledNotification, object: item).map { _ in () }
        Publishers.Merge3(error.map { true }, ended.map { true }, stall.map { false })
            .receive(on: DispatchQueue.main).sink { [weak self, weak item] fatal in
                guard let self, let item, self.player?.currentItem === item else { return }
                if self.source != clip.low_url {
                    self.useLow = true
                    self.prepare(clip, next: next, low: true)
                } else if fatal {
                    self.player?.pause()
                    self.failed = true
                }
            }.store(in: &events)
    }
    func togglePause() {
        paused.toggle()
        if paused { player?.pause() } else { player?.play() }
    }
}

#if os(iOS)
private struct HighlightSurface: UIViewRepresentable {
    final class Surface: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
    }
    let player: AVPlayer
    func makeUIView(context: Context) -> Surface {
        let surface = Surface()
        surface.isOpaque = false
        (surface.layer as? AVPlayerLayer)?.videoGravity = .resizeAspectFill
        return surface
    }
    func updateUIView(_ surface: Surface, context: Context) { (surface.layer as? AVPlayerLayer)?.player = player }
    static func dismantleUIView(_ surface: Surface, coordinator: ()) { (surface.layer as? AVPlayerLayer)?.player = nil }
}
#else
private struct HighlightSurface: NSViewRepresentable {
    let player: AVPlayer
    func makeNSView(context: Context) -> NSView {
        let surface = NSView()
        let layer = AVPlayerLayer()
        layer.videoGravity = .resizeAspectFill
        surface.layer = layer
        surface.wantsLayer = true
        return surface
    }
    func updateNSView(_ surface: NSView, context: Context) { (surface.layer as? AVPlayerLayer)?.player = player }
}
#endif

struct HighlightsLink: View {
    var pet: String? = nil
    var body: some View {
        NavigationLink { HighlightsView(pet: pet) } label: {
            HStack(spacing: 14) {
                Image(systemName: "play.rectangle.fill").font(.title2).foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 4) {
                    Text(filmText("title")).font(.headline)
                    Text(filmText("intro")).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "chevron.right").foregroundStyle(.secondary)
            }.padding().background(.orange.opacity(0.10), in: .rect(cornerRadius: 20))
        }.buttonStyle(.plain)
    }
}

struct HighlightsView: View {
    var pet: String? = nil
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var feed = HighlightFeed()
    @State private var playback = HighlightPlayback()
    @State private var visible = false
    @State private var checked = false
    @State private var destination: Resident?
    @State private var roomFailed = false
    @State private var entering = false
    private var running: Bool { visible && phase == .active && !park.offline }

    private func play() {
        guard running, checked, let clip = feed.current else { playback.stop(); return }
        playback.prepare(clip, next: feed.next, low: park.expensiveNetwork)
    }
    private func update(_ request: HighlightFeed.Request) async {
        await feed.fetch(request, park: park, pet: pet)
        guard running, !Task.isCancelled else { return }
        if feed.failure == nil { checked = true }
        play()
    }
    private func start() async {
        guard running else { return }
        await update(.refresh)
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            if !feed.busy { await update(.refresh) }
        }
    }
    private func enter(_ clip: Highlight) {
        guard !entering else { return }
        if let resident = park.pets.first(where: { $0.id == clip.pet }) { destination = resident; return }
        entering = true
        Task {
            defer { entering = false }
            do {
                let resident: Resident = try await park.client.request(.pet, id: clip.pet, authenticated: false)
                if running && clip.id == feed.current?.id { destination = resident }
            } catch { if running && clip.id == feed.current?.id { roomFailed = true } }
        }
    }
    @ViewBuilder private func slide(_ clip: Highlight) -> some View {
        ZStack {
            Color.black
            AsyncImage(url: clip.poster) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                Color.black
            }.containerRelativeFrame([.horizontal, .vertical]).clipped()
            if clip.id == playback.activeID, let player = playback.player {
                HighlightSurface(player: player)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
            LinearGradient(colors: [.black.opacity(0.48), .clear, .clear, .black.opacity(0.8)],
                           startPoint: .top, endPoint: .bottom)
            if playback.activeID == clip.id {
                if playback.failed {
                    Button(filmText("retryVideo")) {
                        Task {
                            await update(.refresh)
                            guard running, feed.current?.id == clip.id, feed.failure == nil else { return }
                            playback.prepare(clip, next: feed.next, low: true, retry: true)
                        }
                    }.buttonStyle(.borderedProminent)
                } else {
                    Button { playback.togglePause() } label: {
                        ZStack {
                            Color.clear.contentShape(Rectangle())
                            if playback.paused {
                                Image(systemName: "play.fill").font(.title).padding(22).background(.black.opacity(0.48), in: Circle())
                            }
                        }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    }.buttonStyle(.plain).accessibilityLabel(filmText(playback.paused ? "play" : "pause"))
                }
            }
        }
        .containerRelativeFrame([.horizontal, .vertical])
        .clipped()
        .accessibilityHidden(clip.id != feed.current?.id)
    }
    private var header: some View {
        HStack {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left").frame(width: 44, height: 44)
            }.accessibilityLabel(filmText("back"))
            Spacer()
            Text(filmText("title")).font(.headline)
            Spacer()
            Button { Task { await update(.reload) } } label: {
                Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
            }.disabled(feed.busy || !running).accessibilityLabel(filmText("refresh"))
        }.padding(.horizontal, 8)
    }
    private func caption(_ clip: Highlight) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(filmText("kind." + clip.kind))
                Text("·")
                Text(String(format: filmText("seconds"), Int(ceil(Double(clip.duration_ms) / 1000))))
                Spacer()
                Text(filmText("simulation"))
            }.font(.caption.bold())
            Text(verbatim: clip.title).font(.title2.bold()).lineLimit(4)
            HStack {
                Text(clip.name).font(.headline)
                Button { enter(clip) } label: {
                    Label(filmText("visit"), systemImage: "arrow.up.right")
                        .font(.subheadline.bold()).padding(.horizontal, 18).frame(minHeight: 44)
                        .background(.orange, in: Capsule()).foregroundStyle(.black)
                }.disabled(entering || !running)
                Spacer()
                if feed.next != nil {
                    Button {
                        withAnimation { feed.selected = feed.next?.id }
                    } label: { Image(systemName: "chevron.down").frame(width: 44, height: 44) }
                        .accessibilityLabel(filmText("next"))
                }
            }
        }.padding(.horizontal, 22).padding(.bottom, 18).shadow(color: .black.opacity(0.4), radius: 4)
    }
    private var stream: some View {
        @Bindable var feed = feed
        return ScrollView(.vertical) {
            LazyVStack(spacing: 0) {
                ForEach(feed.clips) { clip in slide(clip).id(clip.id) }
            }.scrollTargetLayout()
        }
        .scrollIndicators(.hidden)
        .scrollTargetBehavior(.paging)
        .scrollPosition(id: $feed.selected)
        .ignoresSafeArea()
    }
    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if !feed.clips.isEmpty && checked { stream }
            else if feed.busy { ProgressView().tint(.white) }
            else if feed.failure == nil && !park.offline {
                Label(filmText("empty"), systemImage: "film").multilineTextAlignment(.center).padding()
            }
            VStack(spacing: 10) {
                header
                if park.offline {
                    Label(filmText("offline"), systemImage: "wifi.slash")
                } else if let request = feed.failure {
                    Button(filmText(request == .next ? "retryNext" : "retry")) { Task { await update(request) } }
                        .buttonStyle(.borderedProminent)
                } else if feed.busy && checked { ProgressView().tint(.white) }
                Spacer()
                if let clip = feed.current, checked { caption(clip) }
            }
        }
        .foregroundStyle(.white).buttonStyle(.plain)
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar, .tabBar)
        #endif
        .onAppear { visible = true }
        .onDisappear { visible = false; checked = false; playback.stop() }
        .onChange(of: running) { if !running { checked = false; playback.stop() } }
        .task(id: running) { await start() }
        .onChange(of: park.expensiveNetwork) { play() }
        .onChange(of: feed.selected) {
            play()
            if running, feed.nearEnd, !feed.busy, feed.failure == nil { Task { await update(.next) } }
        }
        .navigationDestination(item: $destination) { Room(pet: $0) }
        .alert(filmText("unavailable"), isPresented: $roomFailed) { Button(filmText("done")) {} }
    }
}
