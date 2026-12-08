import SwiftUI
import AVKit
import ImageIO

private func plaza(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Community", comment: "")
}

private func communityError(_ error: Error) -> String {
    guard let api = error as? APIError else { return error.localizedDescription }
    if api.error.code == "NOT_FOUND" { return plaza("unavailable") }
    let translated = api.localizedDescription
    return translated == api.error.code ? plaza("actionFailed") : translated
}

private struct Contribution: Decodable, Identifiable {
    let id, pet, zone, body, nickname, state: String
    let ts: Double
    let author_id, official, category, attachment: String?
    let video_url: URL?
    let mine, liked, following: Bool
    let likes, comments: Int
    var published: Bool { state == "published" }
}

private struct FeedFilter: Hashable {
    var scope = "all"
    var zone = ""
    var pet = ""
}

private struct Submission: Decodable { let id, state: String }
private struct CommunityPage<Item: Decodable>: Decodable { let items: [Item]; let next_cursor: String? }

@MainActor @Observable private final class FeedPage {
    var rows: [Contribution] = []
    var cursor: String?
    var loading = false
    var retryMore: Bool?
    var freshPage = 0
    private var revision = 0

    func load(_ park: Park, filter: FeedFilter = FeedFilter(), post: String? = nil,
              more: Bool = false, reset: Bool = false) async {
        if more && (loading || cursor == nil) { return }
        revision += 1
        let current = revision
        if reset { rows = []; cursor = nil }
        loading = true
        retryMore = nil
        defer { if revision == current { loading = false } }
        let member = park.profile?.guest == false
        let op: Operation = post == nil ? (member ? .memberFeed : .feed) : (member ? .memberComments : .comments)
        var query: [URLQueryItem] = []
        if post == nil {
            query.append(.init(name: "scope", value: filter.scope))
            if !filter.zone.isEmpty { query.append(.init(name: "zone", value: filter.zone)) }
            if !filter.pet.isEmpty { query.append(.init(name: "pet", value: filter.pet)) }
        }
        if more, let cursor { query.append(.init(name: "cursor", value: cursor)) }
        do {
            let result: CommunityPage<Contribution> = try await park.client.request(
                op, id: post ?? "", authenticated: member, query: query)
            guard current == revision, !Task.isCancelled else { return }
            var seen = Set(more ? rows.map(\.id) : [])
            rows = (more ? rows : []) + result.items.filter { seen.insert($0.id).inserted }
            cursor = result.next_cursor
            if !more { freshPage += 1 }
        } catch {
            if current == revision && !Task.isCancelled { retryMore = more }
        }
    }
}

// A single instance per account keeps optimistic changes in sync across comments and the feed.
@MainActor @Observable private final class FeedActions {
    var likes: [String: Bool] = [:]
    var follows: [String: Bool] = [:]
    var removed: Set<String> = []
    var blocked: Set<String> = []
    var inFlight: Set<String> = []
    var reload = 0
    func visible(_ row: Contribution) -> Bool {
        !removed.contains(row.id) && !blocked.contains(row.author_id ?? "")
    }
    func following(_ row: Contribution) -> Bool { follows[row.author_id ?? ""] ?? row.following }

    // The server is authoritative after a refresh, including changes made in other tabs.
    func reconcile(_ rows: [Contribution]) {
        for row in rows {
            if !inFlight.contains(row.id) { likes[row.id] = nil }
            if let id = row.author_id, !inFlight.contains(id) {
                follows[id] = nil
                blocked.remove(id)
            }
        }
    }

    func toggleFollow(_ id: String, wasFollowing: Bool, park: Park) async throws {
        guard inFlight.insert(id).inserted else { return }
        defer { inFlight.remove(id) }
        follows[id] = !wasFollowing
        do {
            let _: Empty = try await park.client.request(wasFollowing ? .unfollowUser : .followUser,
                                                       id: id, body: wasFollowing ? nil : payload())
        } catch { follows[id] = wasFollowing; throw error }
    }
    func toggleLike(_ row: Contribution, park: Park) async throws {
        guard inFlight.insert(row.id).inserted else { return }
        defer { inFlight.remove(row.id) }
        let old = likes[row.id] ?? row.liked
        likes[row.id] = !old
        do {
            let _: Empty = try await park.client.request(old ? .unlike : .like, id: row.id, body: old ? nil : payload())
        } catch { likes[row.id] = old; throw error }
    }
}

