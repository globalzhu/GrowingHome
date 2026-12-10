import SwiftUI

// Build collections only while a member page is visible and only when the catalogue changes.
private struct MemberCollections {
  var suggestions: [PetChannel] = []
  var following: [PetChannel] = []
  var owned: [PetChannel] = []
  var contacts: [TrialPerson] = []
  var updates: [PetChannel] = []
  var saved: [PetChannel] = []
  var liked: [PetChannel] = []

  init(_ timeline: PetTimeline? = nil) {
    guard let timeline else { return }
    let primaries = timeline.groups.filter { $0.petId == nil }
    suggestions = Array(primaries.lazy.filter { !$0.following }.prefix(4))
    following = primaries.filter(\.following)
    owned = primaries.filter { $0.owner != nil && $0.owner?.id == timeline.me?.id }
    var known = Set<String>()
    contacts = primaries.compactMap(\.owner).filter {
      $0.id != timeline.me?.id && known.insert($0.id).inserted
    }.sorted { $0.nickname.localizedStandardCompare($1.nickname) == .orderedAscending }
    let followedIDs = Set(following.map(\.id))
    for card in timeline.groups {
      if followedIDs.contains(card.petIdentity) { updates.append(card) }
      if card.saved == true { saved.append(card) }
      if card.loved { liked.append(card) }
    }
  }
}

