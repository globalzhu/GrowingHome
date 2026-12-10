import SwiftUI

// Keep the player alive without invalidating the pager and its hosted cards on decoder callbacks.
@MainActor private final class FeedPlaybackSession: ObservableObject {
  let playback = TrialPlayback()
}

struct PetFeed: View {
  private enum Tab: String, CaseIterable {
    case home = "首页"
    case friends = "朋友"
    case messages = "消息"
    case profile = "我"
  }
  private enum Panel: String, Identifiable {
    case search, library
    var id: String { rawValue }
  }
  @State private var panel: Panel?
  @State private var searchAfterLogin = false
  private struct SearchOrigin {
    let tab: Tab
    let mine: Bool
    let id: String?
  }
  @State private var searchOrigin: SearchOrigin?
  @State private var libraryQuery = ""
  @State private var expandedID: String?
  @State private var posters = TrialPosterShelf<UIImage>()
  @Environment(\.scenePhase) private var scene
  @StateObject private var session = FeedPlaybackSession()
  private var playback: TrialPlayback { session.playback }
  @State private var timeline: PetTimeline?
  @State private var token: String?
  @State private var restored = false
  @State private var mine = false
  @State private var paused = false
  @State private var sheet = false
  private struct MarkIntent: Equatable {
    let kind, group: String
  }
  @State private var busy = false
  @State private var marks: [MarkIntent] = []
  @State private var activeMark: MarkIntent?
  @State private var tab = Tab.home
  @State private var selected: String?
  @State private var returnPet: String?
  @State private var restoreScroll = 0
  @State private var live: PetChannel?
  @State private var adoptionPet: PetChannel?
  @State private var peer: TrialPerson?
  @State private var errorText: String?
  @State private var notice: String?
  @State private var filter = "收藏"
  @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
  @State private var limited = true
  @State private var online = true
  @State private var pressured = false
  @State private var pending: (String, String)?
  @State private var requestIDs: [String: String] = [:]
  private let api = PetService.shared
  private var signedIn: Bool { token != nil && timeline?.signedIn == true }
  private var channels: [PetChannel] { mine ? timeline?.favorites ?? [] : timeline?.groups ?? [] }
  private var current: PetChannel? {
    channels.first { $0.id == selected } ?? channels.first
  }
  private var video: URL? {
    guard tab == .home, scene == .active, live == nil, adoptionPet == nil, peer == nil
    else { return nil }
    if timeline == nil { return TrialPlayback.bloom }
    guard let c = current, (c.format ?? "video") == "video" else { return nil }
    if let movie = c.movie { return online || playback.source == movie || movie.isFileURL || playback.hasCompleteClip(movie) ? movie : nil }
    return TrialPlayback.bloom
  }