struct CommunityView: View {
    @Environment(Park.self) private var park
    var body: some View {
        PlazaFeed(member: park.profile?.guest == false)
            .id((park.profile?.id ?? "") + (park.profile?.guest == false ? "/member" : "/guest"))
    }
}

private struct PlazaFeed: View {
    let member: Bool
    @Environment(Park.self) private var park
    @State private var filter = FeedFilter()
    @State private var page = FeedPage()
    @State private var actions = FeedActions()
    @State private var composing = false
    @State private var settings = false
    @State private var notice = ""
    private var residents: [Resident] { park.pets.filter { filter.zone.isEmpty || filter.zone == $0.zone } }
    private var rows: [Contribution] {
        page.rows.filter { row in
            actions.visible(row) && (filter.scope != "following" || actions.following(row)
                || actions.inFlight.contains(row.author_id ?? ""))
        }
    }
    private var filters: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker(plaza("source"), selection: $filter.scope) {
                ForEach(member ? ["all", "official", "following", "mine"] : ["all", "official"], id: \.self) {
                    Text(plaza($0)).tag($0)
                }
            }.pickerStyle(.segmented)
            HStack {
                Picker(plaza("zone"), selection: Binding(get: { filter.zone }, set: {
                    filter = FeedFilter(scope: filter.scope, zone: $0)
                })) {
                    Text(plaza("zones")).tag("")
                    ForEach(Set(park.pets.map(\.zone)).sorted(), id: \.self) { Text(LocalizedStringKey($0)).tag($0) }
                }
                Spacer()
                Picker(plaza("resident"), selection: $filter.pet) {
                    Text(plaza("residents")).tag("")
                    ForEach(residents) { Text($0.name).tag($0.id) }
                }
            }.pickerStyle(.menu).labelsHidden()
        }
    }
    var body: some View {
        List {
            Section {
                if member {
                    NavigationLink { CircleDirectory() } label: { Label(plaza("circles"), systemImage: "person.3.fill") }
                } else {
                    Button { park.selectedTab = 4 } label: { Label(plaza("guest"), systemImage: "person.crop.circle") }
                }
                filters
                if !notice.isEmpty {
                    HStack { Text(notice).font(.callout); Spacer(); Button(plaza("close")) { notice = "" } }
                }
            }
            ForEach(rows) { row in
                CommunityRow(row: row, actions: actions, isComment: false)
            }
            PageFooter(page: page, empty: rows.isEmpty, emptyText: plaza("empty")) { more in
                await page.load(park, filter: filter, more: more)
            }
        }
        .navigationTitle(plaza("title"))
        .toolbar {
            if member {
                Button { settings = true } label: { Label(plaza("settings"), systemImage: "person.crop.circle.badge.checkmark") }
                Button { composing = true } label: { Label(plaza("compose"), systemImage: "square.and.pencil") }
                    .disabled(park.offline || park.pets.isEmpty)
            }
        }
        .sheet(isPresented: $composing) {
            PostComposer(pet: filter.pet.isEmpty ? residents.first?.id ?? "" : filter.pet) {
                notice = plaza("pending")
                if filter.scope == "mine" { actions.reload += 1 }
            }
        }
        .sheet(isPresented: $settings) { GardenSettings(actions: actions) }
        .task(id: filter) { await page.load(park, filter: filter, reset: true) }
        .onReceive(NotificationCenter.default.publisher(for:Notification.Name("ghCommunityChanged"))){_ in actions.reload += 1}
        .onChange(of: page.freshPage) { actions.reconcile(page.rows) }
        .onChange(of: actions.reload) { Task { await page.load(park, filter: filter) } }
        .onChange(of: park.offline) { if !park.offline { Task { await page.load(park, filter: filter) } } }
        .refreshable { await page.load(park, filter: filter) }
    }
}

