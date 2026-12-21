import AVFoundation
import SwiftUI

// Keep the player alive without invalidating the pager and its hosted cards on decoder callbacks.
@MainActor private final class FeedPlaybackSession: ObservableObject {
  let playback = TrialPlayback()
  let album = TrialAlbumAudio()
  let live = LivePlayback()
}

// Begin laying out the destination while a signed-in user is pressing its tab.
// Button still owns activation, cancellation, VoiceOver and keyboard behaviour.
private struct FriendsTabPress: ButtonStyle {
  let changed: (Bool) -> Void
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.opacity(configuration.isPressed ? 0.75 : 1)
      .onChange(of: configuration.isPressed) { _, pressed in changed(pressed) }
  }
}

struct PetFeed: View {
  var appearance: PetAppearance = .apricot
  enum Tab: String, CaseIterable {
    case home = "首页"
    case friends = "朋友"
    case messages = "消息"
    case profile = "我"
  }
  private enum Panel: String, Identifiable {
    case search, library
    var id: String { rawValue }
  }
  @State private var contextPet: PetChannel?
  @State private var commentWork: PetChannel?
  @State private var commentAfterLogin: PetChannel?
  @State private var commentCounts: [String: Int] = [:]
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  @State private var clean = false
  @State private var boosting = false
  @State private var lockArmed = false
  @State private var lockedSpeed = false
  @State private var chosenRate: Float = 1
  @State private var author = FeedAuthorSlide()
  @State private var authorOpen = false
  private var quiet: Bool { clean || boosting }
  private var canPlay: Bool { scene == .active && !paused && !sheet && panel == nil && !authorOpen && contextPet == nil && commentWork == nil }
  @State private var panel: Panel?
  @State private var searchAfterLogin = false
  @State private var liveAfterLogin = false
  @State private var loginAfterRoom = false
  @State private var adoptionAfterLogin: String?
  private struct SearchOrigin {
    let tab: Tab
    let mode: FeedMode
    let id: String?
  }
  private struct ProfileOrigin {
    let entry: PetChannel
    let mode: FeedMode
    let preview: PetFeedCards?
  }
  @State private var profileOrigin: ProfileOrigin?
  @State private var searchOrigin: SearchOrigin?
  @State private var searchPreview: PetFeedCards?
  @State private var libraryQuery = ""
  @State private var expandedID: String?
  @State private var albumPosition: (card: String, page: Int, direction: Int)?
  @State private var posters = TrialPosterShelf<UIImage>()
  @Environment(\.scenePhase) private var scene
  @StateObject private var session = FeedPlaybackSession()
  private var playback: TrialPlayback { session.playback }
  @State private var timeline: PetTimeline?
  @State private var allCards = PetFeedCards()
  @State private var memberPets = MemberPetFeeds()
  @State private var selectedPetID: String?
  @State private var pageTask: Task<Void, Never>?
  @State private var failedPageCursor: String?
  @State private var catalogueRevision = 0
  @State private var token: String?
  @State private var restored = false
  private enum FeedMode: String, CaseIterable { case discover = "遇见", mine = "我的爱宠", live = "直播" }
  @State private var feedMode = FeedMode.discover
  private var mine: Bool { feedMode == .mine }
  @State private var rooms: [FeedLiveRoom] = []
  @State private var directoryRequest = UUID()
  @State private var liveMarksChanged = false
  @State private var hubDirectory = false
  @State private var hubFill = true
  @State private var hubUnit: String?
  @State private var recentLiveUnits: [String] = []
  @State private var liveCards = PetFeedCards()
  @State private var discoverCards = PetFeedCards()
  @State private var recommendations = FeedRecommendations()
  @State private var visibleSince = ProcessInfo.processInfo.systemUptime
  private struct WorkOrigin {
    let id: String
    let album: (card: String, page: Int, direction: Int)?
    let expanded: String?
  }
  @State private var workOrigin: WorkOrigin?
  @State private var relatedCards = PetFeedCards()
  private var browsingRelated: Bool { workOrigin != nil && profileOrigin == nil }
  private var canEnterWork: Bool {
    feedMode == .discover && workOrigin == nil && searchOrigin == nil && profileOrigin == nil
  }
  @State private var memberLiveCards: [String: PetFeedCards] = [:]
  @State private var paused = false
  @State private var sheet = false
  private struct MarkIntent: Equatable {
    let kind, group: String
  }
  @State private var busy = false
  @State private var marks: [MarkIntent] = []
  @State private var activeMark: MarkIntent?
  @State private var preparingFriends = false
  @State private var tab = Tab.home
  @State private var selected: String?
  @State private var returnPet: String?
  @State private var restoreScroll = 0
  @State private var keeperPet: PetChannel?
  @State private var live: PetChannel?
  @State private var adoptionPet: PetChannel?
  @State private var composingMessage = false
  @State private var peer: TrialPerson?
  @State private var errorText: String?
  @State private var notice: String?
  @State private var filter = "收藏"
  @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
  @State private var limited = true
  @State private var catalogueRefresh = PetFeedRefresh()
  private var online: Bool { catalogueRefresh.online }
  @State private var pressured = false
  @State private var pending: (String, String)?
  @State private var requestIDs: [String: String] = [:]
  private let api = PetService.shared
  private var signedIn: Bool { token != nil && timeline?.signedIn == true }
  private var needsFullCatalogue: Bool {
    signedIn && (mine || composingMessage || tab == .friends || tab == .profile || panel == .library || adoptionPet != nil)
  }
  private var cardList: PetFeedCards {
    switch feedMode {
    case .discover: return searchPreview ?? (browsingRelated ? relatedCards : discoverCards)
    case .live: return liveCards
    case .mine:
      if let id = selectedPetID ?? memberPets.pets.first?.petIdentity, let cards = memberLiveCards[id] { return cards }
      return memberPets.cards(for: selectedPetID)
    }
  }

  private func install(_ snapshot: FeedCatalogue) {
    allCards = snapshot.all
    memberPets = snapshot.members
    discoverCards = snapshot.discover
    if let origin = workOrigin {
      if let related = snapshot.related, related.ids.first == origin.id {
        relatedCards = related
      } else if let anchor = allCards.exactCard(origin.id) {
        relatedCards = FeedRecommendations.related(to: anchor, in: discoverCards, keeping: relatedCards.ids)
      } else {
        workOrigin = nil
        relatedCards = PetFeedCards()
      }
    }
    rebuildLiveCards(remix: snapshot.rooms != rooms)
    catalogueRevision += 1
  }

  private func rebuildLiveCards(remix: Bool = true) {
    let live = rooms.compactMap { room in room.pets.first.map { room.card(for: $0) } }
    liveCards = PetFeedCards(live)
    if remix {
      // Directory changes only insert/remove live slots. Keep the ranked works as-is.
      let works = discoverCards.channels.filter { !$0.id.hasPrefix("unit-live:") }
      discoverCards = FeedCatalogue.mixed(works, rooms: rooms)
    }
    var member: [String: PetFeedCards] = [:]
    for room in rooms {
      for pet in room.pets {
        if let works = memberPets.works[pet.id] {
          member[pet.id] = PetFeedCards([room.card(for: pet)] + works.channels)
        }
      }
    }
    memberLiveCards = member
  }
  private var channels: [PetChannel] { cardList.channels }
  private var overMedia: Bool { tab == .home && (feedMode == .live || timeline == nil || !channels.isEmpty) }
  private var current: PetChannel? { cardList.card(selected) }
  @AppStorage("trial.video.quality") private var quality = "auto"
  @AppStorage(PetPreference.preload) private var preload = true
  @AppStorage(PetPreference.history) private var rememberHistory = true
  @AppStorage(PetPreference.dmBadge) private var dmBadge = true
  @AppStorage(PetPreference.noticeBadge) private var noticeBadge = true
  private func movie(for card: PetChannel) -> URL? {
    guard let master = card.movie else { return nil }
    guard let compact = card.compactMovie else { return master }
    if !online {
      if playback.source == master || playback.hasCompleteClip(master) { return master }
      if playback.source == compact || playback.hasCompleteClip(compact) { return compact }
    }
    if quality == "auto" { return playback.automaticMovie(master: master, compact: compact, limited: limited) }
    return quality == "compact" ? compact : master
  }
  private var video: URL? {
    guard tab == .home, scene == .active, live == nil, keeperPet == nil, adoptionPet == nil, peer == nil
    else { return nil }
    if timeline == nil { return nil }
    guard let c = current, (c.format ?? "video") == "video" else { return nil }
    if let movie = movie(for: c) { return online || playback.source == movie || movie.isFileURL || playback.hasCompleteClip(movie) ? movie : nil }
    return TrialPlayback.bloom
  }