struct PetSocialPages: View {
  let tab: PetFeed.Tab
  let timeline: PetTimeline
  let revision: Int
  let busy: Bool
  let token: String
  @Binding var composing: Bool
  @Binding var filter: String
  let search, discover: () -> Void
  let open: (PetChannel, [PetChannel]) -> Void
  let follow: (PetChannel) -> Void
  let adoption, keeper: (PetChannel) -> Void
  let chat: (TrialPerson) -> Void
  let read: (TrialMessage) -> Void
  let logout: () -> Void
  let refresh: () async -> Void
  let retry: () -> Void
  let failed: Bool
  @State private var library = MemberCollections()
  @State private var friendsSection = "动态"
  @State private var inbox = "全部"
  @State private var query = ""
  @State private var settings = false
  @State private var searching = false
  @FocusState private var typing: Bool

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(tab.rawValue).font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
        Spacer()
        if tab == .profile {
          tool("设置", "gearshape") { settings = true }
        } else if tab == .friends {
          tool("搜索爱宠", "magnifyingglass", search)
        } else {
          tool("发私信", "square.and.pencil") { composing = true }
          tool("搜索消息", "magnifyingglass") {
            searching.toggle()
            query = ""
            typing = searching
          }
        }
      }.padding(.horizontal, 18).padding(.vertical, 6)
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 16) {
          switch tab {
          case .friends: friends
          case .messages: messages
          case .profile: profile
          case .home: EmptyView()
          }
          if timeline.nextCursor != nil && tab != .messages {
            if failed { Button("重试加载目录", action: retry) }
            else { ProgressView("正在加载完整目录") }
          }
        }.padding(.horizontal, 16).padding(.bottom, 18)
      }.id(tab).scrollDismissesKeyboard(.interactively).refreshable { await refresh() }
    }.foregroundStyle(PetPalette.text)
      .onChange(of: revision, initial: true) { library = MemberCollections(timeline) }
      .sheet(isPresented: $composing, onDismiss: { Task { await refresh() } }) {
        PetContactPicker(owners: library.contacts, recent: timeline.threads ?? [], token: token,
                         loading: timeline.nextCursor != nil, failed: failed, retry: retry)
      }
      .sheet(isPresented: $settings) {
        NavigationStack {
          VStack(alignment: .leading, spacing: 24) {
            PetAppearanceOptions(compact: false)
            Button(role: .destructive) { settings = false; logout() } label: {
              Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
                .frame(maxWidth: .infinity, minHeight: 48)
            }.background(PetPalette.surface, in: RoundedRectangle(cornerRadius: 14))
            Spacer()
          }.padding().background(PetPalette.canvas).navigationTitle("设置")
            .toolbar { Button("完成") { settings = false } }
        }.presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
      }
  }

  @ViewBuilder private var friends: some View {
    HStack {
      Text("关注的爱宠").font(.headline)
      Spacer()
      Button("发现爱宠", action: discover).font(.subheadline.bold()).frame(minHeight: 44)
    }
    if !library.following.isEmpty {
      ScrollView(.horizontal) {
        LazyHStack(alignment: .top, spacing: 14) {
          ForEach(library.following) { pet in
            Button { open(pet, library.updates) } label: {
              VStack(spacing: 6) {
                portrait(pet, size: 64)
                Text(pet.displayName).font(.subheadline.bold()).lineLimit(1)
              }.frame(width: 76)
            }.buttonStyle(.plain).accessibilityLabel(pet.displayName)
          }
        }
      }.scrollIndicators(.hidden)
      Picker("关注内容", selection: $friendsSection) {
        Text("关注动态").tag("动态")
        Text("认养人").tag("认养人")
      }.pickerStyle(.segmented)
      if friendsSection == "动态" { works(library.updates) }
    } else if timeline.nextCursor == nil {
      if library.suggestions.isEmpty { empty("还没有关注的爱宠", "heart") }
      else {
        Text("还没有关注的爱宠").font(.subheadline).foregroundStyle(PetPalette.secondary)
        Text("你可能喜欢").font(.headline)
        ForEach(library.suggestions) { pet in
          HStack(spacing: 12) {
            Button { open(pet, library.suggestions) } label: {
              HStack(spacing: 12) {
                portrait(pet, size: 48)
                VStack(alignment: .leading, spacing: 3) {
                  Text(pet.displayName).font(.headline)
                  Text(pet.species).font(.subheadline).foregroundStyle(PetPalette.secondary)
                }
                Spacer()
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Button { follow(pet) } label: { Label("关注", systemImage: "plus").font(.subheadline.bold()) }
              .buttonStyle(.bordered).disabled(busy).accessibilityLabel("关注" + pet.displayName)
              .accessibilityIdentifier("friend.follow." + pet.id)
          }
        }
      }
    }
    if friendsSection == "认养人" && !library.following.isEmpty {
      let withOwner = library.following.filter { $0.owner != nil }
      if withOwner.isEmpty {
        empty("关注的爱宠暂无公开认养人", "person.circle")
      } else {
        ForEach(withOwner) { pet in
          Button { adoption(pet) } label: {
            row(symbol: "person.circle", title: pet.owner?.nickname ?? "", detail: pet.displayName + "的认养人")
          }.buttonStyle(.plain)
        }
      }
    }
  }

  @ViewBuilder private var messages: some View {
    if searching {
      TextField("搜索昵称或消息内容", text: $query).focused($typing)
        .textFieldStyle(.roundedBorder).submitLabel(.search)
        .accessibilityIdentifier("inbox.query")
    }
    Picker("消息分类", selection: $inbox) {
      ForEach(["全部", "私信", "通知", "未读"], id: \.self) { Text($0) }
    }.pickerStyle(.segmented).accessibilityIdentifier("inbox.filters")
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let threads = (timeline.threads ?? []).filter {
      inbox != "通知" && (inbox != "未读" || !$0.seen) &&
      (term.isEmpty || $0.nickname.localizedCaseInsensitiveContains(term) || $0.body.localizedCaseInsensitiveContains(term))
    }
    let notices = (timeline.messages ?? []).filter {
      inbox != "私信" && (inbox != "未读" || !$0.seen) && (term.isEmpty || $0.body.localizedCaseInsensitiveContains(term))
    }
    if inbox == "全部" && term.isEmpty {
      ForEach(library.owned) { pet in
        Button { keeper(pet) } label: {
          row(symbol: "sun.max.fill", title: pet.displayName + "的小比兜", detail: "查看照看记录与对话")
        }.buttonStyle(.plain)
      }
    }
    if !threads.isEmpty {
      Text("最近私信").font(.headline)
      ForEach(threads) { thread in
        Button { chat(thread.person) } label: {
          row(symbol: "person.fill", title: thread.nickname, detail: thread.body, unread: !thread.seen)
        }.buttonStyle(.plain).accessibilityIdentifier("dm.thread." + thread.id)
      }
    }
    if !notices.isEmpty {
      Text("互动通知").font(.headline)
      ForEach(notices) { note in
        Button { if !note.seen { read(note) } } label: {
          row(symbol: "bell.fill", title: note.body,
              detail: Date(timeIntervalSince1970: note.time / 1000).formatted(date: .abbreviated, time: .shortened),
              unread: !note.seen)
        }.buttonStyle(.plain).disabled(busy || note.seen)
      }
    }
    if threads.isEmpty && notices.isEmpty {
      empty(term.isEmpty ? (inbox == "全部" ? "还没有消息" : "暂无" + inbox + "消息") : "没有匹配的消息", "bubble.left.and.bubble.right")
    }
  }

  @ViewBuilder private var profile: some View {
    VStack(spacing: 0) {
      HStack(spacing: 14) {
        Text(String(timeline.me?.nickname.prefix(1) ?? "我")).font(.title.bold())
          .frame(width: 64, height: 64).foregroundStyle(PetPalette.accent).background(PetPalette.surface, in: Circle())
        VStack(alignment: .leading, spacing: 4) {
          Text(timeline.me?.nickname ?? "陪伴者").font(.title2.bold())
          if let id = timeline.me?.id {
            Text("公开 ID " + id).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle)
              .foregroundStyle(.white).textSelection(.enabled)
          }
        }
        Spacer(minLength: 0)
      }.foregroundStyle(.white).padding(18).frame(maxWidth: .infinity, minHeight: 110, alignment: .leading)
        .background {
          LinearGradient(colors: [PetPalette.mediaBackdrop, PetPalette.ember], startPoint: .leading, endPoint: .trailing)
          if let pet = library.owned.first {
            PetPortrait(card: pet, primary: pet)
              .mask(LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing))
            Color.black.opacity(0.62)
          }
        }.clipped()
      HStack {
        metric(library.owned.count, "认养", filter: "认养")
        metric(library.saved.count, "收藏", filter: "收藏")
        metric(library.liked.count, "喜欢", filter: "点赞")
      }.padding(.vertical, 8)
    }.background(PetPalette.surface).clipShape(.rect(cornerRadius: 18))
    Picker("我的内容", selection: $filter) {
      Text("收藏").tag("收藏")
      Text("喜欢").tag("点赞")
      Text("认养").tag("认养")
    }.pickerStyle(.segmented)
    if filter == "认养" {
      ForEach(library.owned) { pet in
        Button { keeper(pet) } label: {
          HStack { portrait(pet, size: 48); row(symbol: nil, title: pet.displayName, detail: "查看小比兜照看记录") }
        }.buttonStyle(.plain)
      }
      if library.owned.isEmpty && timeline.nextCursor == nil { empty("还没有认养的爱宠", "pawprint") }
    } else {
      let items = filter == "收藏" ? library.saved : library.liked
      if items.isEmpty && timeline.nextCursor == nil { empty(filter == "收藏" ? "暂无收藏" : "还没有喜欢的作品", "heart") }
      else { works(items) }
    }
  }

  private func metric(_ count: Int, _ title: String, filter choice: String) -> some View {
    Button { filter = choice } label: {
      VStack(spacing: 2) {
        Text(timeline.nextCursor == nil ? count.formatted() : "…").font(.title3.bold()).monospacedDigit()
        Text(title).font(.caption).foregroundStyle(PetPalette.secondary)
      }.frame(maxWidth: .infinity, minHeight: 44)
    }.buttonStyle(.plain).accessibilityIdentifier("member.stat." + choice)
  }

  private func works(_ items: [PetChannel]) -> some View {
    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 3), count: 3), spacing: 3) {
      ForEach(items) { card in
        Button { open(card, items) } label: { PetWorkTile(work: card) }
          .buttonStyle(.plain).accessibilityLabel(card.displayName + "，" + (card.title ?? card.species))
          .accessibilityIdentifier("member.work." + card.id)
      }
    }
  }

  private func tool(_ name: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
    Button(action: action) { Image(systemName: symbol).font(.title3).frame(width: 44, height: 44)
        .background(PetPalette.surface, in: Circle()) }.accessibilityLabel(name)
  }
  private func portrait(_ pet: PetChannel, size: CGFloat) -> some View {
    PetPortrait(card: pet, primary: pet).frame(width: size, height: size).clipShape(Circle())
  }
  private func row(symbol: String?, title: String, detail: String, unread: Bool = false) -> some View {
    HStack(spacing: 12) {
      if let symbol { PetSymbol(name: symbol) }
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.headline).lineLimit(2)
        Text(detail).font(.subheadline).lineLimit(2).foregroundStyle(PetPalette.secondary)
      }
      Spacer()
      if unread { Circle().fill(PetPalette.accent).frame(width: 9, height: 9).accessibilityLabel("未读") }
    }.frame(minHeight: 52).contentShape(Rectangle())
      .padding(.vertical, 4).overlay(alignment: .bottom) { Divider() }
  }
  private func empty(_ title: String, _ symbol: String) -> some View {
    VStack(spacing: 12) {
      PetSymbol(name: symbol)
      Text(title).font(.headline)
    }.padding(.vertical, 28).frame(maxWidth: .infinity)
  }
}

