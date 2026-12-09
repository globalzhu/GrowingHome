import SwiftUI

struct PetFeed: View {
  private enum Tab: String, CaseIterable {
    case home = "首页"
    case friends = "朋友"
    case messages = "消息"
    case profile = "我"
    var icon: String {
      switch self {
      case .home: "house"
      case .friends: "person.2"
      case .messages: "bubble.left"
      case .profile: "person.crop.circle"
      }
    }
  }
  @Environment(\.scenePhase) private var scene
  @StateObject private var playback = TrialPlayback()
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
  @State private var limited = true
  @State private var online = true
  @State private var pressured = false
  @State private var pending: (String, String)?
  @State private var returnTab: Tab?
  @State private var requestIDs: [String: String] = [:]
  private let api = PetService.shared
  private var signedIn: Bool { timeline?.signedIn == true }
  private var channels: [PetChannel] { mine ? timeline?.favorites ?? [] : timeline?.groups ?? [] }
  private var current: PetChannel? { channels.first { $0.id == selected } ?? channels.first }
  private var video: URL? {
    guard tab == .home, scene == .active, live == nil, adoptionPet == nil else { return nil }
    if timeline == nil { return TrialPlayback.bloom }
    guard let c = current, (c.format ?? "video") == "video" else { return nil }
    return (online ? c.movie : nil) ?? TrialPlayback.bloom
  }