  private var feedContent: some View {
    GeometryReader { safe in
      GeometryReader { _ in
        let bottom = safe.safeAreaInsets.bottom + (workOrigin == nil ? 48 : 8)
        ZStack {
          // Keep the bounded collection view across tab switches. Playback still stops
          // off Home. Backgrounding or a memory warning releases the hidden pager.
          if feedMode == .live, tab == .home, let token {
            LiveHub(rooms: rooms, catalogue: allCards, recent: recentLiveUnits,
                    token: token, stream: session.live, playing: canPlay && live == nil && !hubDirectory,
                    focus: $hubUnit, directory: $hubDirectory, fill: $hubFill, refresh: { await refreshRooms(token) },
                    open: openLive)
              .padding(.top, max(30, safe.safeAreaInsets.top - 2) + 44)
              .padding(.bottom, bottom)
              .background(LiveHub.background)
              .accessibilityHidden(live != nil)
          } else if tab == .home || (scene == .active && !pressured && signedIn && current?.format != "live") {
            pager(footerHeight: bottom)
              .foregroundStyle(timeline == nil || !channels.isEmpty ? Color.white : PetPalette.text)
              .tint(timeline == nil || !channels.isEmpty ? Color.white : PetPalette.accent)
              .opacity(tab == .home ? 1 : 0)
              .allowsHitTesting(tab == .home)
              .accessibilityHidden(tab != .home)
          }
          if tab == .home {
            ZStack(alignment: .top) {
              Color.clear.allowsHitTesting(false)
              if !quiet {
                Group {
                  if browsingRelated { workHeader } else { header }
                }.padding(.top, max(30, safe.safeAreaInsets.top - 2))
                  .background(alignment: .top) {
                    if overMedia && feedMode != .live {
                      LinearGradient(stops: [
                        .init(color: PetPalette.bar, location: 0),
                        .init(color: PetPalette.mediaShade.opacity(0.68), location: 0.53),
                        .init(color: PetPalette.mediaShade.opacity(0.72), location: 1)
                      ], startPoint: .top, endPoint: .bottom)
                      .mask(alignment: .top) { VStack(spacing: 0) {
                        Color.black
                        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 16)
                      } }.padding(.bottom, -16).allowsHitTesting(false)
                    }
                  }
              }
            }
            .overlay(alignment: .bottom) {
              if quiet || lockedSpeed { playbackHUD.padding(.bottom, safe.safeAreaInsets.bottom + (quiet ? 8 : 52)) }
            }
            .foregroundStyle(overMedia ? Color.white : PetPalette.text)
            .tint(overMedia ? Color.white : PetPalette.accent)
          }
          if tab != .home || (preparingFriends && signedIn && scene == .active) {
            secondary(tab == .home ? .friends : tab)
              .padding(.top, safe.safeAreaInsets.top).padding(.bottom, bottom)
              .background(PetPalette.socialPaper)
              .opacity(tab == .home ? 0 : 1)
              .allowsHitTesting(tab != .home)
              .accessibilityHidden(tab == .home)
          }
        }
        .overlay(alignment: .bottom) {
          if tab != .home || (!quiet && workOrigin == nil) {
            footer.frame(height: 48).padding(.bottom, safe.safeAreaInsets.bottom)
              .background {
                if overMedia && feedMode == .live {
                  Color(white: 0.085)
                } else if overMedia {
                  LinearGradient(colors: [.clear, .black.opacity(0.65), .black.opacity(0.72)],
                                 startPoint: .top, endPoint: .bottom).padding(.top, -18)
                } else { footerSurface }
              }
          }
        }
        .overlay(alignment: .bottom) {
          if let feedback = errorText ?? notice, !sheet && live == nil {
            HStack {
              Text(feedback).font(.footnote)
              Spacer()
              if errorText != nil {
                Button("重试") {
                  if let failedPageCursor, failedPageCursor == timeline?.nextCursor {
                    self.failedPageCursor = nil
                    loadNextPageIfNeeded(retry: true)
                  } else { Task { await load() } }
                }
              }
              Button {
                errorText = nil
                notice = nil
              } label: {
                Image(systemName: "xmark")
              }
              .accessibilityLabel("收起提示")
            }.padding(10).background(PetPalette.surface).padding(.bottom, bottom)
          }
        }
      }.ignoresSafeArea(.container)
    }.ignoresSafeArea(.keyboard, edges: .bottom).background(PetPalette.canvas.ignoresSafeArea())
      .foregroundStyle(PetPalette.text).tint(PetPalette.accent)
  }
  private var feedScreen: some View {
    feedContent
      .accessibilityHidden(authorOpen)
      .allowsHitTesting(!authorOpen)
      .overlay {
        FeedAuthorDrawer(slide: author, timeline: timeline, catalogueRevision: catalogueRevision, token: token, cards: allCards, preview: searchPreview,
                         open: authorOpen, busy: busy, back: closeAuthor,
                         follow: { act($0.following ? "unfollow" : "follow", $0) },
                         adopt: { adoptionPet = $0 }, keeper: { keeperPet = $0 }) { work, works in
          if profileOrigin == nil, let entry = author.item {
            profileOrigin = ProfileOrigin(entry: entry, mode: feedMode, preview: searchPreview)
          }
          author.fraction = 0
          authorOpen = false
          searchPreview = PetFeedCards(works)
          reveal(work)
        }
      }
      .sheet(item: $contextPet) { c in
        FeedPlaybackMenu(video: (c.format ?? "video") == "video", hasCompact: c.compactMovie != nil, quality: $quality, rate: chosenRate, setRate: { rate in
          chosenRate = rate
          lockedSpeed = false
          playback.setSpeed(rate)
          contextPet = nil
        }, focus: { clean = true; contextPet = nil }, close: { contextPet = nil })
        .presentationDetents([.height((c.format ?? "video") == "video" ? (c.compactMovie != nil ? 385 : 320) : 265)]).presentationDragIndicator(.visible)
      }
      .sheet(item: $commentWork) { work in
        if let token {
          PetComments(work: work, token: token, updateCount: { total in
            if self.token == token { commentCounts[work.id] = total }
          }, expired: {
            if self.token == token { handle(PetService.Issue.api("SIGN_IN")) }
          })
          .presentationDetents([.fraction(0.58), .large]).presentationDragIndicator(.visible)
        }
      }
      .sheet(item: $panel) { value in directory(value).tint(PetPalette.accent) }
      .sheet(
        isPresented: $sheet,
        onDismiss: {
          pending = nil
          if let returnPet, channels.contains(where: { $0.id == returnPet }) {
            selected = returnPet
            restoreScroll += 1
          }
          returnPet = nil
          if searchAfterLogin && signedIn { panel = .search }
          searchAfterLogin = false
          if liveAfterLogin && signedIn { selectFeed(.live) }
          liveAfterLogin = false
          if let id = adoptionAfterLogin, signedIn {
            adoptionPet = allCards.exactCard(id)
            if adoptionPet == nil { notice = "未找到爱宠主页，请刷新后重试。" }
          }
          adoptionAfterLogin = nil
          if let work = commentAfterLogin, signedIn { commentWork = work }
          commentAfterLogin = nil
          errorText = nil
        }
      ) {
        PetAccount(busy: busy, error: errorText) { reg, name, pass, invite in
          Task { await login(reg, name, pass, invite) }
        }
        .presentationDetents([.large]).presentationDragIndicator(.visible)
        .interactiveDismissDisabled(busy)
      }
      .sheet(item: $adoptionPet, onDismiss: { Task { await load() } }) { c in
        if let token, let timeline {
          PetAdoption(pet: allCards.exactCard(c.petIdentity) ?? searchPreview?.exactCard(c.id) ?? c,
                      timeline: timeline, token: token, busy: busy) { adopt in
            try await changeAdoption(adopt, pet: c.petIdentity, token: token)
          }.foregroundStyle(PetPalette.text).tint(PetPalette.accent)
        }
      }
  }
  private var petSheets: some View {
    feedScreen
      .sheet(item: $keeperPet) { c in
        if let token {
          PetKeeper(channel: allCards.exactCard(c.petIdentity) ?? c, token: token).tint(PetPalette.accent)
        }
      }
      .sheet(item: $peer, onDismiss: { Task { await load() } }) { person in
        if let token {
          NavigationStack {
            PetConversation(person: person, token: token).toolbar {
              ToolbarItem(placement: .topBarTrailing) { Button("关闭") { peer = nil } }
            }
          }.tint(PetPalette.accent)
        }
      }
      .fullScreenCover(item: $live, onDismiss: {
        if liveMarksChanged {
          liveMarksChanged = false
          if signedIn { Task { await load() } }
        }
        if loginAfterRoom {
          loginAfterRoom = false
          if token == nil { sheet = true }
        }
      }) { c in
        if let token {
          LiveRoomFeed(entry: c, rooms: rooms, catalogue: allCards, token: token, stream: session.live,
                       close: { live = nil }, action: { kind, card in act(kind, card) },
                       busy: busy, feedback: errorText ?? notice,
                       followChanged: { pet, following in
                         if self.token == token { liveFollow(pet, following: following) }
                       }, refresh: { await refreshRooms(token) }, watched: rememberLive)
        }
      }
  }

  private var monitoredFeed: some View {
    petSheets
      .onReceive(session.live.expiredSession) { expired in
        if token == expired { handle(PetService.Issue.api("SIGN_IN")) }
      }
      .task(id: scene == .active && tab == .home && signedIn && online ? token : nil) {
        guard scene == .active, tab == .home, signedIn, online, let token else { return }
        while !Task.isCancelled {
          _ = await refreshRooms(token)
          do { try await Task.sleep(for: .seconds(feedMode == .live && live == nil ? 6 : 12)) } catch { return }
        }
      }
      .task(id: coverPages.compactMap(\.url)) { updateCovers() }
      #if DEBUG
        .onAppear {
          if PetPlaybackProbe.enabled && PetPlaybackProbe.appeared == nil {
            PetPlaybackProbe.appeared = ProcessInfo.processInfo.systemUptime - PetPlaybackProbe.appStart
          }
        }
        .task(id: PetPlaybackProbe.enabled ? catalogueRevision : 0) {
          await PetPlaybackProbe.run(groups: timeline?.groups ?? [], playback: playback) { id in
            if current?.id != id { selected = id; restoreScroll += 1 }
          }
        }
      #endif
      .task(id: scene) {
        if scene == .active {
          if !restored {
            PetSession.removeOldCookie()
            #if DEBUG
              token = PetPlaybackProbe.enabled ? nil : PetSession.load()
            #else
              token = PetSession.load()
            #endif
            restored = true
          }
          updatePlayback()
          await load()
          if !Task.isCancelled { await revokeRetiredSessions() }
        } else { cancelPage(); updatePlayback() }
      }
      .task(id: scene == .active && online && timeline?.publicationRevision != nil) {
        guard scene == .active, online, timeline?.publicationRevision != nil else { return }
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(4)) } catch { return }
          guard let current = timeline?.publicationRevision, !busy,
                let revision = try? await api.publicationRevision(), revision != current,
                !Task.isCancelled else { continue }
          await load(publicationChanged: true)
        }
      }
      .task {
        for await path in Connectivity.updates() {
          let reconnected = catalogueRefresh.network(path.online)
          limited = path.expensive
          if reconnected {
            refreshCatalogueWhenReady()
            Task { await revokeRetiredSessions() }
          }
        }
      }
  }

  // One swipe can change the card, URL, soundtrack and play state together.
  // Observe a single intent so it only reconciles the players once per transaction.
  private struct PlaybackIntent: Equatable {
    let id: String?
    let movie, audio: URL?
    let canPlay, muted, limited, online, foregroundHome, keepRecent, preload, lowPower: Bool
    let revision, position: Int
  }

  private var playbackIntent: PlaybackIntent {
    PlaybackIntent(id: current?.id, movie: video, audio: activeAlbum, canPlay: canPlay, muted: muted,
                   limited: limited, online: online, foregroundHome: scene == .active && tab == .home,
                   keepRecent: canRetain, preload: canPreload, lowPower: lowPower,
                   revision: catalogueRevision, position: restoreScroll)
  }

  private var playbackChanges: some View {
    monitoredFeed
      .task(id: tab == .home) {
        guard tab != .home else { return }
        session.live.stop()
        do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
        guard !Task.isCancelled, tab != .home else { return }
        playback.release()
        playback.clearPreload(keepCompleted: !pressured && !lowPower, keepRecent: false)
      }
      .onChange(of: playbackIntent) { old, next in
        if old.id != next.id || old.canPlay != next.canPlay {
          visibleSince = ProcessInfo.processInfo.systemUptime
        }
        if old.id != next.id {
          paused = false
          clean = false
          resetBoost()
          loadNextPageIfNeeded()
        }
        updatePlayback()
        if !old.online, next.online, let url = next.movie { playback.retry(url, play: canPlay) }
      }
      .onReceive(playback.$ready.removeDuplicates().filter { $0 }.receive(on: RunLoop.main)) { _ in
        // Layer readiness only unlocks the next preload. Do not reconfigure active audio/video.
        if playback.ready, canPreload { warmNextMovie() }
      }
      .onChange(of: scene) { if scene != .active { resetBoost(); session.live.stop() } }
  }
  var body: some View {
    playbackChanges
      .environment(\.memberAvatarToken, token)
      .environment(\.currentMemberAvatar, timeline?.me?.avatar)
      .preferredColorScheme(tab == .home && feedMode == .live ? .dark : appearance.scheme)
      #if DEBUG
      .onAppear { FriendsSwitchProbe.shared.prepareScreenMeasurement() }
      #endif
      .onChange(of: needsFullCatalogue) {
        if needsFullCatalogue, timeline?.nextCursor != nil { Task { await load() } }
      }
      .onChange(of: busy) {
        if !busy {
          sendNextMark()
          refreshCatalogueWhenReady()
          loadNextPageIfNeeded()
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
        lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
      }
      .onReceive(
        NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)
      ) { _ in
        pressured = true
        posters.trim(keeping: coverPages.first?.url)
        TrialPoster.trim()
        playback.clearPreload()
      }
      .onDisappear(perform: releaseFeed)
  }
  private func releaseFeed() {
    session.album.select(nil)
    cancelPage()
    posters.update([])
    playback.release()
    playback.clearPreload()
  }
  private var coverPages: [TrialPage] {
    guard tab == .home, scene == .active, online, !sheet, panel == nil, live == nil, keeperPet == nil, peer == nil, adoptionPet == nil,
      let i = cardList.index(of: current?.id) else { return [] }
    let card = channels[i]
    guard card.format != "live" else { return [] }
    let prefetch = !limited && !pressured && !lowPower && !authorOpen && commentWork == nil
    let pages = card.pages ?? []
    let index = albumPosition.flatMap { $0.card == card.id ? $0.page : nil } ?? 0
    let visible = pages.indices.contains(index) ? index : 0
    var plan = Array(pages.dropFirst(visible).prefix(1))
    if prefetch, card.format == "album" {
      let direction = albumPosition.flatMap { $0.card == card.id ? $0.direction : nil } ?? 1
      let adjacent = pages.indices.contains(visible + direction) ? visible + direction : visible - direction
      if pages.indices.contains(adjacent) { plan.append(pages[adjacent]) }
    }
    if prefetch, channels.indices.contains(i + 1), let next = channels[i + 1].pages?.first {
      plan.append(next)
    }
    return plan.filter { $0.url != nil }
  }
  private func updateCovers() {
    let requests: [TrialPosterShelf<UIImage>.Request] = coverPages.compactMap { page in
      guard let url = page.url else { return nil }
      return .init(url: url) { await TrialPoster.image(page, url: url) }
    }
    posters.update(requests, afterVisible: requests.dropFirst(2).first)
  }
  private var activeAlbum: URL? {
    guard canPlay, !muted, tab == .home, live == nil, keeperPet == nil, adoptionPet == nil, peer == nil else { return nil }
    return current?.albumTrack
  }
  private var canRetain: Bool {
    !pressured && !lowPower && tab == .home && !sheet && panel == nil
      && live == nil && keeperPet == nil && adoptionPet == nil && peer == nil
  }
  private var canPreload: Bool {
    preload && canRetain && scene == .active && !limited && online && current?.format != "live"
      && !authorOpen && commentWork == nil
  }
  private func updatePlayback() {
    let track = tab == .home && scene == .active ? current?.albumTrack : nil
    if track == nil { session.album.select(nil) }
    guard scene == .active else {
      if scene == .inactive {
        playback.suspend()
      } else {
        playback.release()
        playback.clearPreload()
      }
      return
    }
    if tab != .home {
      playback.suspend()
      if pressured || lowPower { playback.clearPreload() }
      return
    }
    let keepBytes = !pressured && !lowPower
    let url = video
    playback.setMuted(muted)
    playback.display(url, play: canPlay, retainRecent: canRetain, card: current?.id)
    if let track {
      session.album.select(track, work: current?.id, play: activeAlbum != nil)
    }
    guard canPreload else { playback.clearPreload(keepCompleted: keepBytes, keepRecent: canRetain); return }
    if url == nil || playback.ready { warmNextMovie() }
  }
  private func warmNextMovie() {
    guard let i = cardList.index(of: current?.id) else { return }
    let upcoming = channels.dropFirst(i + 1).first { ($0.format ?? "video") == "video" }
    playback.warm(upcoming.map { movie(for: $0) ?? TrialPlayback.bloom }, card: upcoming?.id)
  }
  private func pager(footerHeight: CGFloat) -> some View {
    GeometryReader { geo in
      let cards = channels
      if cards.isEmpty {
        emptyCard(size: geo.size)
      } else {
        PetPager(ids: cardList.ids, selected: selected, revision: restoreScroll, visible: tab == .home,
                 refresh: { await load(rerank: canEnterWork) }, select: selectPage) { index in
          card(cards[index], size: geo.size, footerHeight: footerHeight)
        }
      }
    }
  }
  private func emptyCard(size: CGSize) -> some View {
    ZStack {
      if timeline == nil {
        PetPalette.mediaBackdrop
        ProgressView("正在加载作品").tint(.white).foregroundStyle(.white)
      } else {
        PetPalette.canvas
        VStack(spacing: 16) {
          Image(systemName: "sun.horizon.fill")
            .font(.system(size: 33, weight: .medium))
            .foregroundStyle(PetPalette.accent)
            .frame(width: 76, height: 76)
            .background(PetPalette.bar, in: Circle())
            .accessibilityHidden(true)
          if mine && timeline?.nextCursor != nil { catalogueStatus }
          else {
            Text(feedMode == .live ? "目前没有开播的饲养单元" : mine ? "还没有认养或关注的爱宠" : "暂无已发布内容")
              .font(.title2.bold()).foregroundStyle(PetPalette.text)
            if mine {
              Text("在「遇见」点头像旁的「可认养」，就能在这里看到新动态和直播。")
                .font(.subheadline).foregroundStyle(PetPalette.secondary)
            }
          }
          Button {
            if feedMode != .discover { selectFeed(.discover) } else { Task { await load() } }
          } label: {
            Text(feedMode != .discover ? "去遇见爱宠" : "刷新").font(.headline)
              .padding(.horizontal, 24).frame(minHeight: 46)
              .foregroundStyle(PetPalette.surface)
              .background(PetPalette.accent, in: Capsule())
          }.buttonStyle(.plain).padding(.top, 4)
        }.padding(.horizontal, 28).multilineTextAlignment(.center)
      }
    }.frame(width: size.width, height: size.height)
  }
  private func card(_ c: PetChannel, size: CGSize, footerHeight: CGFloat) -> some View {
    ZStack(alignment: .bottomLeading) {
      if c.format == "live" {
        Color.black
        if let token, c.id == current?.id, tab == .home, scene == .active, live == nil, canPlay, keeperPet == nil, adoptionPet == nil, peer == nil {
          UnitLivePlayer(stream: session.live, pet: c.petIdentity, token: token, note: c.liveNote,
                         title: c.title ?? c.displayName,
                         insets: EdgeInsets(top: 0, leading: 0, bottom: footerHeight, trailing: 0),
                         enterRoom: { openLive(c) }, previewBack: hasDetailOrigin ? returnFromDetail : nil)
        } else if !signedIn {
          Button("登录观看直播") { account() }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      } else if c.format == "album" {
        VStack(alignment: .leading, spacing: 0) {
          TrialAlbum(channel: c, shelf: posters, online: online, selection: Binding(
            get: { albumPosition?.card == c.id ? albumPosition?.page ?? 0 : 0 },
            set: { page in
              guard current?.id == c.id else { return }
              let previous = albumPosition.flatMap { $0.card == c.id ? $0.page : nil } ?? 0
              if previous != page { albumPosition = (c.id, page, page > previous ? 1 : -1) }
            }), retry: updateCovers) { page, count in
              touchSurface(c, album: (page, count))
            }
          if !quiet {
            caption(c).padding(.leading, 12).padding(.trailing, 66)
              .padding(.vertical, 8)
          }
        }
        .padding(.top, quiet ? 0 : 82)
        .padding(.bottom, quiet ? 0 : footerHeight)
        .background(PetPalette.mediaBackdrop)
      } else {
        if let url = c.pages?.first?.url {
          TrialPosterPhoto(shelf: posters, url: url) { image in
            if let image {
              Image(uiImage: image).resizable().aspectRatio(contentMode: c.format == "video" ? .fit : .fill)
            } else { PetPalette.mediaBackdrop }
          }.frame(width: size.width, height: size.height).background(c.format == "video" ? Color.black : PetPalette.mediaBackdrop).clipped()
        } else {
          art("dawn", size)
        }
        if (c.format ?? "video") == "video" {
          let url = movie(for: c) ?? TrialPlayback.bloom
          PetMovie(playback: playback, url: url, card: c.id).id(url).allowsHitTesting(false)
        }
        touchSurface(c)
        if paused && c.id == current?.id && c.format == "video" {
          Image(systemName: "play.fill").font(.largeTitle).frame(
            maxWidth: .infinity, maxHeight: .infinity
          ).allowsHitTesting(false)
        }
      }
      if c.format != "album" && c.format != "live" {
        LinearGradient(
          colors: [PetPalette.mediaShade.opacity(0.25), .clear, .clear, PetPalette.mediaShade.opacity(0.77)],
          startPoint: .top, endPoint: .bottom
        ).allowsHitTesting(false)
        if !quiet { caption(c).padding(.leading, 12).padding(.bottom, footerHeight + 8)
          .frame(width: size.width * 0.80, alignment: .leading) }
      }

    }.frame(width: size.width, height: size.height)
      .overlay { if !quiet && !c.id.hasPrefix("unit-live:") { controls(c, size: size) } }
      .clipped()
      .accessibilityHidden(current?.id != c.id)
      .id(c.id)
  }
  private func touchSurface(_ c: PetChannel, album: (page: Int, count: Int)? = nil) -> FeedTouchSurface {
    FeedTouchSurface(video: (c.format ?? "video") == "video", album: album, tap: {
      if canEnterWork && !quiet { enterWork(c) }
      else if album == nil { paused.toggle() }
    }, love: { act("heart", c) }, menu: { contextPet = c }, focus: { clean = $0 }, boost: { held, lock in
      guard current?.id == c.id else { return }
      boosting = held
      lockArmed = held && lock
      if !held && lock { lockedSpeed = true }
      playback.setSpeed(held || lockedSpeed ? 2 : chosenRate)
    }, slide: { right, phase in
      guard current?.id == c.id else { return }
      if right && hasDetailOrigin {
        if case .finish(true) = phase { returnFromDetail() }
      } else if signedIn {
        switch phase {
        case .drag(let fraction):
          author.drag(c, right ? fraction : -fraction)
        case .finish(let commit):
          author.settle(open: commit)
          authorOpen = commit
        }
      } else if case .finish(true) = phase { account() }
    })
  }
  private var hasDetailOrigin: Bool { profileOrigin != nil || browsingRelated || searchOrigin != nil }
  private func returnFromDetail() {
    if let origin = profileOrigin {
      searchPreview = origin.preview
      feedMode = origin.mode
      selected = origin.entry.id
      restoreScroll += 1
      profileOrigin = nil
      openProfile(origin.entry)
    } else if browsingRelated {
      leaveWork()
    } else if let origin = searchOrigin {
      searchOrigin = nil
      searchPreview = nil
      tab = origin.tab
      feedMode = origin.mode
      selected = origin.id
      restoreScroll += 1
    }
  }
  private func openProfile(_ channel: PetChannel) {
    guard signedIn else { account(); return }
    author.drag(channel, -1)
    author.settle(open: true)
    authorOpen = true
  }
  private func closeAuthor() {
    author.settle(open: false)
    authorOpen = false
  }
  private func resetBoost() {
    boosting = false
    lockedSpeed = false
    lockArmed = false
    playback.setSpeed(chosenRate)
  }
  @ViewBuilder private var playbackHUD: some View {
    if boosting { Text(lockArmed ? "松手锁定 2 倍速" : "下滑松手锁定 2 倍速").allowsHitTesting(false) }
    else {
      HStack {
        if lockedSpeed { Button("退出 2 倍速", action: resetBoost) }
        if clean { Button("退出清屏") { clean = false } }
      }
    }
  }
  private func selectPage(_ id: String) {
    if let current, current.id != id, canPlay, canEnterWork || browsingRelated {
      recommendations.visit(current, seconds: ProcessInfo.processInfo.systemUptime - visibleSince)
    }
    selected = id
  }
  private func enterWork(_ card: PetChannel) {
    guard canEnterWork, current?.id == card.id else { return }
    recommendations.visit(card, seconds: 0, opened: true)
    relatedCards = FeedRecommendations.related(to: card, in: discoverCards)
    workOrigin = WorkOrigin(id: card.id, album: albumPosition, expanded: expandedID)
    selected = card.id
    expandedID = card.id
    restoreScroll += 1
  }
  private func leaveWork() {
    guard let origin = workOrigin else { return }
    workOrigin = nil
    selected = discoverCards.card(origin.id)?.id
    albumPosition = origin.album
    expandedID = origin.expanded
    relatedCards = PetFeedCards()
    paused = false
    restoreScroll += 1
  }
  private var workHeader: some View {
    HStack {
      Button(action: returnFromDetail) {
        Label("返回", systemImage: "chevron.backward").font(.subheadline.bold())
          .padding(.horizontal, 12).frame(height: 44).background(.black.opacity(0.35), in: Capsule())
      }.accessibilityIdentifier("feed.related.back")
      Spacer()
      if let i = relatedCards.index(of: current?.id) {
        Text("\(i + 1) / \(relatedCards.ids.count)").font(.caption.monospacedDigit())
          .padding(.trailing, 10)
      }
    }.padding(.horizontal, 12).overlay { Text("相关作品").font(.headline).allowsHitTesting(false) }
  }
  @ViewBuilder private func workTitle(_ card: PetChannel) -> some View {
    if canEnterWork {
      HStack(spacing: 4) {
        Text(card.title ?? card.species).lineLimit(1)
        Image(systemName: "chevron.forward").font(.caption2.bold()).accessibilityHidden(true)
      }.frame(minHeight: 30).contentShape(Rectangle()).onTapGesture { enterWork(card) }
        .accessibilityAction(named: "进入相关作品") { enterWork(card) }
    } else {
      Text(card.title ?? card.species).lineLimit(expandedID == card.id ? nil : 1)
    }
  }
  private var header: some View {
    HStack(spacing: 20) {
      ForEach(FeedMode.allCases, id: \.self) { mode in
        Button { selectFeed(mode) } label: {
          Text(mode.rawValue)
            .font(.system(size: 17, weight: feedMode == mode ? .bold : .medium))
            .foregroundStyle(overMedia ? .white.opacity(feedMode == mode || feedMode != .live ? 1 : 0.68) : (feedMode == mode ? PetPalette.text : PetPalette.secondary))
            .frame(minWidth: 52, minHeight: 44)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
              if feedMode == mode {
                Capsule().fill(feedMode == .live ? .white : (overMedia ? PetPalette.sun : PetPalette.accent))
                  .frame(width: 24, height: 2.5)
              }
            }
        }
        .accessibilityIdentifier("feed." + String(describing: mode))
        .accessibilityValue(mode != .discover ? (signedIn ? "已登录" : "登录后查看") : "")
        .accessibilityAddTraits(feedMode == mode ? .isSelected : [])
      }
    }.buttonStyle(.plain)
      .frame(maxWidth: .infinity)
      .overlay(alignment: .trailing) {
        Button { showDirectory(.search) } label: {
          Image(systemName: "magnifyingglass").font(.system(size: 21, weight: .semibold))
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel("搜索").accessibilityIdentifier("feed.search")
          .padding(.trailing, 8)
      }
      .overlay(alignment: .leading) {
        if feedMode == .live {
          Button { hubDirectory = true } label: {
            Image(systemName: "line.3.horizontal").font(.title3).frame(width: 44, height: 44)
          }.accessibilityLabel("直播广场").accessibilityIdentifier("live.hub.directory").padding(.leading, 8)
        } else if profileOrigin != nil {
          Button(action: returnFromDetail) {
            Image(systemName: "chevron.backward").frame(width: 44, height: 44)
          }.accessibilityLabel("返回爱宠作品").accessibilityIdentifier("profile.works.back")
            .padding(.leading, 8)
        } else if let origin = searchOrigin {
          Button(action: returnFromDetail) {
            Image(systemName: "chevron.backward").frame(width: 44, height: 44)
          }.accessibilityLabel(origin.tab == .profile ? "返回我的内容" : origin.tab == .friends ? "返回朋友" : "返回搜索前的位置").accessibilityIdentifier("feed.search.back")
            .padding(.leading, 8)
        } else if mine && memberPets.pets.count > 1 {
          Menu {
            ForEach(memberPets.pets) { pet in
              Button {
                selectedPetID = pet.petIdentity
                selected = cardList.ids.first
                restoreScroll += 1
              } label: {
                if pet.petIdentity == current?.petIdentity { Label(pet.displayName, systemImage: "checkmark") }
                else { Text(pet.displayName) }
              }
            }
          } label: {
            Image(systemName: "arrow.triangle.2.circlepath").frame(width: 44, height: 44)
          }.accessibilityLabel("切换爱宠").accessibilityValue(current?.displayName ?? "")
            .accessibilityIdentifier("feed.pet.switch").padding(.leading, 8)

        }
      }
  }
  private func selectFeed(_ mode: FeedMode) {
    if workOrigin != nil { leaveWork() }
    if mode != .discover && !signedIn {
      liveAfterLogin = mode == .live
      account()
      return
    }
    if mode == .live {
      if feedMode != .live, let pet = current?.petIdentity { hubUnit = rooms.first { $0.contains(pet) }?.identity }
      if let token { Task { _ = await refreshRooms(token) } }
    }
    if profileOrigin != nil { closeAuthor(); profileOrigin = nil }
    searchOrigin = nil
    searchPreview = nil
    if feedMode == mode && mode != .live { Task { await load(rerank: mode == .discover) } }
    if mode == .mine, selectedPetID.flatMap({ memberPets.works[$0] }) == nil {
      selectedPetID = memberPets.cards(for: current?.petIdentity).channels.first?.petIdentity
    }
    feedMode = mode
    selected = channels.first?.id
    restoreScroll += 1
  }
  private func showDirectory(_ value: Panel) {
    if !signedIn {
      searchAfterLogin = value == .search
      account()
      return
    }
    if profileOrigin != nil { closeAuthor(); profileOrigin = nil }
    libraryQuery = ""
    panel = value
  }
  private func reveal(_ c: PetChannel) {
    feedMode = .discover
    tab = .home
    selected = c.id
    restoreScroll += 1
  }
  private func navigate(_ item: Tab) {
    if item != .home && !signedIn {
      account()
      return
    }
    #if DEBUG
    if tab == .home && item == .friends { FriendsSwitchProbe.shared.begin() }
    #endif
    if item != tab {
      if profileOrigin != nil { closeAuthor(); profileOrigin = nil }
      if searchPreview != nil { selected = searchOrigin?.id }
      searchOrigin = nil
      searchPreview = nil
    }
    tab = item
    preparingFriends = false
    if item == .messages { Task { await load(metadataOnly: true) } }
    notice = nil
  }
  private var footerSurface: some View {
    PetPalette.surface.overlay(alignment: .top) { Rectangle().fill(PetPalette.line).frame(height: 0.5) }
  }
  private var footer: some View {
    HStack(spacing: 0) {
      ForEach(Tab.allCases, id: \.rawValue) { item in
        if item == .home {
          tabButton(item).contextMenu { PetAppearanceOptions(compact: true) }
        } else if item == .friends {
          tabButton(item).buttonStyle(FriendsTabPress { pressed in
            preparingFriends = pressed && tab == .home && signedIn
          })
        } else { tabButton(item) }
      }
    }.buttonStyle(.plain)
  }
  private func tabButton(_ item: Tab) -> some View {
    let unread = item == .messages
      ? (noticeBadge ? timeline?.messages?.lazy.filter { !$0.seen }.count ?? 0 : 0)
        + (dmBadge ? timeline?.threads?.lazy.filter { !$0.seen }.count ?? 0 : 0) : 0
    let color = overMedia
      ? (item == tab ? PetPalette.feedSelection : Color.white.opacity(0.83))
      : (item == tab ? PetPalette.accent : PetPalette.secondary)
    return Button {
      navigate(item)
    } label: {
      Text(item.rawValue).font(.system(size: 16, weight: item == tab ? .bold : .medium))
        .foregroundStyle(color)
        .overlay(alignment: .topTrailing) {
          if item == .messages && unread > 0 {
            Text(unread > 99 ? "99+" : String(unread)).font(.system(size: 10, weight: .bold))
              .foregroundStyle(.white).padding(.horizontal, 4).background(PetPalette.ember, in: Capsule())
              .offset(x: 13, y: -6)
          }
        }.frame(maxWidth: .infinity, minHeight: 46).contentShape(Rectangle())
    }.accessibilityLabel(item.rawValue).accessibilityIdentifier("nav." + String(describing: item))
  }
  @ViewBuilder private func directory(_ mode: Panel) -> some View {
    if mode == .search, let token {
      PetSearch(token: token, cached: timeline?.nextCursor == nil ? timeline?.groups : nil,
                expired: { handle(PetService.Issue.api("SIGN_IN")) }, close: { panel = nil }) { c, results in
        if searchOrigin == nil { searchOrigin = SearchOrigin(tab: tab, mode: feedMode, id: current?.id) }
        searchPreview = allCards.index(of: c.id) == nil ? PetFeedCards(results) : nil
        reveal(c)
        panel = nil
      }
    } else { library }
  }
  private var library: some View {
    let pets = (timeline?.groups ?? []).filter { $0.petId == nil }.filter { c in
      libraryQuery.isEmpty
        || [c.displayName, c.directorySummary, c.title ?? ""].contains {
          $0.localizedCaseInsensitiveContains(libraryQuery)
        }
    }
    return NavigationStack {
      List {
        TextField("名称、成员、物种或作品标题", text: $libraryQuery)
          .accessibilityIdentifier("pet.search.input").submitLabel(.search)
          .autocorrectionDisabled().textInputAutocapitalization(.never)
        if timeline?.nextCursor != nil { catalogueStatus }
        else if pets.isEmpty { Text("没有找到匹配的爱宠") }
        ForEach(pets) { c in
          HStack {
            Button {
              reveal(c)
              panel = nil
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                Text(c.displayName).bold()
                Text(c.directorySummary + " · " + c.adoptionLabel(for: timeline?.me)).font(.caption).foregroundStyle(
                  .secondary)
              }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }.buttonStyle(.plain)
            Group {
              Button(c.following ? "已关注" : "关注") { act(c.following ? "unfollow" : "follow", c) }
                .buttonStyle(.bordered).disabled(
                  awaitingMark(c.following ? "unfollow" : "follow", c))
            }
          }
        }
      }
      .scrollContentBackground(.hidden).background(PetPalette.canvas)
      .navigationTitle("关注爱宠")
      .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("关闭") { panel = nil } } }
    }
  }
  private func caption(_ c: PetChannel) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        Button { openProfile(c) } label: {
          Text("@" + c.displayName).font(.system(size: 17, weight: .bold))
        }.buttonStyle(.plain).accessibilityLabel(c.displayName)
          .accessibilityIdentifier("pet.profile." + c.id)
        Button { if signedIn { keeperPet = c } else { account() } } label: {
          Label("小比兜", systemImage: "sun.max.fill").font(.caption.weight(.semibold)).padding(.vertical, 5)
        }.accessibilityIdentifier("keeper.open." + c.id)
        Text(c.age).font(.system(size: 10, weight: .medium)).foregroundStyle(.white.opacity(0.85))
        if c.format == "video" || c.albumTrack != nil {
          FeedMediaStatus(playback: playback, channel: c, movie: movie(for: c), active: current?.id == c.id, online: online) { url in
            paused = false
            playback.retry(url, play: !sheet)
          }
        }
      }
      if c.format == "album", let pages = c.pages, !pages.isEmpty {
        let index = min(max(0, albumPosition?.card == c.id ? albumPosition?.page ?? 0 : 0), pages.count - 1)
        let page = pages[index]
        HStack(alignment: .firstTextBaseline) {
          workTitle(c).font(.subheadline.weight(.semibold))
          Spacer(minLength: 4)
          Text("\(index + 1) / \(pages.count) · 图文").font(.caption2).monospacedDigit()
        }
        if expandedID == c.id {
          ScrollView {
            VStack(alignment: .leading, spacing: 6) {
              Text(page.text)
              if let intro = c.intro { Text(intro) }
            }.frame(maxWidth: .infinity, alignment: .leading)
          }.font(.footnote).frame(height: 86)
          Button("收起") { expandedID = nil }.font(.footnote.weight(.semibold)).accessibilityLabel("收起文案")
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text(page.text).font(.footnote).lineLimit(1).accessibilityIdentifier("album.caption." + c.id)
            Spacer(minLength: 0)
            Button("展开") { expandedID = c.id }.font(.footnote.weight(.semibold)).accessibilityLabel("展开文案")
          }
        }
      } else {
        workTitle(c).font(.subheadline.weight(.semibold))
        HStack(alignment: .lastTextBaseline, spacing: 4) {
          Text(c.intro ?? c.species).lineLimit(expandedID == c.id ? nil : 1)
          Button(expandedID == c.id ? "收起" : "展开") { expandedID = expandedID == c.id ? nil : c.id }
            .fontWeight(.bold).fixedSize().accessibilityLabel(expandedID == c.id ? "收起文案" : "展开文案")
        }
        if expandedID == c.id { Text(c.directorySummary + " · " + c.adoptionLabel(for: timeline?.me)).font(.caption) }
      }
    }.font(.system(size: 14)).shadow(color: .black.opacity(0.85), radius: 2, y: 1)
  }
  private func controls(_ c: PetChannel, size: CGSize) -> some View {
    let x: CGFloat = 27
    let h = size.height
    let following = visibleMark("follow", c, confirmed: c.following)
    let loved = visibleMark("heart", c, confirmed: c.loved)
    let saved = visibleMark("save", c, confirmed: c.saved == true)
    let hearts = max(0, c.hearts + (loved ? 1 : 0) - (c.loved ? 1 : 0))
    let saves = c.saves.map { max(0, $0 + (saved ? 1 : 0) - (c.saved == true ? 1 : 0)) }
    let canComment = c.format != "live"
    let comments = commentCounts[c.id] ?? c.comments ?? 0
    let portraitY = h * (canComment ? 0.34 : 0.425)
    return ZStack(alignment: .topLeading) {
      ZStack(alignment: .top) {
        Button { openProfile(c) } label: {
          PetPortrait(card: c, primary: allCards.exactCard(c.petIdentity))
            .frame(width: 46, height: 46).clipShape(Circle())
            .overlay(Circle().stroke(.white, lineWidth: 1.5))
        }.accessibilityLabel(c.displayName + "的主页").accessibilityIdentifier("pet.avatar." + c.id)
          .accessibilityValue(c.directorySummary)
        Button {
          if signedIn { adoptionPet = c } else { adoptionAfterLogin = c.id; account() }
        } label: {
          Text(c.adoptionLabel(for: timeline?.me)).font(.system(size: 10, weight: .bold)).padding(.horizontal, 6)
            .padding(.vertical, 3).background(.black.opacity(0.78), in: Capsule())
            .frame(minWidth: 44, minHeight: 25).contentShape(Rectangle())
        }.offset(y: -12)
          .accessibilityLabel(c.adoptionLabel(for: timeline?.me)).accessibilityIdentifier("pet.adoption." + c.id)
      }.buttonStyle(.plain).position(x: x, y: portraitY)
      Button {
        act(c.following ? "unfollow" : "follow", c)
      } label: {
        Image(systemName: following ? "checkmark" : "plus").font(.system(size: 11, weight: .bold))
          .frame(width: 18, height: 18).background(
            following ? Color(white: 0.25) : PetPalette.ember, in: Circle()
          )
          .frame(width: 28, height: 28).contentShape(Rectangle())
      }.accessibilityLabel(following ? "已关注" : "关注").disabled(
        awaitingMark(c.following ? "unfollow" : "follow", c)
      )
      .position(x: x, y: portraitY + 23)
      Button {
        act(c.loved ? "unheart" : "heart", c)
      } label: {
        railLabel("heart.fill", String(hearts), color: loved ? PetPalette.sun : .white)
      }.accessibilityLabel(loved ? "已点赞" : "点赞").disabled(
        awaitingMark(c.loved ? "unheart" : "heart", c)
      )
      .position(x: x, y: h * (canComment ? 0.433 : 0.518))
      if canComment {
        Button {
          if signedIn { commentWork = c } else { commentAfterLogin = c; account() }
        } label: {
          railLabel("ellipsis.bubble.fill", comments > 0 ? String(comments) : "评论")
        }.accessibilityLabel("评论").accessibilityValue("\(comments) 条")
          .accessibilityIdentifier("work.comments").position(x: x, y: h * 0.518)
      }
      Button {
        guard signedIn else {
          account()
          return
        }
        if let owner = c.owner, owner.id != timeline?.me?.id {
          peer = owner
        } else {
          adoptionPet = c
        }
      } label: {
        railLabel("paperplane.fill", "沟通")
      }.accessibilityLabel("沟通")
        .position(x: x, y: h * (canComment ? 0.687 : 0.603))
      Button {
        act(c.saved == true ? "unsave" : "save", c)
      } label: {
        railLabel(
          "star.fill", saves.map(String.init) ?? (saved ? "已收藏" : "收藏"),
          color: saved ? .yellow : .white)
      }.accessibilityLabel(saved ? "已收藏" : "收藏").disabled(
        awaitingMark(c.saved == true ? "unsave" : "save", c)
      )
      .position(x: x, y: h * (canComment ? 0.603 : 0.687))
      Group {
        if signedIn {
          ShareLink(
            item: [c.displayName, c.title, c.intro, c.movie?.absoluteString].compactMap { $0 }
              .joined(separator: "\n")
          ) { railLabel("arrowshape.turn.up.right.fill", "分享") }
        } else {
          Button {
            account()
          } label: {
            railLabel("arrowshape.turn.up.right.fill", "分享")
          }
        }
      }.accessibilityLabel("分享").position(x: x, y: h * 0.772)
      Button {
        openLive(c)
      } label: {
        VStack(spacing: 2) {
          Image(systemName: "dot.radiowaves.left.and.right").font(.system(size: 18, weight: .bold))
            .frame(width: 30, height: 30).background(.black.opacity(0.65), in: Circle())
          Text("直播间").font(.system(size: 10, weight: .semibold))
        }.frame(width: 50, height: 44)
      }.accessibilityLabel(c.format == "live" ? "进入直播间" : "直播间")
        .position(x: x, y: h * 0.857)
    }.frame(width: 2 * x, height: size.height).buttonStyle(.plain).foregroundStyle(.white).shadow(
      color: .black.opacity(0.42), radius: 2, y: 1)
      .position(x: size.width * 0.92, y: size.height / 2)
  }
  private func railLabel(_ icon: String, _ caption: String, color: Color = .white) -> some View {
    VStack(spacing: 2) {
      Image(systemName: icon).font(.system(size: 30, weight: .bold)).foregroundStyle(color)
      Text(caption).font(.system(size: 11, weight: .semibold)).monospacedDigit()
    }.frame(width: 50, height: 48).contentShape(Rectangle())
  }
  private func art(_ image: String, _ size: CGSize) -> some View {
    Image(image == "dusk" ? "BloomDusk.jpg" : "BloomPoster.jpg").resizable().scaledToFill().frame(
      width: size.width, height: size.height
    ).clipped().accessibilityHidden(true)
  }
  private func secondary(_ destination: Tab) -> some View {
    Group {
      if let timeline, let token, signedIn {
        PetSocialPages(tab: destination, timeline: timeline, revision: catalogueRevision, busy: busy, token: token,
                       composing: $composingMessage, filter: $filter, search: { showDirectory(.search) }, discover: { showDirectory(.library) },
                       open: { work, items in
                         searchOrigin = SearchOrigin(tab: tab, mode: feedMode, id: selected)
                         searchPreview = PetFeedCards(items)
                         reveal(work)
                       }, follow: { act("follow", $0) }, adoption: { adoptionPet = $0 }, keeper: { keeperPet = $0 },
                       chat: { peer = $0 }, read: { message in Task { await read(message) } },
                       updateAccount: { try await updateAccount($0, token: token) },
                       recentUnits: $recentLiveUnits, clearMedia: {
                         posters.trim(keeping: nil)
                         TrialPoster.trim()
                         playback.release()
                         playback.clearPreload()
                         MemberAvatarCache.clear()
                       },
                       logout: { Task { await logout() } }, refresh: { await load() },
                       retry: { Task { await load() } }, failed: errorText != nil)
      } else {
        Button("登录 / 注册") { account() }.buttonStyle(PetActionStyle())
      }
    }.frame(maxWidth: .infinity, maxHeight: .infinity)
  }
  private func liveFollow(_ pet: String, following: Bool) {
    directoryRequest = UUID() // Invalidate reads started before the follow receipt.
    var pages: Set<String> = [pet]
    if let index = rooms.firstIndex(where: { $0.contains(pet) }) {
      rooms[index].setFollowed(following)
      pages.formUnion(rooms[index].pets.map(\.id))
    }
    liveMarksChanged = true
    guard let timeline else { return }
    let patch = timeline.followPatch(pages: pages, following: following)
    if !patch.groups.isEmpty { apply(patch) }
  }

  private func refreshRooms(_ token: String) async -> Bool {
    let request = UUID()
    directoryRequest = request
    do {
      let list = try await api.liveDirectory(token: token)
      guard !Task.isCancelled, self.token == token, directoryRequest == request else { return true }
      if rooms != list {
        let previous = cardList
        let changed = rooms.map(\.pets) != list.map(\.pets) || rooms.map(\.title) != list.map(\.title)
        rooms = list
        // Audience changes should not reorder the mixed feed or reset its player.
        if changed {
          rebuildLiveCards()
          selected = cardList.retainedSelection(selected, from: previous)
        }
      }
      return true
    } catch PetService.Issue.api("SIGN_IN") {
      if self.token == token { handle(PetService.Issue.api("SIGN_IN")) }
    } catch { /* Retain the last good room list while reconnecting. */ }
    return false
  }

  private func rememberLive(_ pet: String) {
    guard let unit = rooms.first(where: { $0.contains(pet) })?.identity else { return }
    if rememberHistory { recentLiveUnits = [unit] + recentLiveUnits.filter { $0 != unit }.prefix(19) }
    if feedMode == .live { hubUnit = unit }
  }
  private func openLive(_ c: PetChannel) {
    guard signedIn else {
      account()
      return
    }
    notice = nil
    errorText = nil
    live = c
  }
  private func account() {
    returnPet = current?.id
    errorText = nil
    sheet = true
  }
  private func changeAdoption(_ adopt: Bool, pet: String, token: String) async throws -> PetChannel {
    guard self.token == token else { throw PetService.Issue.api("SIGN_IN") }
    guard !busy else { throw PetService.Issue.api("BUSY") }
    busy = true
    defer { if self.token == token { busy = false } }
    let patch = try await api.interact(adopt ? "adopt" : "unadopt", group: pet, token: token)
    guard self.token == token else { throw PetService.Issue.api("SIGN_IN") }
    guard let updated = patch.groups.first(where: { $0.id == pet }),
          (updated.adoptedAt != nil) == adopt else { throw PetService.Issue.api("GROUP_CLOSED") }
    guard await applyCatalogue(patch) else { throw CancellationError() }
    return updated
  }
  @ViewBuilder private var catalogueStatus: some View {
    if errorText != nil { Button("重试加载目录") { Task { await load() } } }
    else { ProgressView("正在加载完整目录") }
  }
  private func applyCatalogue(_ response: PetTimeline, metadataOnly: Bool = false, rerank: Bool = false) async -> Bool {
    let patch = response.catalogMode == "patch"
    if metadataOnly || (patch && response.groups.isEmpty) {
      apply(response, metadataOnly: metadataOnly)
      return true
    }
    let requestedToken = token
    while true {
      let revision = catalogueRevision
      let snapshot = await FeedCatalogue.prepare(response, merging: timeline, recommendations: recommendations,
        keeping: rerank || cardList.ids.isEmpty ? [] : discoverCards.ids, rooms: rooms,
        relatedTo: workOrigin?.id, relatedOrder: relatedCards.ids)
      guard token == requestedToken, !Task.isCancelled else { return false }
      if revision == catalogueRevision {
        apply(response, rerank: rerank, prepared: snapshot)
        return true
      }
      // A page may have landed while a write receipt was being merged.
      // Rebase a patch on the new data. A stale full response needs a fresh read.
      if !patch { catalogueRefresh.request(); return false }
    }
  }

  private func apply(_ response: PetTimeline, metadataOnly: Bool = false, rerank: Bool = false,
                     prepared: FeedCatalogue? = nil) {
    let previous = cardList
    let data = prepared?.data ?? timeline?.applying(response, metadataOnly: metadataOnly) ?? response
    if metadataOnly || (response.catalogMode == "patch" && response.groups.isEmpty) {
      timeline = data
      return
    }
    timeline = data
    if !commentCounts.isEmpty {
      for work in response.groups where work.comments != nil { commentCounts.removeValue(forKey: work.id) }
    }
    install(prepared ?? FeedCatalogue(data, recommendations: recommendations,
      keeping: rerank || previous.ids.isEmpty ? [] : discoverCards.ids, rooms: rooms))
    OpeningClips.select(discoverCards.channels.first?.movie)
    if mine { selectedPetID = memberPets.cards(for: selectedPetID).channels.first?.petIdentity }
    if let preview = searchPreview {
      if response.catalogMode == "patch" {
        searchPreview = PetFeedCards(PetFeedCards.updating(preview.channels, with: response.groups))
      } else if data.nextCursor == nil {
        let visible = preview.ids.compactMap { id in allCards.index(of: id).map { data.groups[$0] } }
        searchPreview = visible.isEmpty ? nil : PetFeedCards(visible)
      }
    }
    if !data.signedIn { feedMode = .discover }
    selected = rerank && canEnterWork ? cardList.ids.first : cardList.retainedSelection(selected, from: previous)
  }
  private func refreshCatalogueWhenReady() {
    guard catalogueRefresh.pending, restored, scene == .active, online, !busy else { return }
    Task { await load(queuedOnly: true) }
  }
  private func cancelPage() {
    pageTask?.cancel()
    pageTask = nil
    failedPageCursor = nil
  }
  private func loadNextPageIfNeeded(retry: Bool = false) {
    guard online, scene == .active, tab == .home, !busy, !needsFullCatalogue, searchPreview == nil, pageTask == nil,
      let feed = timeline, let cursor = feed.nextCursor, failedPageCursor != cursor,
      retry || cardList.ids.suffix(4).contains(where: { $0 == selected })
    else { return }
    let requestedToken = token
    pageTask = Task {
      defer { if !Task.isCancelled { pageTask = nil } }
      do {
        // A follow applies to sibling works on the next page too. If an interaction
        // lands during the read or index build, fetch this cursor again.
        while true {
          guard !Task.isCancelled, token == requestedToken, timeline?.nextCursor == cursor else { return }
          let revision = catalogueRevision
          let page = try await api.cataloguePage(token: requestedToken, after: cursor)
          guard !Task.isCancelled, token == requestedToken, let latest = timeline, latest.nextCursor == cursor else { return }
          guard catalogueRevision == revision else { continue }
          guard latest.username == page.username else { throw PetService.Issue.api("SIGN_IN") }
          let next = await FeedCatalogue.appending(page, after: cursor, to: latest,
            recommendations: recommendations, keeping: discoverCards.ids, rooms: rooms,
            relatedTo: workOrigin?.id, relatedOrder: relatedCards.ids)
          guard !Task.isCancelled, token == requestedToken, timeline?.nextCursor == cursor else { return }
          guard catalogueRevision == revision else { continue }
          // Keep any newer inbox metadata.
          timeline?.groups = next.data.groups
          timeline?.nextCursor = next.data.nextCursor
          install(next)
          break
        }
        errorText = nil
      } catch {
        guard !Task.isCancelled, token == requestedToken, timeline?.nextCursor == cursor else { return }
        if case PetService.Issue.api("INPUT") = error {
          pageTask = nil
          Task { await load(resetPosition: true) }
        } else {
          failedPageCursor = cursor
          handle(error)
        }
      }
    }
  }
  private func load(queuedOnly: Bool = false, resetPosition: Bool = false, metadataOnly: Bool = false, publicationChanged: Bool = false, rerank: Bool = false) async {
    let ready = !busy && (!queuedOnly || (restored && scene == .active && online))
    guard catalogueRefresh.begin(queuedOnly: queuedOnly, ready: ready) else { return }
    cancelPage()
    let requestedToken = token
    busy = true
    defer { if token == requestedToken { busy = false } }
    do {
      let metadata = metadataOnly && requestedToken != nil && timeline?.signedIn == true
      let restoringDeepCatalogue = requestedToken != nil && timeline?.nextCursor == nil
        && (allCards.index(of: selected) ?? 0) >= PetService.guestPageSize
      var unpaged = !metadata && (needsFullCatalogue || restoringDeepCatalogue || searchPreview != nil || (publicationChanged && (authorOpen || live != nil)))
      #if DEBUG
        unpaged = unpaged || PetPlaybackProbe.enabled
      #endif
      let data = try await api.timeline(token: requestedToken, retaining: resetPosition || metadata ? nil : selected,
                                        origin: resetPosition || metadata ? nil : workOrigin?.id,
                                        loadedCount: timeline?.groups.count ?? 0, complete: unpaged)
      guard !Task.isCancelled, token == requestedToken else { return }
      guard await applyCatalogue(data, metadataOnly: metadata, rerank: rerank) else { return }
      if publicationChanged && data.nextCursor == nil {
        if let room = live, allCards.exactCard(room.petIdentity) == nil { live = nil }
        if let origin = profileOrigin, allCards.exactCard(origin.entry.petIdentity) == nil { profileOrigin = nil }
        if authorOpen, let entry = author.item, allCards.exactCard(entry.petIdentity) == nil { closeAuthor() }
      }
      errorText = nil
    } catch {
      if token == requestedToken { handle(error) }
    }
  }
  private func handle(_ error: Error) {
    if Task.isCancelled { return }
    guard case PetService.Issue.api(let code) = error else {
      errorText = "连接中断，请检查网络后重试"
      return
    }
    if code == "SIGN_IN" && token != nil {
      let closingRoom = live != nil
      try? PetSession.save(nil)
      discardMemberState()
      loginAfterRoom = closingRoom
      sheet = !closingRoom
      catalogueRefresh.request()
      refreshCatalogueWhenReady()
    }
    errorText =
      [
        "INVALID": "账号或密码不正确", "INPUT": "请检查账号格式", "TAKEN": "该账号已被使用",
        "INVITE": "邀请码无效、已使用、已停用或已过期",
        "KEYCHAIN": "暂时无法访问本机钥匙串，请解锁设备后重试",
        "WEAK_PASSWORD": "请换一个更安全的字母数字组合", "SIGN_IN": "请重新登录", "DISABLED": "当前设备未启用此能力",
        "QUOTA": "今日演示次数已用完", "GROUP_CLOSED": "素材已下架，请刷新", "SLOW_DOWN": "尝试过于频繁，请稍后再试",
      ][code] ?? String(localized: "brand.connectionError")
  }
  private func login(_ register: Bool, _ name: String, _ password: String, _ invite: String) async {
    guard !busy else { return }
    cancelPage()
    busy = true
    let intent = pending
    let target = returnPet ?? selected
    let visitedCount = timeline?.groups.count ?? 0
    do {
      let (key, first) = try await api.signIn(
        register: register, username: name, password: password, invite: invite)
      do {
        try PetSession.save(key)
      } catch {
        Task { try? await api.logout(token: key) }
        busy = false
        errorText = register
          ? "账号已注册，但无法保存登录信息。请解锁设备后切换到登录。"
          : "无法将登录信息保存到本机钥匙串，请解锁设备后重试"
        return
      }
      token = key
      var data = first
      var restoredTarget = true
      do {
        data = try await api.restoring(first, token: key, selected: target, origin: workOrigin?.id, loadedCount: visitedCount)
      } catch {
        guard token == key else { return }
        if case PetService.Issue.api("SIGN_IN") = error { handle(error); return }
        restoredTarget = false
      }
      guard token == key else { return }
      apply(data)
      errorText = nil
      sheet = false
      busy = false
      if let intent {
        if let c = data.groups.first(where: { $0.id == intent.1 }) { act(intent.0, c) }
        else { notice = restoredTarget ? "原作品已下架，未执行互动" : "已登录。原作品加载失败，请重新打开后互动。" }
      }
    } catch {
      busy = false
      handle(error)
    }
  }
  private func updateAccount(_ change: PetAccountChange, token requested: String) async throws {
    guard token == requested else { throw PetService.Issue.api("SIGN_IN") }
    guard !busy else { throw PetService.Issue.api("BUSY") }
    busy = true
    defer { if token == requested { busy = false } }
    do {
      let profile = try await api.changeAccount(change, token: requested)
      guard token == requested else { throw PetService.Issue.api("SIGN_IN") }
      if let profile, var data = timeline {
        data.updateProfile(profile)
        guard await applyCatalogue(data) else { throw CancellationError() }
      }
    } catch {
      if token == requested, case PetService.Issue.api("SIGN_IN") = error { handle(error) }
      throw error
    }
  }
  private func logout() async {
    guard let token else { return }
    do { try PetSession.retire(token) } catch { handle(error); return }
    discardMemberState()
    Task { await revokeRetiredSessions() }
    await load()
  }
  private func revokeRetiredSessions() async {
    #if DEBUG
      guard !PetPlaybackProbe.enabled else { return }
    #endif
    await PetSession.revokeRetired(using: api)
  }
  private func discardMemberState() {
    MemberAvatarCache.clear()
    cancelPage()
    token = nil
    timeline = nil
    recommendations = FeedRecommendations()
    workOrigin = nil
    relatedCards = PetFeedCards()
    allCards = PetFeedCards()
    memberPets = MemberPetFeeds()
    session.live.stop()
    rooms = []
    discoverCards = PetFeedCards()
    rebuildLiveCards()
    selectedPetID = nil
    contextPet = nil
    commentWork = nil
    commentAfterLogin = nil
    commentCounts = [:]
    keeperPet = nil
    author = FeedAuthorSlide()
    authorOpen = false
    selected = nil
    paused = false
    clean = false
    resetBoost()
    playback.release()
    playback.clearPreload()
    posters.update([])
    peer = nil
    composingMessage = false
    adoptionPet = nil
    live = nil
    panel = nil
    profileOrigin = nil
    searchOrigin = nil
    searchPreview = nil
    searchAfterLogin = false
    liveAfterLogin = false
    liveMarksChanged = false
    hubDirectory = false
    hubFill = true
    hubUnit = nil
    recentLiveUnits = []
    adoptionAfterLogin = nil
    sheet = false
    feedMode = .discover
    activeMark = nil
    marks = []
    pending = nil
    returnPet = nil
    filter = "收藏"
    tab = .home
    requestIDs = [:]
    notice = nil
    errorText = nil
    busy = false
  }
  // Pending changes are local to this pet and disappear on acknowledgement or failure.
  private func visibleMark(_ kind: String, _ c: PetChannel, confirmed: Bool) -> Bool {
    if awaitingMark("un" + kind, c) { return false }
    return awaitingMark(kind, c) || confirmed
  }
  private func awaitingMark(_ kind: String, _ c: PetChannel) -> Bool {
    let intent = MarkIntent(kind: kind, group: c.id)
    return activeMark == intent || marks.contains(intent)
  }
  // Each response carries a full timeline. Apply mark responses in the order the user tapped.
  private func sendNextMark() {
    guard !busy, let token, signedIn else { return }
    while !marks.isEmpty {
      let next = marks.removeFirst()
      if allCards.index(of: next.group) != nil || searchPreview?.index(of: next.group) != nil {
        activeMark = next
        sendInteraction(next.kind, group: next.group, token: token, demo: false)
        return
      }
    }
  }
  private func act(_ kind: String, _ c: PetChannel) {
    guard let token, signedIn else {
      pending = (kind, c.id)
      account()
      return
    }
    if kind == "light" || kind == "feed" {
      guard !busy else { return }
      sendInteraction(kind, group: c.id, token: token, demo: true)
    } else if !awaitingMark(kind, c) {
      marks.append(MarkIntent(kind: kind, group: c.id))
      sendNextMark()
    }
  }
  private func sendInteraction(_ kind: String, group: String, token: String, demo: Bool) {
    let key = group + "/" + kind
    if demo && requestIDs[key] == nil { requestIDs[key] = UUID().uuidString }
    busy = true
    Task {
      defer {
        if self.token == token {
          activeMark = nil
          busy = false
          sendNextMark()
        }
      }
      do {
        let data = try await api.interact(kind, group: group, token: token, request: requestIDs[key])
        guard self.token == token else { return }
        if kind == "follow" || kind == "unfollow" {
          directoryRequest = UUID()
          let changed = Set(data.groups.map(\.petIdentity))
          for i in rooms.indices where rooms[i].pets.contains(where: { changed.contains($0.id) }) {
            if let state = data.groups.first(where: { rooms[i].contains($0.petIdentity) })?.following {
              rooms[i].setFollowed(state)
            }
          }
        }
        guard await applyCatalogue(data) else { return }
        requestIDs[key] = nil
        errorText = nil
        if demo { notice = "演示回执已送达消息页" }
      } catch {
        if self.token == token { handle(error) }
      }
    }
  }
  private func read(_ message: TrialMessage) async {
    guard let token, !busy, !message.seen else { return }
    busy = true
    defer { if self.token == token { busy = false } }
    do {
      let data = try await api.read(message.id, token: token)
      guard self.token == token else { return }
      apply(data)
      errorText = nil
    } catch {
      if self.token == token { handle(error) }
    }
  }
}
private struct PetSearch: View {
  let token: String
  let cached: [PetChannel]?
  let expired, close: () -> Void
  let open: (PetChannel, [PetChannel]) -> Void
  private struct Query: Equatable { let token, term: String; let attempt: Int }
  private struct More: Equatable { let query: Query; let cursor: String? }
  @State private var query = ""
  @State private var attempt = 0
  @State private var completed: Query?
  @State private var page: PetSearchPage?
  @State private var loadAfter: String?
  @State private var error: String?
  @State private var legacy = false
  @State private var legacyCards: [PetChannel]?
  @FocusState private var focused: Bool