private struct PageFooter: View {
    let page: FeedPage
    let empty: Bool
    let emptyText: String
    let fetch: @MainActor (Bool) async -> Void
    var body: some View {
        if page.loading { HStack { Spacer(); ProgressView(); Spacer() } }
        else if let more = page.retryMore {
            HStack { Text(plaza("failed")); Spacer(); Button(plaza("retry")) { Task { await fetch(more) } } }
        } else if page.cursor != nil {
            Button(plaza("more")) { Task { await fetch(true) } }
        } else if empty {
            Text(emptyText).foregroundStyle(.secondary)
        }
    }
}

private struct CommunityRow: View {
    let row: Contribution
    let actions: FeedActions
    let isComment: Bool
    @Environment(Park.self) private var park
    @State private var report = false
    @State private var deleting = false
    @State private var blocking = false
    @State private var comments = false
    @State private var profile = false
    @State private var message = ""
    @State private var submitting = false
    private var member: Bool { park.profile?.guest == false }
    private var liked: Bool { actions.likes[row.id] ?? row.liked }
    private var count: Int { max(0, row.likes + (liked ? 1 : 0) - (row.liked ? 1 : 0)) }
    private func perform(_ work: @escaping @MainActor () async throws -> Void) {
        guard !submitting else { return }
        submitting = true
        message = ""
        Task {
            defer { submitting = false }
            do { try await work() } catch { message = communityError(error) }
        }
    }
    @ViewBuilder private var author: some View {
        if let id = row.author_id, member {
            Button { profile = true } label: {
                Label(row.nickname, systemImage: "person.crop.circle").font(.headline).lineLimit(2)
            }
            .sheet(isPresented: $profile) {
                NavigationStack { CommunityGarden(authorID: id, actions: actions).toolbar { CloseSheet() } }
            }
            Spacer()
            Button(plaza(actions.following(row) ? "unfollow" : "follow")) {
                perform { try await actions.toggleFollow(id, wasFollowing: actions.following(row), park: park) }
            }.font(.subheadline).disabled(actions.inFlight.contains(id) || park.offline || submitting)
        } else {
            Text(row.nickname).font(.headline)
            if let role = row.official {
                Label(plaza("role." + role), systemImage: "checkmark.seal.fill")
                    .font(.caption.bold()).foregroundStyle(.teal)
            }
            Spacer()
        }
    }
    private var menu: some View {
        Menu {
            if row.mine {
                Button(plaza("delete"), role: .destructive) { deleting = true }
            } else {
                Button(plaza("report")) { report = true }
                if row.author_id != nil { Button(plaza("block"), role: .destructive) { blocking = true } }
            }
        } label: { Label(plaza("actions"), systemImage: "ellipsis.circle").labelStyle(.iconOnly) }
        .disabled(park.offline || submitting)
        .confirmationDialog(plaza("report"), isPresented: $report, titleVisibility: .visible) {
            ForEach(["spam", "abuse", "privacy", "other"], id: \.self) { reason in
                Button(plaza(reason)) {
                    perform {
                        let _: Empty = try await park.client.request(.report, body: payload(["post_id": row.id, "reason": reason]))
                        message = plaza("reported")
                    }
                }
            }
        }
        .confirmationDialog(plaza("confirmDelete"), isPresented: $deleting, titleVisibility: .visible) {
            Button(plaza("delete"), role: .destructive) {
                perform {
                    let _: Empty = try await park.client.request(.removePost, id: row.id)
                    actions.removed.insert(row.id)
                    if isComment { actions.reload += 1 }
                }
            }
        }
        .confirmationDialog(plaza("confirmBlock"), isPresented: $blocking, titleVisibility: .visible) {
            Button(plaza("block"), role: .destructive) {
                perform {
                    guard let id = row.author_id else { return }
                    let _: Empty = try await park.client.request(.hideAuthor, id: row.id, body: payload())
                    actions.blocked.insert(id)
                    actions.follows[id] = false
                    actions.reload += 1
                }
            }
        }
    }
    private var interaction: some View {
        HStack(spacing: 22) {
            Button {
                perform { try await actions.toggleLike(row, park: park) }
            } label: {
                Label(String(count), systemImage: liked ? "heart.fill" : "heart")
                    .foregroundStyle(liked ? Color.pink : Color.secondary)
            }
            .accessibilityLabel(plaza(liked ? "unlike" : "like")).accessibilityValue(String(count))
            .disabled(!member || park.offline || submitting || actions.inFlight.contains(row.id))
            Button { comments = true } label: { Label(String(row.comments), systemImage: "bubble.left") }
                .accessibilityLabel(plaza("comments")).accessibilityValue(String(row.comments))
                .sheet(isPresented: $comments) { CommentThread(post: row, actions: actions) }
            Spacer()
            if let url = ShareRoute.post(id: row.id) {
                ShareLink(item: url) { Label(plaza("share"), systemImage: "square.and.arrow.up").labelStyle(.iconOnly) }
            }
        }.font(.subheadline)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack { author; if member { menu } }
            HStack {
                if !isComment {
                    Text(park.pets.first { $0.id == row.pet }?.name ?? row.pet)
                    Text(LocalizedStringKey(row.zone))
                    if let category = row.category { Text(plaza("category." + category)) }
                }
                Text(Date(timeIntervalSince1970: row.ts / 1000), format: .dateTime.month().day().hour().minute())
            }.font(.caption).foregroundStyle(.secondary)
            Text(verbatim: row.body).fixedSize(horizontal: false, vertical: true)
            if row.published {
                if row.attachment == "photo" { CommunityPhoto(id: row.id, published: true) }
                if row.attachment == "video", let url = row.video_url { CommunityClip(url: url) }
                if !isComment { interaction }
            } else {
                Label(plaza(row.state == "pending" ? "pending" : "rejected"), systemImage: "eye.slash").font(.caption)
            }
            if !message.isEmpty { Text(message).font(.callout) }
        }.padding(.vertical, 6).buttonStyle(.borderless)
    }
}