  var body: some View {
    VStack(spacing: 0) {
      if tab == .home {
        ZStack(alignment: .top) {
          pager
          HStack(spacing: 18) {
            if returnTab != nil {
              Button {
                if let back = returnTab { tab = back }
                returnTab = nil
              } label: {
                Image(systemName: "chevron.left")
              }.accessibilityLabel("返回")
            }
            ForEach([false, true], id: \.self) { value in
              Button {
                if value && !signedIn {
                  account()
                  return
                }
                if mine == value { Task { await load() } }
                mine = value
                selected = channels.first?.id
              } label: {
                VStack(spacing: 4) {
                  Text(value ? "我的爱宠" : "遇见").font(.headline)
                  Capsule().frame(width: 20, height: 3).opacity(value == mine ? 1 : 0)
                }
              }
              .accessibilityLabel(value ? "我的爱宠" : "遇见")
            }
            Spacer()
            Button(signedIn ? "我的主页" : "登录 / 注册") {
              if signedIn { tab = .profile } else { account() }
            }
            .font(.subheadline.bold()).padding(8).background(.black.opacity(0.28), in: Capsule())
          }.shadow(radius: 3).padding(.horizontal, 16).padding(.top, 8)
        }
      } else {
        secondary
      }
      if let feedback = errorText ?? notice, !sheet {
        HStack {
          Text(feedback).font(.footnote)
          Spacer()
          if errorText != nil { Button("重试") { Task { await load() } } }
          Button {
            errorText = nil
            notice = nil
          } label: {
            Image(systemName: "xmark")
          }.accessibilityLabel("收起提示")
        }.padding(10).background(.white.opacity(0.1))
      }
      HStack(spacing: 0) {
        ForEach(Tab.allCases, id: \.self) { item in
          Button {
            if item != .home && !signedIn {
              account()
              return
            }
            tab = item
            if item != .home { Task { await load() } }
            returnTab = nil
            notice = nil
          } label: {
            VStack(spacing: 3) {
              Image(systemName: item.icon + (tab == item ? ".fill" : ""))
              Text(item.rawValue).font(.caption.bold())
            }
            .frame(maxWidth: .infinity).padding(.vertical, 7)
          }.accessibilityLabel(item.rawValue).accessibilityIdentifier(
            "nav." + String(describing: item)
          )
          .foregroundStyle(tab == item ? .white : Color(white: 0.7))
        }
      }.background(Color(white: 0.065))
    }.ignoresSafeArea(.keyboard, edges: .bottom).background(Color(white: 0.065).ignoresSafeArea())
      .foregroundStyle(.white).tint(.white)
      .sheet(
        isPresented: $sheet,
        onDismiss: {
          pending = nil
          if let returnPet, channels.contains(where: { $0.id == returnPet }) {
            selected = returnPet
            restoreScroll += 1
          }
          returnPet = nil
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
          PetAdoption(pet: c, timeline: timeline, token: token).foregroundStyle(.primary).tint(
            .accentColor)
        }
      }
      .sheet(item: $peer, onDismiss: { Task { await load() } }) { person in
        if let token {
          NavigationStack {
            PetConversation(person: person, token: token).toolbar {
              ToolbarItem(placement: .topBarTrailing) { Button("关闭") { peer = nil } }
            }
          }.tint(.accentColor)
        }
      }
      .sheet(item: $live) { c in
        VStack(spacing: 22) {
          Image(systemName: "video.slash").font(.largeTitle)
          Text(c.displayName + "的直播间").font(.title.bold())
          Text("尚未开播")
          Text(c.liveNote ?? "时间待公布")
          Button("现场设备 · 未开播") {}.disabled(true)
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
        }.padding()
      }
      .task(id: scene) {
        if scene == .active {
          if !restored {
            PetSession.removeOldCookie()
            token = PetSession.load()
            restored = true
          }
          updatePlayback()
          await load()
        } else {
          playback.release()
          playback.clearPreload()
        }
      }
      .task {
        for await path in Connectivity.updates() {
          online = path.online
          limited = path.expensive
          updatePlayback()
        }
      }
      .onChange(of: video) { updatePlayback() }
      .onChange(of: selected) {
        paused = false
        updatePlayback()
      }
      .onChange(of: sheet) { updatePlayback() }
      .onChange(of: paused) { updatePlayback() }
      .onChange(of: busy) { if !busy { sendNextMark() } }
      .onReceive(
        NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)
      ) { _ in
        pressured = true
        playback.clearPreload()
      }
      .onDisappear {
        playback.release()
        playback.clearPreload()
      }
  }
  private func updatePlayback() {
    playback.display(video, play: !paused && !sheet)
    guard tab == .home, scene == .active, !sheet, !pressured, !limited, online,
      !ProcessInfo.processInfo.isLowPowerModeEnabled,
      let i = channels.firstIndex(where: { $0.id == current?.id }), i + 1 < channels.count,
      channels[i + 1].format == "video"
    else {
      playback.clearPreload()
      return
    }
    playback.warm(channels[i + 1].movie ?? TrialPlayback.bloom)
  }
  private var pager: some View {
    GeometryReader { geo in
      ScrollViewReader { proxy in
        ScrollView(.vertical) {
          LazyVStack(spacing: 0) {
            if channels.isEmpty {
              ZStack {
                art("dawn", geo.size)
                if timeline == nil {
                  PetMovie(playback: playback).opacity(playback.ready ? 1 : 0).allowsHitTesting(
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
              }.frame(width: geo.size.width, height: geo.size.height)
            }
            ForEach(channels) { c in
              ZStack(alignment: .bottomLeading) {
                if c.format == "album" {
                  TrialAlbum(channel: c)
                } else {
                  art("dawn", geo.size)
                  if current?.id == c.id, video != nil {
                    PetMovie(playback: playback).allowsHitTesting(false).opacity(
                      playback.ready ? 1 : 0)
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
                  colors: [.black.opacity(0.25), .clear, .clear, .black.opacity(0.77)],
                  startPoint: .top, endPoint: .bottom
                ).allowsHitTesting(false)
                HStack(alignment: .bottom, spacing: 12) {
                  VStack(alignment: .leading, spacing: 7) {
                    Text("内测素材 · " + c.species).font(.caption.bold())
                    Text(c.displayName).font(.largeTitle.bold())
                    Text(c.title ?? c.species).font(.headline)
                    if let intro = c.intro { Text(intro).font(.subheadline).lineLimit(3) }
                    Button(c.format == "live" ? "进入直播间 · 未开播" : "直播间") { openLive(c) }.buttonStyle(
                      .bordered)
                    if c.format == "video" {
                      Label(
                        c.movie == nil || playback.fallback ? "原创动态插画" : "爱宠影像", systemImage: "film"
                      ).font(.caption)
                        .accessibilityIdentifier("media.status." + c.id)
                        .accessibilityValue(
                          current?.id == c.id && playback.ready
                            ? (playback.fallback ? "已切换原创插画" : "画面就绪") : "等待画面")
                    }
                  }.shadow(radius: 4)
                  Spacer()
                  Color.clear.frame(width: 52, height: 1).allowsHitTesting(false)
                }.padding(16)
              }.frame(width: geo.size.width, height: geo.size.height).clipped().id(c.id)
            }
          }.scrollTargetLayout()
        }.scrollPosition(id: $selected, anchor: .top).scrollTargetBehavior(.paging)
          .scrollIndicators(.hidden)
          .refreshable { await load() }
          .onChange(of: restoreScroll) {
            if let selected { proxy.scrollTo(selected, anchor: .top) }
          }
          .overlay(alignment: .bottomTrailing) { if let current { controls(current).padding(16) } }
      }
    }
  }
  private func controls(_ c: PetChannel) -> some View {
    VStack(spacing: 14) {
      Button {
        guard signedIn else {
          account()
          return
        }
        adoptionPet = c
      } label: {
        VStack(spacing: -5) {
          Image("WelcomeMark").resizable().frame(width: 43, height: 43).clipShape(
            Circle()
          ).overlay(Circle().stroke(.white, lineWidth: 1))
          Text(c.adoption ?? "暂不开放").font(.caption2.bold()).padding(.horizontal, 6)
            .padding(.vertical, 2).background(.black.opacity(0.8), in: Capsule())
        }
      }.buttonStyle(.plain).contentShape(Rectangle()).accessibilityLabel(c.adoption ?? "暂不开放")
        .accessibilityIdentifier(
          "pet.adoption." + c.id)
      action(
        c.following
          ? "person.crop.circle.badge.checkmark" : "person.crop.circle.badge.plus",
        c.following ? "已关注" : "关注", c.following
      ) { act(c.following ? "unfollow" : "follow", c) }
      .disabled(awaitingMark(c.following ? "unfollow" : "follow", c))
      action(c.loved ? "heart.fill" : "heart", c.loved ? "已点赞" : "点赞", c.loved) {
        act(c.loved ? "unheart" : "heart", c)
      }.disabled(awaitingMark(c.loved ? "unheart" : "heart", c))
      action(
        c.saved == true ? "bookmark.fill" : "bookmark", c.saved == true ? "已收藏" : "收藏",
        c.saved == true
      ) { act(c.saved == true ? "unsave" : "save", c) }
      .disabled(awaitingMark(c.saved == true ? "unsave" : "save", c))
    }
  }
  private func art(_ image: String, _ size: CGSize) -> some View {
    Image(image == "dusk" ? "BloomDusk.jpg" : "BloomPoster.jpg").resizable().scaledToFill().frame(
      width: size.width, height: size.height
    ).clipped().accessibilityHidden(true)
  }
  private func action(
    _ symbol: String, _ label: String, _ selected: Bool, _ perform: @escaping () -> Void
  ) -> some View {
    Button(action: perform) {
      VStack(spacing: 3) {
        Image(systemName: symbol).font(.title2.bold())
        Text(label).font(.caption2.bold())
      }.frame(minWidth: 48, minHeight: 48)
    }
    .foregroundStyle(selected ? Color(red: 1, green: 0.63, blue: 0.56) : .white).shadow(radius: 3)
    .accessibilityLabel(label)
  }
  private var secondary: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        Text(tab.rawValue).font(.largeTitle.bold())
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
                .white.opacity(0.1), in: .rect(cornerRadius: 14))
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
                .white.opacity(0.1), in: .rect(cornerRadius: 14))
            }.disabled(busy)
          }
        } else {
          if tab == .profile {
            Text(timeline?.me?.nickname ?? "内测用户").font(.headline)
            if let me = timeline?.me {
              Text("公开 ID " + me.id).font(.caption).textSelection(.enabled)
            }
            Picker("我的内容", selection: $filter) {
              Text("收藏").tag("收藏")
              Text("点赞").tag("点赞")
            }.pickerStyle(.segmented)
          }
          let pets =
            tab == .friends
            ? timeline?.favorites ?? []
            : (timeline?.groups ?? []).filter { filter == "收藏" ? $0.saved == true : $0.loved }
          if pets.isEmpty {
            Text(tab == .friends ? "还没有关注的爱宠" : "暂无" + filter).foregroundStyle(.secondary)
          }
          ForEach(pets) { c in
            Button {
              returnTab = tab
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
              }.padding().background(.white.opacity(0.1), in: .rect(cornerRadius: 14))
            }
          }
          if tab == .profile {
            Button("退出登录", role: .destructive) { Task { await logout() } }.disabled(busy)
          }
        }
      }.padding(22).frame(maxWidth: .infinity, alignment: .leading)
    }.refreshable { await load() }.environment(\.colorScheme, .dark)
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
    busy = true
    defer { busy = false }
    do {
      apply(try await api.timeline(token: token))
      errorText = nil
    } catch { handle(error) }
  }
  private func handle(_ error: Error) {
    if Task.isCancelled { return }
    guard case PetService.Issue.api(let code) = error else {
      errorText = "连接中断，请检查网络后重试"
      return
    }
    if code == "SIGN_IN" {
      try? PetSession.save(nil)
      token = nil
      timeline = nil
      marks = []
      mine = false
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
    guard let token, !busy else { return }
    busy = true
    do {
      try await api.logout(token: token)
      try PetSession.save(nil)
      self.token = nil
      peer = nil
      adoptionPet = nil
      live = nil
      timeline = nil
      marks = []
      mine = false
      returnTab = nil
      tab = .home
      requestIDs = [:]
      notice = nil
      busy = false
      await load()
    } catch {
      busy = false
      handle(error)
    }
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
        activeMark = nil
        busy = false
        sendNextMark()
      }
      do {
        apply(try await api.interact(kind, group: group, token: token, request: requestIDs[key]))
        requestIDs[key] = nil
        errorText = nil
        if demo { notice = "演示回执已送达消息页" }
      } catch { handle(error) }
    }
  }
  private func read(_ message: TrialMessage) async {
    guard let token, !busy, !message.seen else { return }
    busy = true
    defer { busy = false }
    do {
      apply(try await api.read(message.id, token: token))
      errorText = nil
    } catch { handle(error) }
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