  var body: some View {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let key = Query(token: token, term: term, attempt: attempt)
    NavigationStack {
      VStack(spacing: 0) {
        HStack {
          Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
          TextField("爱宠名称、成员、物种或作品", text: $query, prompt: Text("爱宠名称、成员、物种或作品").foregroundColor(PetPalette.secondary))
            .accessibilityIdentifier("pet.search.input").focused($focused).submitLabel(.search)
            .onSubmit { focused = false }.autocorrectionDisabled().textInputAutocapitalization(.never)
          if !query.isEmpty {
            Button { query = ""; focused = true } label: {
              Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
            }.accessibilityLabel("清除搜索")
          }
        }.padding(.horizontal, 12).frame(minHeight: 46)
          .background(PetPalette.surface, in: .rect(cornerRadius: 14)).padding(.horizontal)
        if term.utf16.count > 100 {
          Text("搜索词最多 100 个字符").padding()
          Spacer()
        } else if completed != key {
          ProgressView("正在搜索").padding()
          Spacer()
        } else if let page {
          if page.pets.isEmpty && page.works.isEmpty {
            ContentUnavailableView(term.isEmpty ? "暂无已发布的爱宠" : "没有找到相关结果", systemImage: "magnifyingglass")
          } else {
            List {
              if !page.pets.isEmpty {
                Section("爱宠") { ForEach(page.pets) { c in
                  row(c, title: c.displayName, subtitle: c.directorySummary, kind: "pet", candidates: page.pets)
                } }
              }
              if !page.works.isEmpty {
                Section("作品") { ForEach(page.works) { c in
                  let format = c.format == "live" ? "直播间" : c.format == "album" ? "图文" : "短视频"
                  row(c, title: c.title ?? c.displayName, subtitle: c.displayName + " · " + format,
                      kind: "work", candidates: page.works)
                } }
              }
              if let cursor = page.nextCursor {
                Button(error ?? "加载更多结果") { loadAfter = cursor }
                  .accessibilityIdentifier("search.more").disabled(loadAfter != nil)
                  .onAppear { if error == nil && loadAfter == nil { loadAfter = cursor } }
              }
            }.accessibilityIdentifier("search.results").listStyle(.plain)
              .scrollContentBackground(.hidden).scrollDismissesKeyboard(.interactively)
          }
        } else {
          Text(error ?? "搜索暂时无法连接").padding()
          Button("重试搜索") { attempt += 1 }
          Spacer()
        }
      }.background(PetPalette.canvas).navigationTitle("搜索").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("关闭", action: close) } }
        .onAppear { focused = true }
        .task(id: key) {
          page = nil; loadAfter = nil; error = nil
          guard term.utf16.count <= 100 else { return }
          do {
            if !term.isEmpty { try await Task.sleep(for: .milliseconds(140)) }
            let result = try await firstPage(term)
            guard !Task.isCancelled else { return }
            page = result
          } catch {
            guard !Task.isCancelled else { return }
            if case PetService.Issue.api("SIGN_IN") = error { expired(); return }
            self.error = "搜索暂时无法连接"
          }
          completed = key
        }
        .task(id: More(query: key, cursor: loadAfter)) {
          guard completed == key, let cursor = loadAfter, page?.nextCursor == cursor else { return }
          do {
            let next = try await PetService.shared.search(term, after: cursor, token: token)
            guard !Task.isCancelled, completed == key, loadAfter == cursor else { return }
            page?.append(next, after: cursor)
            error = nil
          } catch {
            guard !Task.isCancelled, completed == key else { return }
            if case PetService.Issue.api("SIGN_IN") = error { expired(); return }
            if case PetService.Issue.api("INPUT") = error { attempt += 1; return }
            self.error = "下一页未加载，点按重试"
          }
          loadAfter = nil
        }
    }
  }
  private func firstPage(_ term: String) async throws -> PetSearchPage {
    if !legacy {
      do { return try await PetService.shared.search(term, token: token) }
      catch PetService.Issue.api("SEARCH_UNAVAILABLE") {
        try Task.checkCancellation()
        legacy = true
      } catch let error as URLError {
        if let cached { return await localPage(cached, term: term) }
        throw error
      }
    }
    let groups: [PetChannel]
    if let existing = cached ?? legacyCards { groups = existing }
    else {
      groups = try await PetService.shared.timeline(token: token, complete: true).groups
      try Task.checkCancellation()
      legacyCards = groups
    }
    return await localPage(groups, term: term)
  }
  private func localPage(_ groups: [PetChannel], term: String) async -> PetSearchPage {
    let job = Task.detached(priority: .userInitiated) { PetCatalogueSearch.match(groups, term: term) }
    let result = await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
    return PetSearchPage(pets: result.pets, works: result.works, nextCursor: nil)
  }
  private func row(_ c: PetChannel, title: String, subtitle: String, kind: String, candidates: [PetChannel]) -> some View {
    Button { open(c, candidates) } label: {
      HStack(spacing: 12) {
        PetSymbol(name: kind == "pet" ? "pawprint.fill" : c.format == "album" ? "photo.on.rectangle" : c.format == "live" ? "video.fill" : "play.fill")
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.headline).foregroundStyle(PetPalette.text)
          Text(subtitle).font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        Spacer()
        Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(PetPalette.secondary)
      }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
    }.buttonStyle(.plain).listRowBackground(PetPalette.surface).accessibilityIdentifier("search." + kind + "." + c.id)
  }
}