private struct PetContactPicker: View {
  let owners: [TrialPerson]
  let recent: [TrialThread]
  let token: String
  let loading, failed: Bool
  let retry: () -> Void
  @State private var query = ""
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List {
        let people = recent.map(\.person)
        let existing = Set(people.map(\.id))
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = { (person: TrialPerson) in term.isEmpty || person.nickname.localizedCaseInsensitiveContains(term) }
        let chats = people.filter(matches)
        let available = owners.filter { !existing.contains($0.id) && matches($0) }
        contacts("最近联系", chats)
        contacts("公开认养人", available)
        if loading {
          if failed { Button("重试加载联系人", action: retry) } else { ProgressView("正在加载联系人") }
        } else if chats.isEmpty && available.isEmpty {
          Text(term.isEmpty ? "暂无可联系的认养人" : "没有找到联系人").foregroundStyle(PetPalette.secondary)
        }
      }.scrollContentBackground(.hidden).background(PetPalette.canvas)
        .searchable(text: $query, prompt: "搜索昵称")
        .navigationTitle("发私信")
        .navigationDestination(for: TrialPerson.self) { PetConversation(person: $0, token: token) }
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
    }.tint(PetPalette.accent)
  }

  @ViewBuilder private func contacts(_ title: String, _ people: [TrialPerson]) -> some View {
    if !people.isEmpty {
      Section(title) {
        ForEach(people) { person in
          NavigationLink(value: person) { Label(person.nickname, systemImage: "person.crop.circle") }
            .accessibilityIdentifier("contact." + person.id)
        }
      }
    }
  }
}