private struct CloseSheet: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View { Button(plaza("close")) { dismiss() } }
}

private struct CommentThread: View {
    let post: Contribution
    let actions: FeedActions
    @Environment(Park.self) private var park
    @State private var page = FeedPage()
    @State private var draft = ""
    @State private var sending = false
    @State private var feedback = ""
    private var rows: [Contribution] { page.rows.filter { actions.visible($0) } }
    private var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func send() {
        guard !sending, !text.isEmpty, text.utf16.count <= 300 else { return }
        sending = true
        feedback = ""
        let saved = draft, body = text
        Task {
            defer { sending = false }
            do {
                let _: Submission = try await park.client.request(.comment, id: post.id, body: payload(["body": body]))
                if draft == saved { draft = "" }
                feedback = plaza("pending")
            } catch { feedback = communityError(error) }
        }
    }
    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !feedback.isEmpty { Text(feedback).font(.callout) }
            HStack {
                ForEach(["🐾", "💛", "🌼", "👏", "🥕", "🌱"], id: \.self) { sticker in
                    Button(sticker) { draft += sticker }.buttonStyle(.plain).font(.title2)
                }
                Spacer()
                Text("\(text.utf16.count)/300").foregroundStyle(.secondary).font(.caption)
            }
            HStack {
                TextField(plaza("reply"), text: $draft, axis: .vertical).lineLimit(1...4).textFieldStyle(.roundedBorder)
                Button(plaza("send")) { send() }.disabled(sending || park.offline || text.isEmpty || text.utf16.count > 300)
            }
        }.padding().background(.regularMaterial)
    }
    var body: some View {
        NavigationStack {
            List {
                Section { Text(verbatim: post.body).lineLimit(3) } header: { Text(post.nickname) }
                ForEach(rows) { row in CommunityRow(row: row, actions: actions, isComment: true) }
                PageFooter(page: page, empty: rows.isEmpty, emptyText: plaza("emptyComments")) { more in
                    await page.load(park, post: post.id, more: more)
                }
            }
            .safeAreaInset(edge: .bottom) { if park.profile?.guest == false { composer } }
            .navigationTitle(plaza("comments")).toolbar { CloseSheet().disabled(sending) }
            .task { await page.load(park, post: post.id) }
            .refreshable { await page.load(park, post: post.id) }
        }.interactiveDismissDisabled(sending)
    }
}