private struct TrialAlbum: View {
  let channel: PetChannel
  let shelf: TrialPosterShelf<UIImage>
  let online: Bool
  @Binding var selection: Int
  let retry: () -> Void
  let surface: (_ page: Int, _ count: Int) -> FeedTouchSurface
  var body: some View {
    GeometryReader { geo in
      let pages = channel.pages ?? []
      TabView(selection: $selection) {
        ForEach(Array(pages.enumerated()), id: \.offset) { i, p in
          ZStack {
            PetPalette.mediaBackdrop
            // Keep retry in front of the gesture surface so the same tap cannot open a work.
            surface(i, pages.count)
            if let url = p.url {
              TrialPosterPhoto(shelf: shelf, url: url) { image in
                if let image {
                  Image(uiImage: image).resizable().scaledToFit()
                    .frame(width: geo.size.width, height: geo.size.height).clipped()
                    .allowsHitTesting(false)
                    .accessibilityLabel("第 \(i+1) 张图片").accessibilityIdentifier("album.image.\(channel.id).\(i)")
                } else if !online {
                  Text("等待网络").foregroundStyle(.white).offset(y: -70).allowsHitTesting(false)
                } else if shelf.failed.contains(url) {
                  Button("重新加载图片", action: retry).buttonStyle(.bordered).offset(y: -70)
                } else {
                  ProgressView().tint(.white).offset(y: -70).allowsHitTesting(false)
                }
              }
            } else if p.image == "dawn" || p.image == "dusk" {
              Image(p.image == "dusk" ? "BloomDusk.jpg" : "BloomPoster.jpg").resizable()
                .scaledToFit().frame(width: geo.size.width, height: geo.size.height).clipped()
                .allowsHitTesting(false)
            }
          }.tag(i)
        }
      }.tabViewStyle(.page(indexDisplayMode: .never))
    }
  }
}