  private var feedScreen: some View {
    GeometryReader { safe in
      GeometryReader { _ in
        let bottom = safe.safeAreaInsets.bottom + 48
        Group {
          if tab == .home {
            ZStack(alignment: .top) {
              pager(footerHeight: bottom)
              LinearGradient(colors: [PetPalette.bar.opacity(0.70), .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: safe.safeAreaInsets.top + 6).allowsHitTesting(false).accessibilityHidden(true)
              header.padding(.top, max(30, safe.safeAreaInsets.top - 2))
            }
            .overlay(alignment: .bottom) {
              footer.frame(height: 48).padding(.bottom, safe.safeAreaInsets.bottom)
                .shadow(color: .black.opacity(0.60), radius: 2, y: 1)
                .background {
                  LinearGradient(colors: [.clear, .black.opacity(0.25), .black.opacity(0.50)],
                                 startPoint: .top, endPoint: .bottom).allowsHitTesting(false)
                }
            }
            .foregroundStyle(.white).tint(.white)
          } else {
            VStack(spacing: 0) {
              secondary.padding(.top, safe.safeAreaInsets.top)
              footer.frame(height: 48).padding(.bottom, safe.safeAreaInsets.bottom)
                .background(PetPalette.surface)
                .overlay(alignment: .top) { Rectangle().fill(PetPalette.line).frame(height: 0.5) }
            }
          }
        }
        .overlay(alignment: .bottom) {
          if let feedback = errorText ?? notice, !sheet && live == nil {
            HStack {
              Text(feedback).font(.footnote)
              Spacer()
              if errorText != nil { Button("重试") { Task { await load() } } }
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
          PetAdoption(pet: c, timeline: timeline, token: token).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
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
      .sheet(item: $live) { c in
        VStack(spacing: 22) {
          Text(c.displayName + "的直播间").font(.title.bold())
          if let token { UnitLivePlayer(pet: c.petId ?? c.id, token: token, note: c.liveNote) }
          if let cap = c.capability {
            Button(cap == "feed" ? "演示喂食" : "演示灯光互动") { act(cap, c) }.buttonStyle(
              .borderedProminent
            ).disabled(busy)
            Text("内测虚拟设备 · 每只每日一次，仅生成演示回执。").font(.footnote)
          } else {
            Text("未绑定演示设备").font(.footnote)
          }
          if let feedback = errorText ?? notice { Text(feedback).font(.footnote) }
          Button("返回") { live = nil }.buttonStyle(.bordered)
        }.padding().presentationBackground(PetPalette.canvas).tint(PetPalette.accent)
      }
  }

  private var monitoredFeed: some View {
    feedScreen
      .task(id: coverPages.compactMap(\.url)) {
        posters.update(coverPages.compactMap { page in
          guard let url = page.url else { return nil }
          return .init(url: url) { [api] in
            guard let data = try? await api.poster(page), !Task.isCancelled else { return nil }
            let image = await Task.detached(priority: .utility) { TrialPoster.decode(data) }.value
            guard let image, let cg = image.cgImage else { return nil }
            return (image, cg.bytesPerRow * cg.height)
          }
        })
      }
      #if DEBUG
        .task(id: timeline?.groups.map(\.id)) {
          await PetPlaybackProbe.run(groups: timeline?.groups ?? [], playback: playback) { id in
            selected = id
            restoreScroll += 1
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
        } else {
          playback.release()
          playback.clearPreload()
        }
      }
      .task {
        for await path in Connectivity.updates() {
          let reconnected = !online && path.online
          online = path.online
          limited = path.expensive
          if reconnected { Task { await revokeRetiredSessions() } }
        }
      }
  }

  private func handleConnectivity() {
    updatePlayback()
    guard online, let url = video else { return }
    let shouldPlay = !paused && !sheet && panel == nil
    playback.retry(url, play: shouldPlay)
  }

  var body: some View {
    monitoredFeed
      .onChange(of: limited) { updatePlayback() }
      .onChange(of: online) { handleConnectivity() }
      .onChange(of: video) { updatePlayback() }
      .onReceive(playback.$ready.removeDuplicates().filter { $0 }.receive(on: RunLoop.main)) { _ in
        updatePlayback()
      }
      .onChange(of: current?.id) {
        paused = false
        updatePlayback()
      }
      .onChange(of: sheet) { updatePlayback() }
      .onChange(of: panel) { updatePlayback() }
      .onChange(of: paused) { updatePlayback() }
      .onChange(of: busy) { if !busy { sendNextMark() } }
      .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
        lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        updatePlayback()
      }
      .onReceive(
        NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)
      ) { _ in
        pressured = true
        posters.trim(keeping: current?.pages?.first?.url)
        playback.clearPreload()
      }
      .onDisappear {
        posters.update([])
        playback.release()
        playback.clearPreload()
      }
  }
  private var coverPages: [TrialPage] {
    guard tab == .home, scene == .active, online, !sheet, panel == nil, live == nil,
      let i = channels.firstIndex(where: { $0.id == current?.id }) else { return [] }
    let prefetch = !limited && !pressured && !lowPower
    return channels[i...].prefix(prefetch ? 2 : 1).compactMap { $0.pages?.first }
  }
  private func updatePlayback() {
    let canRetain = tab == .home && scene == .active && !sheet && panel == nil
      && live == nil && adoptionPet == nil && peer == nil && !pressured && !lowPower
    let allowPreload = canRetain && !limited && online
    playback.display(video, play: !paused && !sheet && panel == nil, retainRecent: allowPreload, card: current?.id)
    guard allowPreload else { playback.clearPreload(keepCompleted: canRetain); return }
    guard video == nil || playback.ready,
      let i = channels.firstIndex(where: { $0.id == current?.id }) else { return }
    let upcoming = channels.dropFirst(i + 1).first { ($0.format ?? "video") == "video" }
    playback.warm(upcoming.map { $0.movie ?? TrialPlayback.bloom }, card: upcoming?.id)
  }
  private func pager(footerHeight: CGFloat) -> some View {
    GeometryReader { geo in
      let cards = channels
      if cards.isEmpty {
        emptyCard(size: geo.size)
      } else {
        PetPager(ids: cards.map(\.id), selected: selected, revision: restoreScroll,
                 refresh: { await load() }, select: { selected = $0 }) { index in
          card(cards[index], size: geo.size, footerHeight: footerHeight)
        }
      }
    }
  }
  private func emptyCard(size: CGSize) -> some View {
    ZStack {
      art("dawn", size)
      if timeline == nil {
        PetMovie(playback: playback, url: TrialPlayback.bloom).allowsHitTesting(
          false)
      }
      VStack(spacing: 14) {
        Text(mine ? "还没有关注的爱宠" : (timeline == nil ? String(localized: "brand.name") : "暂无已发布内容")).font(
          .title.bold())
        Button(mine ? "去遇见爱宠" : "刷新") {
          mine = false
          Task { await load() }
        }
      }
    }.frame(width: size.width, height: size.height)
  }
  private func card(_ c: PetChannel, size: CGSize, footerHeight: CGFloat) -> some View {
    ZStack(alignment: .bottomLeading) {
      if c.format == "album" {
        TrialAlbum(channel: c)
      } else {
        if c.pages?.first?.url != nil {
          TrialPosterPhoto(shelf: posters, url: c.pages?.first?.url) {
            PetPalette.mediaBackdrop
          }.frame(width: size.width, height: size.height).clipped()
        } else {
          art("dawn", size)
        }
        if (c.format ?? "video") == "video" {
          let url = c.movie ?? TrialPlayback.bloom
          PetMovie(playback: playback, url: url, card: c.id).id(url).allowsHitTesting(false)
        }
        Color.clear.contentShape(Rectangle()).onTapGesture(count: 2) { act("heart", c) }
          .onTapGesture {
            if c.format == "live" { openLive(c) } else { paused.toggle() }
          }
        if paused && c.id == current?.id && c.format == "video" {
          Image(systemName: "play.fill").font(.largeTitle).frame(
            maxWidth: .infinity, maxHeight: .infinity
          ).allowsHitTesting(false)
        }
      }
      LinearGradient(
        colors: [PetPalette.mediaShade.opacity(0.25), .clear, .clear, PetPalette.mediaShade.opacity(0.77)],
        startPoint: .top, endPoint: .bottom
      ).allowsHitTesting(false)
      caption(c).padding(.leading, 12).padding(.bottom, footerHeight + 8)
        .frame(width: size.width * 0.80, alignment: .leading)

    }.frame(width: size.width, height: size.height)
      .overlay { controls(c, size: size) }
      .clipped()
      .accessibilityHidden(current?.id != c.id)
      .id(c.id)
  }
  private var header: some View {
    HStack(spacing: 20) {
      ForEach([false, true], id: \.self) { isMine in
        Button { selectMine(isMine) } label: {
          Text(isMine ? "我的爱宠" : "遇见")
            .font(.system(size: 17, weight: mine == isMine ? .bold : .medium))
            .foregroundStyle(.white.opacity(mine == isMine ? 1 : 0.82))
            .frame(minWidth: 52, minHeight: 44)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
              if mine == isMine { Capsule().fill(PetPalette.sun).frame(width: 24, height: 2.5) }
            }
        }
        .accessibilityIdentifier(isMine ? "feed.mine" : "feed.discover")
        .accessibilityValue(isMine ? (signedIn ? "已登录" : "登录后查看") : "")
        .accessibilityAddTraits(mine == isMine ? .isSelected : [])
      }
    }.buttonStyle(.plain)
      .shadow(color: .black.opacity(0.62), radius: 3, y: 1)
      .frame(maxWidth: .infinity)
      .overlay(alignment: .trailing) {
        Button { showDirectory(.search) } label: {
          Image(systemName: "magnifyingglass").font(.system(size: 21, weight: .semibold))
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel("搜索").accessibilityIdentifier("feed.search")
          .padding(.trailing, 8).shadow(radius: 3)
      }
      .overlay(alignment: .leading) {
        if let origin = searchOrigin {
          Button {
            searchOrigin = nil
            tab = origin.tab
            mine = origin.mine
            selected = origin.id
            restoreScroll += 1
          } label: {
            Image(systemName: "chevron.backward").frame(width: 44, height: 44)
          }.accessibilityLabel("返回搜索前的位置").accessibilityIdentifier("feed.search.back")
            .padding(.leading, 8)
        }
      }
  }
  private func selectMine(_ value: Bool) {
    if value && !signedIn {
      account()
      return
    }
    searchOrigin = nil
    if mine == value { Task { await load() } }
    mine = value
    selected = channels.first?.id
    restoreScroll += 1
  }
  private func showDirectory(_ value: Panel) {
    if !signedIn {
      searchAfterLogin = value == .search
      account()
      return
    }
    libraryQuery = ""
    panel = value
  }
  private func reveal(_ c: PetChannel) {
    mine = false
    tab = .home
    selected = c.id
    restoreScroll += 1
  }
  private func navigate(_ item: Tab) {
    if item != .home && !signedIn {
      account()
      return
    }
    if item != tab { searchOrigin = nil }
    tab = item
    if item != .home { Task { await load() } }
    notice = nil
  }
  private var footer: some View {
    HStack(spacing: 0) {
      ForEach(Tab.allCases, id: \.rawValue) { item in
        if item == .home {
          tabButton(item).contextMenu { PetAppearanceOptions(compact: true) }
        } else { tabButton(item) }
      }
    }.buttonStyle(.plain)
  }
  private func tabButton(_ item: Tab) -> some View {
    let unread =
      (timeline?.messages?.filter { !$0.seen }.count ?? 0)
      + (timeline?.threads?.filter { !$0.seen }.count ?? 0)
    let color = tab == .home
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
    if mode == .search {
      PetSearch(groups: timeline?.groups ?? [], close: { panel = nil }) { c in
        if searchOrigin == nil { searchOrigin = SearchOrigin(tab: tab, mine: mine, id: current?.id) }
        reveal(c)
        panel = nil
      }
    } else { library }
  }
  private var library: some View {
    let pets = (timeline?.groups ?? []).filter { $0.petId == nil }.filter { c in
      libraryQuery.isEmpty
        || [c.displayName, c.species, c.title ?? ""].contains {
          $0.localizedCaseInsensitiveContains(libraryQuery)
        }
    }
    return NavigationStack {
      List {
        TextField("名称、物种或作品标题", text: $libraryQuery)
          .accessibilityIdentifier("pet.search.input").submitLabel(.search)
          .autocorrectionDisabled().textInputAutocapitalization(.never)
        if pets.isEmpty { Text("没有找到匹配的爱宠") }
        ForEach(pets) { c in
          HStack {
            Button {
              reveal(c)
              panel = nil
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                Text(c.displayName).bold()
                Text(c.species + " · " + (c.adoption ?? "暂不开放")).font(.caption).foregroundStyle(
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
        Text("@" + c.displayName).font(.system(size: 17, weight: .bold)).accessibilityLabel(
          c.displayName)
        Text("内测素材").font(.system(size: 10, weight: .medium)).foregroundStyle(.white.opacity(0.85))
        if c.format == "video" {
          FeedMediaStatus(playback: playback, channel: c, active: current?.id == c.id, online: online) { url in
            paused = false
            playback.retry(url, play: !sheet)
          }
        }
      }
      Text(c.title ?? c.species).lineLimit(expandedID == c.id ? nil : 1)
      HStack(alignment: .lastTextBaseline, spacing: 4) {
        Text(c.intro ?? c.species).lineLimit(expandedID == c.id ? nil : 1)
        Button(expandedID == c.id ? "收起" : "展开") { expandedID = expandedID == c.id ? nil : c.id }
          .fontWeight(.bold).fixedSize().accessibilityLabel(expandedID == c.id ? "收起文案" : "展开文案")
      }
      if expandedID == c.id { Text(c.species + " · " + (c.adoption ?? "暂不开放")).font(.caption) }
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
    return ZStack(alignment: .topLeading) {
      Button {
        if signedIn { adoptionPet = c } else { account() }
      } label: {
        ZStack(alignment: .top) {
          TrialPosterPhoto(shelf: posters, url: c.pages?.first?.url) {
            ZStack {
              Color(red: 0.21, green: 0.41, blue: 0.42)
              Image(systemName: c.species == "孔雀鱼" ? "fish.fill" : "tortoise.fill")
                .font(.system(size: 24))
            }
          }.frame(width: 46, height: 46).clipShape(Circle())
            .overlay(Circle().stroke(.white, lineWidth: 1.5))
          Text(c.adoption ?? "暂不开放").font(.system(size: 9, weight: .bold)).padding(.horizontal, 4)
            .padding(.vertical, 1).background(.black.opacity(0.76), in: Capsule()).offset(
              x: 0, y: -5)
        }.frame(width: 54, height: 50).contentShape(Rectangle())
      }.accessibilityLabel(c.adoption ?? "暂不开放").accessibilityIdentifier("pet.adoption." + c.id)
        .position(x: x, y: h * 0.425)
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
      .position(x: x, y: h * 0.425 + 23)
      Button {
        act(c.loved ? "unheart" : "heart", c)
      } label: {
        railLabel("heart.fill", String(hearts), color: loved ? PetPalette.sun : .white)
      }.accessibilityLabel(loved ? "已点赞" : "点赞").disabled(
        awaitingMark(c.loved ? "unheart" : "heart", c)
      )
      .position(x: x, y: h * 0.518)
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
        railLabel("ellipsis.bubble.fill", "沟通")
      }.accessibilityLabel("沟通")
        .position(x: x, y: h * 0.603)
      Button {
        act(c.saved == true ? "unsave" : "save", c)
      } label: {
        railLabel(
          "star.fill", saves.map(String.init) ?? (saved ? "已收藏" : "收藏"),
          color: saved ? .yellow : .white)
      }.accessibilityLabel(saved ? "已收藏" : "收藏").disabled(
        awaitingMark(c.saved == true ? "unsave" : "save", c)
      )
      .position(x: x, y: h * 0.687)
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
  private var secondary: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        Text(tab.rawValue).font(.largeTitle.bold())
        if signedIn && tab == .friends {
          HStack {
            Button("搜索爱宠") { showDirectory(.search) }
            Button("关注爱宠") { showDirectory(.library) }
          }.buttonStyle(.bordered)
        }
        if !signedIn {
          Text(
            tab == .friends
              ? "关注后，就能在这里再次遇见它。" : tab == .messages ? "登录后查看关注通知与演示回执。" : "登录后查看你的点赞与收藏。")
          Button("登录 / 注册") { account() }.buttonStyle(.bordered)
        } else if tab == .messages {
          let messages = timeline?.messages ?? []
          let threads = timeline?.threads ?? []
          if messages.isEmpty && threads.isEmpty { Text("还没有消息") }
          ForEach(threads) { t in
            Button {
              peer = t.person
            } label: {
              VStack(alignment: .leading) {
                Text(t.nickname).bold()
                Text(t.body).lineLimit(2)
                Text(t.seen ? "已读" : "未读私信").font(.caption)
              }.frame(maxWidth: .infinity, alignment: .leading).padding().background(
                PetPalette.surface, in: .rect(cornerRadius: 14))
            }.accessibilityIdentifier("dm.thread." + t.id)
          }
          ForEach(messages) { m in
            Button {
              Task { await read(m) }
            } label: {
              VStack(alignment: .leading, spacing: 6) {
                Text(m.body)
                Text(m.seen ? "已读" : "未读 · 点按标记").font(.caption).foregroundStyle(.secondary)
              }
              .frame(maxWidth: .infinity, alignment: .leading).padding().background(
                PetPalette.surface, in: .rect(cornerRadius: 14))
            }.disabled(busy)
          }
        } else {
          if tab == .profile {
            Text(timeline?.me?.nickname ?? "内测用户").font(.headline)
            if let me = timeline?.me {
              Text("公开 ID " + me.id).font(.caption).textSelection(.enabled)
            }
            PetAppearanceOptions(compact: false)
            Picker("我的内容", selection: $filter) {
              Text("收藏").tag("收藏")
              Text("点赞").tag("点赞")
            }.pickerStyle(.segmented)
          }
          let pets =
            tab == .friends
            ? (timeline?.favorites ?? []).filter { $0.petId == nil }
            : (timeline?.groups ?? []).filter { filter == "收藏" ? $0.saved == true : $0.loved }
          if pets.isEmpty {
            Text(tab == .friends ? "还没有关注的爱宠" : "暂无" + filter).foregroundStyle(.secondary)
          }
          ForEach(pets) { c in
            Button {
              mine = false
              selected = c.id
              tab = .home
            } label: {
              HStack {
                VStack(alignment: .leading) {
                  Text(c.displayName).font(.headline)
                  Text(c.title ?? c.species).font(.subheadline)
                }
                Spacer()
                Image(systemName: "chevron.right")
              }.padding().background(PetPalette.surface, in: .rect(cornerRadius: 14))
            }
          }
          if tab == .profile {
            Button(role: .destructive) { Task { await logout() } } label: {
              Text("退出登录").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
          }
        }
      }.padding(22).frame(maxWidth: .infinity, alignment: .leading)
    }.refreshable { await load() }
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
  private func apply(_ data: PetTimeline) {
    timeline = data
    if !data.signedIn { mine = false }
    if !channels.contains(where: { $0.id == selected }) { selected = channels.first?.id }
    updatePlayback()
  }
  private func load() async {
    guard !busy else { return }
    let requestedToken = token
    busy = true
    defer { if token == requestedToken { busy = false } }
    do {
      let data = try await api.timeline(token: requestedToken)
      guard token == requestedToken else { return }
      apply(data)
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
    if code == "SIGN_IN" {
      try? PetSession.save(nil)
      discardMemberState()
      sheet = true
    }
    errorText =
      [
        "INVALID": "账号或密码不正确", "INPUT": "请检查账号格式", "TAKEN": "该账号已被使用",
        "INVITE": "邀请码无效、已使用、已停用或已过期",
        "WEAK_PASSWORD": "请换一个更安全的字母数字组合", "SIGN_IN": "请重新登录", "DISABLED": "当前设备未启用此能力",
        "QUOTA": "今日演示次数已用完", "GROUP_CLOSED": "素材已下架，请刷新", "SLOW_DOWN": "尝试过于频繁，请稍后再试",
      ][code] ?? String(localized: "brand.connectionError")
  }
  private func login(_ register: Bool, _ name: String, _ password: String, _ invite: String) async {
    guard !busy else { return }
    busy = true
    let intent = pending
    do {
      let (key, data) = try await api.signIn(
        register: register, username: name, password: password, invite: invite)
      try PetSession.save(key)
      token = key
      apply(data)
      errorText = nil
      sheet = false
      busy = false
      if let intent, let c = data.groups.first(where: { $0.id == intent.1 }) { act(intent.0, c) }
    } catch {
      busy = false
      handle(error)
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
    token = nil
    timeline = nil
    peer = nil
    adoptionPet = nil
    live = nil
    panel = nil
    searchOrigin = nil
    searchAfterLogin = false
    sheet = false
    mine = false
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
      if timeline?.groups.contains(where: { $0.id == next.group }) == true {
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
        apply(data)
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
  let groups: [PetChannel]
  let close: () -> Void
  let open: (PetChannel) -> Void
  @State private var query = ""
  @FocusState private var focused: Bool

  var body: some View {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let pets = groups.filter { $0.petId == nil && matches([$0.displayName, $0.species], term) }
    let works = term.isEmpty ? [] : groups.filter {
      matches([$0.title, $0.intro, $0.displayName, $0.species], term)
    }
    NavigationStack {
      VStack(spacing: 0) {
        HStack {
          Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
          TextField("爱宠名称、物种或作品", text: $query)
            .accessibilityIdentifier("pet.search.input").focused($focused).submitLabel(.search)
            .onSubmit { focused = false }.autocorrectionDisabled().textInputAutocapitalization(.never)
          if !query.isEmpty {
            Button { query = ""; focused = true } label: {
              Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
            }.accessibilityLabel("清除搜索")
          }
        }.padding(.horizontal, 12).frame(minHeight: 46)
          .background(PetPalette.surface, in: .rect(cornerRadius: 14)).padding(.horizontal)
        if pets.isEmpty && works.isEmpty {
          ContentUnavailableView(term.isEmpty ? "暂无已发布的爱宠" : "没有找到相关结果",
            systemImage: "magnifyingglass")
        } else {
          List {
            if !pets.isEmpty {
              Section("爱宠") { ForEach(pets) { c in
                row(c, title: c.displayName, subtitle: c.species, kind: "pet")
              } }
            }
            if !works.isEmpty {
              Section("作品") { ForEach(works) { c in
                let format = c.format == "live" ? "直播间" : c.format == "album" ? "图文" : "短视频"
                row(c, title: c.title ?? c.displayName, subtitle: c.displayName + " · " + format, kind: "work")
              } }
            }
          }.listStyle(.plain).scrollContentBackground(.hidden).scrollDismissesKeyboard(.interactively)
        }
      }.background(PetPalette.canvas).navigationTitle("搜索").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("关闭", action: close) } }
        .onAppear { focused = true }
    }
  }
  private func matches(_ fields: [String?], _ term: String) -> Bool {
    term.isEmpty || fields.contains { $0?.localizedCaseInsensitiveContains(term) == true }
  }
  private func row(_ c: PetChannel, title: String, subtitle: String, kind: String) -> some View {
    Button { open(c) } label: {
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.headline)
        Text(subtitle).font(.caption).foregroundStyle(.secondary)
      }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
    }.buttonStyle(.plain).listRowBackground(PetPalette.canvas).accessibilityIdentifier("search." + kind + "." + c.id)
  }
}

private struct TrialAlbum: View {
  let channel: PetChannel
  @State private var index = 0
  var body: some View {
    GeometryReader { geo in
      let pages = channel.pages ?? []
      TabView(selection: $index) {
        ForEach(Array(pages.enumerated()), id: \.offset) { i, p in
          ZStack {
            PetPalette.mediaBackdrop
            Image(p.image == "dusk" ? "BloomDusk.jpg" : "BloomPoster.jpg").resizable()
              .scaledToFill().frame(width: geo.size.width, height: geo.size.height).clipped()
            if let url = p.url {
              AsyncImage(url: url) { image in
                image.resizable().scaledToFill()
              } placeholder: {
                Color.clear
              }.frame(width: geo.size.width, height: geo.size.height).clipped()
            }
            VStack {
              Text("\(i+1) / \(pages.count) · 图文").font(.caption.bold())
              Text(p.text).font(.title3.bold())
            }.shadow(radius: 4)
          }.tag(i)
        }
      }.tabViewStyle(.page(indexDisplayMode: .never))
    }
  }
}

private struct FeedMediaStatus: View {
  @ObservedObject var playback: TrialPlayback
  let channel: PetChannel
  let active, online: Bool
  let retry: (URL) -> Void

  var body: some View {
    Group {
      Text(channel.movie == nil ? "原创动态插画" : "爱宠影像").font(.system(size: 10))
        .foregroundStyle(.white.opacity(0.8)).accessibilityIdentifier("media.status." + channel.id)
        .accessibilityValue(mediaStatus(channel, active: active))
      if active, let url = channel.movie, !url.isFileURL {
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
  private func mediaStatus(_ channel: PetChannel, active: Bool) -> String {
    guard active, playback.ready, playback.source == (channel.movie ?? TrialPlayback.bloom) else { return "等待画面" }
    #if DEBUG
      if PetPlaybackProbe.inspectItem { return playback.itemStamp }
    #endif
    return "画面就绪"
  }
}