struct CommunityGarden: View {
    private struct Garden: Decodable {
        struct Adoption: Decodable, Identifiable { let id, name: String }
        let nickname: String
        let following: Bool
        let items: [Adoption]
    }
    let authorID: String
    @Environment(Park.self) private var park
    @State private var actions: FeedActions
    @State private var garden: Garden?
    @State private var feedback = ""
    init(authorID: String) {
        self.authorID = authorID
        _actions = State(initialValue: FeedActions())
    }
    fileprivate init(authorID: String, actions: FeedActions) {
        self.authorID = authorID
        _actions = State(initialValue: actions)
    }
    private func load() async {
        feedback = ""
        do {
            let result: Garden = try await park.client.request(.userGarden, id: authorID)
            guard !Task.isCancelled else { return }
            garden = result
            if !actions.inFlight.contains(authorID) { actions.follows[authorID] = result.following }
        } catch { if !Task.isCancelled { feedback = communityError(error) } }
    }
    var body: some View {
        List {
            if let garden {
                let following = actions.follows[authorID] ?? garden.following
                HStack {
                    Label(garden.nickname, systemImage: "person.crop.circle").font(.headline)
                    Spacer()
                    Button(plaza(following ? "unfollow" : "follow")) {
                        feedback = ""
                        Task {
                            do { try await actions.toggleFollow(authorID, wasFollowing: following, park: park) }
                            catch { feedback = communityError(error) }
                        }
                    }.disabled(actions.inFlight.contains(authorID) || park.offline)
                }
                Section(plaza("adoptions")) {
                    if garden.items.isEmpty { Text(plaza("noAdoptions")).foregroundStyle(.secondary) }
                    ForEach(garden.items) { pet in Label(pet.name, systemImage: "pawprint.fill") }
                }
            } else if feedback.isEmpty { ProgressView() }
            if !feedback.isEmpty {
                Text(feedback)
                if garden == nil { Button(plaza("retry")) { Task { await load() } } }
            }
        }.navigationTitle(plaza("garden")).task(id: authorID) { await load() }
    }
}

private struct GardenSettings: View {
    private struct Privacy: Decodable { let visible: Bool }
    private struct Hidden: Decodable, Identifiable { let id, nickname: String }
    let actions: FeedActions
    @Environment(Park.self) private var park
    @State private var visible: Bool?
    @State private var hidden: [Hidden] = []
    @State private var feedback = ""
    @State private var busy = false
    private func load() async {
        busy = true; feedback = ""
        defer { busy = false }
        do {
            let privacy: Privacy = try await park.client.request(.gardenPrivacy)
            let result: Items<Hidden> = try await park.client.request(.blockedAuthors)
            guard !Task.isCancelled else { return }
            visible = privacy.visible
            hidden = result.items
        } catch { if !Task.isCancelled { feedback = communityError(error) } }
    }
    private func change(_ perform: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true; feedback = ""
        Task {
            defer { busy = false }
            do { try await perform() } catch { feedback = communityError(error) }
        }
    }
    var body: some View {
        NavigationStack {
            Form {
                if let visible {
                    Section {
                        Toggle(plaza("showAdoptions"), isOn: Binding(get: { visible }, set: { newValue in
                            change {
                                let result: Privacy = try await park.client.request(.setGardenPrivacy, body: payload(["visible": newValue]))
                                self.visible = result.visible
                            }
                        }))
                    } footer: { Text(plaza("privacyNote")) }
                    Section(plaza("blocked")) {
                        if hidden.isEmpty { Text(plaza("noBlocks")).foregroundStyle(.secondary) }
                        ForEach(hidden) { person in
                            HStack {
                                Text(person.nickname)
                                Spacer()
                                Button(plaza("unblock")) {
                                    change {
                                        let _: Empty = try await park.client.request(.unblockAuthor, id: person.id)
                                        hidden.removeAll { $0.id == person.id }
                                        actions.blocked.remove(person.id)
                                        actions.reload += 1
                                    }
                                }.buttonStyle(.borderless)
                            }
                        }
                    }
                }
                if busy { ProgressView() }
                if !feedback.isEmpty {
                    Text(feedback)
                    Button(plaza("retry")) { Task { await load() } }
                }
            }.disabled(busy || park.offline)
                .navigationTitle(plaza("settings")).toolbar { CloseSheet() }.task { await load() }
        }
    }
}