private struct FeedMediaStatus: View {
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  @State private var audio: (url: URL, present: Bool)?
  @ObservedObject var playback: TrialPlayback
  let channel: PetChannel
  let movie: URL?
  let active, online: Bool
  let retry: (URL) -> Void

  var body: some View {
    Group {
      Text(soundLabel).font(.system(size: 10))
        .foregroundStyle(.white.opacity(0.8)).accessibilityIdentifier("media.status." + channel.id)
        .accessibilityValue(mediaStatus(channel, active: active))
        .task(id: inspectedURL) {
          guard let url = inspectedURL, let item = playback.player.currentItem,
            let tracks = try? await item.asset.loadTracks(withMediaType: .audio),
            !Task.isCancelled, playback.player.currentItem === item else { return }
          audio = (url, !tracks.isEmpty)
        }
      if active, let url = movie, !url.isFileURL {
        if !online && !playback.ready && !playback.hasCompleteClip(url) {
          Text("等待网络").font(.caption2)
        } else if playback.source == url && (playback.hint == .failed || playback.hint == .stalled) {
          Button("重试播放") { retry(url) }
            .font(.footnote.bold()).frame(minHeight: 44)
            .accessibilityIdentifier("media.retry." + channel.id)
        } else if playback.source == url && playback.hint == .slow {
          Text("视频加载中…").font(.caption2)
        }
      }
    }
  }
  private var inspectedURL: URL? {
    guard active, playback.ready, playback.source == movie else { return nil }
    return movie
  }
  private var soundLabel: String {
    let label = channel.soundMode == "preset" ? "内置配乐" : channel.soundMode == "custom" ? "自定义音轨" : "原声"
    if channel.albumTrack != nil { return muted ? "播放已静音" : label }
    guard movie != nil else { return "原创动态插画" }
    guard let url = inspectedURL, let audio, audio.url == url else { return "爱宠影像" }
    if !audio.present { return "原片无声" }
    return muted ? "播放已静音" : label
  }
  private func mediaStatus(_ channel: PetChannel, active: Bool) -> String {
    guard active, playback.ready, playback.source == (movie ?? TrialPlayback.bloom) else { return "等待画面" }
    #if DEBUG
      if PetPlaybackProbe.inspectItem { return playback.itemStamp }
    #endif
    return "画面就绪"
  }
}