private struct CommunityPhoto: View {
    private struct Bytes: Decodable { let png_base64: String }
    let id: String
    let published: Bool
    @Environment(Park.self) private var park
    @State private var image: CGImage?
    @State private var failed = false
    @State private var attempt = 0
    var body: some View {
        VStack {
            if let image {
                Image(decorative: image, scale: 1).resizable().scaledToFit().frame(maxHeight: 360)
                    .clipShape(.rect(cornerRadius: 16)).accessibilityLabel(plaza("photo"))
            } else if failed {
                Button(plaza("retryPhoto")) { attempt += 1 }
            } else { ProgressView().frame(maxWidth: .infinity, minHeight: 96) }
        }
        .task(id: id + "-\(attempt)") {
            failed = false
            image = nil
            do {
                let bytes: Bytes = try await park.client.request(published ? .postImage : .snapshotImage,
                                                               id: id, authenticated: !published)
                guard !Task.isCancelled else { return }
                guard let data = Data(base64Encoded: bytes.png_base64),
                      let source = CGImageSourceCreateWithData(data as CFData, nil),
                      let result = CGImageSourceCreateImageAtIndex(source, 0, nil) else { failed = true; return }
                image = result
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct CommunityClip: View {
    let url: URL
    @State private var playing = false
    @State private var player: AVPlayer?
    @Environment(\.scenePhase) private var phase
    var body: some View {
        Button { playing = true } label: { Label(plaza("play"), systemImage: "play.rectangle.fill") }
            .buttonStyle(.bordered)
            .sheet(isPresented: $playing) {
                NavigationStack {
                    VideoPlayer(player: player).aspectRatio(16/9, contentMode: .fit)
                        .navigationTitle(plaza("video")).toolbar { CloseSheet() }
                        .onAppear {
                            let clip = AVPlayer(url: url)
                            clip.isMuted = true
                            player = clip
                            clip.play()
                        }.onChange(of: phase) { if phase != .active { player?.pause() } }
                        .onDisappear { player?.pause(); player = nil }
                }
            }
    }
}

private struct PostComposer: View {
    @Environment(Park.self) private var park
    @Environment(\.dismiss) private var dismiss
    @State var pet: String
    let submitted: () -> Void
    @State private var draft = ""
    @State private var kind = "text"
    @State private var selected = ""
    @State private var consent = false
    @State private var photos: [InstantPhoto] = []
    @State private var cursor: String?
    @State private var loading = false
    @State private var failed = false
    @State private var sending = false
    @State private var feedback = ""
    @State private var revision = 0
    private var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var matching: [InstantPhoto] { photos.filter { $0.pet == pet } }
    private var clips: [Receipt] {
        park.receipts.filter { $0.kind == "video" && $0.pet == pet && $0.media["landscape"] != nil }
    }
    private var video: URL? { clips.first { $0.id == selected }?.media["landscape"] }
    private var valid: Bool {
        guard !sending, !park.offline, !text.isEmpty, text.utf16.count <= 600,
              park.pets.contains(where: { $0.id == pet }) else { return false }
        if kind == "text" { return true }
        return consent && !loading && (kind == "video" ? video != nil : matching.contains { $0.id == selected })
    }
    private func resetSelection() {
        selected = ""
        consent = false
        feedback = ""
    }
    private func loadMedia(more: Bool = false) async {
        revision += 1
        let current = revision
        loading = true
        failed = false
        defer { if revision == current { loading = false } }
        do {
            if kind == "photo" {
                if !more { photos = []; cursor = nil }
                let query = cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? []
                let result: CommunityPage<InstantPhoto> = try await park.client.request(.album, query: query)
                guard !Task.isCancelled && current == revision else { return }
                photos += result.items
                cursor = result.next_cursor
            } else if kind == "video" { try await park.reloadReceipts() }
        } catch { if !Task.isCancelled && current == revision { failed = true } }
    }
    @ViewBuilder private var attachments: some View {
        if kind == "photo" {
            if !matching.isEmpty {
                Picker(plaza("photo"), selection: $selected) {
                    Text(plaza("choose")).tag("")
                    ForEach(matching) { photo in
                        Text(Date(timeIntervalSince1970: photo.capture_ms / 1000),
                             format: .dateTime.year().month().day().hour().minute().second()).tag(photo.id)
                    }
                }
            }
            if !selected.isEmpty { CommunityPhoto(id: selected, published: false).id(selected) }
            if cursor != nil && !failed && !loading {
                Button(plaza("morePhotos")) { Task { await loadMedia(more: true) } }
            } else if matching.isEmpty && !failed && !loading { Text(plaza("noPhotos")) }
        } else if kind == "video" && !loading && !failed {
            if clips.isEmpty { Text(plaza("noClips")) }
            else {
                Picker(plaza("video"), selection: $selected) {
                    Text(plaza("choose")).tag("")
                    ForEach(clips) { clip in
                        Text(plaza("video") + " · " + String(clip.id.suffix(6))).tag(clip.id)
                    }
                }
                if let video { CommunityClip(url: video) }
            }
        }
        if loading { ProgressView() }
        if failed {
            Button(plaza("retryMedia")) { Task { await loadMedia(more: kind == "photo" && cursor != nil) } }
        }
        if !selected.isEmpty {
            Toggle(plaza("consent"), isOn: $consent)
            if kind == "video" { Text(plaza("videoPrivacy")).font(.callout).foregroundStyle(.secondary) }
        }
    }
    private func publish() {
        guard valid else { return }
        var fields = ["pet": pet, "body": text]
        if kind == "photo" { fields["photo_id"] = selected }
        if kind == "video" { fields["receipt_id"] = selected }
        sending = true
        feedback = ""
        Task {
            defer { sending = false }
            do {
                let _: Submission = try await park.client.request(.post, body: payload(fields))
                submitted()
                dismiss()
            } catch { feedback = communityError(error) }
        }
    }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker(plaza("resident"), selection: $pet) {
                        ForEach(park.pets) { Text($0.name).tag($0.id) }
                    }
                    TextField(plaza("prompt"), text: $draft, axis: .vertical).lineLimit(3...10)
                    Text("\(text.utf16.count)/600").font(.caption).foregroundStyle(.secondary)
                } footer: { Text(plaza("review")) }
                Section(plaza("attachment")) {
                    Picker(plaza("attachment"), selection: $kind) {
                        ForEach(["text", "photo", "video"], id: \.self) { Text(plaza($0)).tag($0) }
                    }.pickerStyle(.segmented)
                    if kind != "text" { attachments }
                }
                if sending { ProgressView() }
                if !feedback.isEmpty { Text(feedback).foregroundStyle(.red) }
            }
            .disabled(sending)
            .onChange(of: pet) { resetSelection() }
            .onChange(of: kind) { resetSelection() }
            .onChange(of: selected) { consent = false }
            .task(id: kind) { await loadMedia() }
            .navigationTitle(plaza("compose"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { CloseSheet().disabled(sending) }
                ToolbarItem(placement: .confirmationAction) { Button(plaza("publish")) { publish() }.disabled(!valid) }
            }
        }.interactiveDismissDisabled(sending)
    }
}
