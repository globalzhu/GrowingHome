import SwiftUI

// Build collections only while a member page is visible and only when the catalogue changes.
private struct MemberCollections {
  var suggestions: [PetChannel] = []
  var following: [PetChannel] = []
  var owned: [PetChannel] = []
  var adopted: [PetChannel] = []
  var available: [PetChannel] = []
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
    adopted = primaries.filter { $0.isAdopted(by: timeline.me) }
    available = primaries.filter { $0.adoptable == true && !$0.isAdopted(by: timeline.me) }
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

// SwiftUI may evaluate a tab body several times in the first display transaction.
@MainActor private final class MemberCollectionCache {
  private var revision: Int?
  private var value = MemberCollections()

  func collections(_ timeline: PetTimeline, revision: Int) -> MemberCollections {
    if self.revision != revision {
      #if DEBUG
      FriendsSwitchProbe.shared.mark("indexStart")
      #endif
      value = MemberCollections(timeline)
      #if DEBUG
      FriendsSwitchProbe.shared.mark("indexEnd")
      #endif
      self.revision = revision
    }
    return value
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
  let updateAccount: (PetAccountChange) async throws -> Void
  @Binding var recentUnits: [String]
  let clearMedia: () -> Void
  let logout: () -> Void
  let refresh: () async -> Void
  let retry: () -> Void
  let failed: Bool
  @State private var collectionCache = MemberCollectionCache()
  private var library: MemberCollections { collectionCache.collections(timeline, revision: revision) }
  @State private var friendsSection = "动态"
  @State private var inbox = "全部"
  private let friendTabs = [("动态", "关注动态"), ("认养人", "认养人")]
  private let inboxTabs = ["全部", "私信", "通知", "未读"]
  private let profileTabs = [("收藏", "收藏"), ("点赞", "喜欢"), ("认养", "认养")]
  @State private var query = ""
  @State private var settings = false
  @State private var editingAvatar = false
  @AppStorage(PetPreference.messagePreview) private var messagePreview = true
  @AppStorage(PetPreference.showID) private var showID = true
  @State private var searching = false
  @FocusState private var typing: Bool
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    #if DEBUG
    let _ = FriendsSwitchProbe.shared.mark("socialBody")
    #endif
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
      }.padding(.horizontal, 20).padding(.top, 6).padding(.bottom, 14)
      ScrollView {
        Group {
          if tab == .friends {
            // The header and followed-pet card have bounded size. Measure them once
            // in the scroll view; the unbounded collections keep their own lazy layout.
            VStack(alignment: .leading, spacing: 16) {
              friends
              catalogueProgress
            }
          } else {
            LazyVStack(alignment: .leading, spacing: 16) {
              if tab == .messages { messages }
              else if tab == .profile { profile }
              catalogueProgress
            }
          }
        }.padding(.horizontal, 16).padding(.bottom, 18)
      }.id(tab).scrollDismissesKeyboard(.interactively).refreshable { await refresh() }
        .gesture(HorizontalSwipe(action: changeSection))
    }.background(PetPalette.socialPaper.ignoresSafeArea()).foregroundStyle(PetPalette.text)
      .sheet(isPresented: $composing, onDismiss: { Task { await refresh() } }) {
        PetContactPicker(owners: library.contacts, recent: timeline.threads ?? [], token: token,
                         loading: timeline.nextCursor != nil, failed: failed, retry: retry)
      }
      .sheet(isPresented: $editingAvatar) {
        if let me = timeline.me {
          NavigationStack {
            MemberAvatarEditor(person: me, update: updateAccount)
          }.tint(PetPalette.accent)
        }
      }
      .sheet(isPresented: $settings) {
        PetAccountSettings(username: timeline.username, person: timeline.me,
                           update: updateAccount, recentUnits: $recentUnits, clearMedia: clearMedia) {
          settings = false
          logout()
        }
      }
  }

  private func changeSection(right: Bool) {
    func move(_ choices: [String], _ selection: Binding<String>) {
      guard let index = choices.firstIndex(of: selection.wrappedValue) else { return }
      let next = index + (right ? -1 : 1)
      if choices.indices.contains(next) { selection.wrappedValue = choices[next] }
    }
    switch tab {
    case .friends where !library.following.isEmpty: move(friendTabs.map(\.0), $friendsSection)
    case .messages: move(inboxTabs, $inbox)
    case .profile: move(profileTabs.map(\.0), $filter)
    default: break
    }
  }

  @ViewBuilder private var catalogueProgress: some View {
    if timeline.nextCursor != nil && tab != .messages {
      if failed { Button("重试加载目录", action: retry) }
      else { ProgressView("正在加载完整目录") }
    }
  }

  @ViewBuilder private var friends: some View {
    HStack {
      Text("关注的爱宠").font(.title3.bold())
      Spacer()
      Button(action: discover) {
        HStack(spacing: 4) { Text("发现爱宠"); Image(systemName: "arrow.up.right") }
          .font(.subheadline.weight(.semibold)).foregroundStyle(PetPalette.leafInk)
          .padding(.horizontal, 12).padding(.vertical, 6).background(PetPalette.leafWash, in: Capsule())
          .frame(minHeight: 44)
      }.buttonStyle(.plain)
    }
    if !library.following.isEmpty {
      if library.following.count == 1, let pet = library.following.first {
        Button { open(pet, library.updates) } label: {
          HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 7) {
              Text(pet.displayName).font(.title.bold())
              Text(pet.directorySummary).font(.subheadline.weight(.medium)).foregroundStyle(PetPalette.leafInk)
            }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
            if !typeSize.isAccessibilitySize {
              Color.clear.frame(maxWidth: .infinity).overlay {
                ProfilePhoto(page: PetPortrait.page(pet, primary: pet) ?? pet.pages?.first, species: pet.species)
              }.accessibilityHidden(true)
            }
          }.frame(minHeight: 112)
            .background(PetPalette.leafWash)
            .clipShape(.rect(cornerRadius: 18))
        }.buttonStyle(.plain)
      } else {
        ScrollView(.horizontal) {
          LazyHStack(alignment: .top, spacing: 14) {
            ForEach(library.following) { pet in
              Button { open(pet, library.updates) } label: {
                VStack(spacing: 6) {
                  portrait(pet, size: 60).padding(3)
                    .overlay { Circle().strokeBorder(PetPalette.leafInk.opacity(0.58), lineWidth: 1.5) }
                  Text(pet.displayName).font(.subheadline.bold()).lineLimit(1)
                }.frame(width: 76)
              }.buttonStyle(.plain).accessibilityLabel(pet.displayName)
            }
          }
        }.scrollIndicators(.hidden)
      }
      sections(friendTabs, selected: $friendsSection)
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
                  Text(pet.directorySummary).font(.subheadline).foregroundStyle(PetPalette.secondary)
                }
                Spacer()
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Button { follow(pet) } label: { Label("关注", systemImage: "plus").font(.subheadline.bold()) }
              .buttonStyle(.bordered).buttonBorderShape(.capsule).tint(PetPalette.leafInk).disabled(busy).accessibilityLabel("关注" + pet.displayName)
              .accessibilityIdentifier("friend.follow." + pet.id)
          }.padding(.horizontal, 14).padding(.vertical, 10)
            .background(PetPalette.surface, in: .rect(cornerRadius: 18))
        }
      }
    }
    if friendsSection == "认养人" && !library.following.isEmpty {
      let withOwner = library.following.filter { $0.owner != nil }
      if withOwner.isEmpty {
        empty("关注的爱宠暂无公开认养人", "person.circle")
      } else {
        LazyVStack(alignment: .leading, spacing: 16) {
          ForEach(withOwner) { pet in
            Button { adoption(pet) } label: {
              row(symbol: nil, title: pet.owner?.nickname ?? "", detail: pet.displayName + "的认养人", member: pet.owner)
            }.buttonStyle(.plain)
          }
        }
      }
    }
  }

  @ViewBuilder private var messages: some View {
    if searching {
      TextField(messagePreview ? "搜索昵称或消息内容" : "搜索昵称或通知", text: $query).focused($typing)
        .textFieldStyle(.roundedBorder).submitLabel(.search)
        .accessibilityIdentifier("inbox.query")
    }
    let columns = typeSize.isAccessibilitySize ? 2 : 4
    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 6) {
      ForEach(inboxTabs, id: \.self) { category in
        let active = inbox == category
        Button { inbox = category } label: {
          Text(category).font(.subheadline.weight(active ? .bold : .medium))
            .foregroundStyle(active ? PetPalette.surface : PetPalette.secondary)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(active ? PetPalette.leafInk : Color.clear, in: .rect(cornerRadius: 12))
        }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
          .accessibilityIdentifier("inbox.filter." + category)
      }
    }.padding(4).background(PetPalette.inboxRail, in: .rect(cornerRadius: 16))
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let threads = (timeline.threads ?? []).filter {
      inbox != "通知" && (inbox != "未读" || !$0.seen) &&
      (term.isEmpty || $0.nickname.localizedCaseInsensitiveContains(term) || (messagePreview && $0.body.localizedCaseInsensitiveContains(term)))
    }
    let notices = (timeline.messages ?? []).filter {
      inbox != "私信" && (inbox != "未读" || !$0.seen) && (term.isEmpty || $0.body.localizedCaseInsensitiveContains(term))
    }
    if inbox == "全部" && term.isEmpty {
      ForEach(library.owned) { pet in
        Button { keeper(pet) } label: {
          row(symbol: "sun.max.fill", title: pet.displayName + "的小比兜", detail: "爱宠档案、关爱计划与对话")
        }.buttonStyle(.plain)
      }
    }
    if !threads.isEmpty {
      Text("最近私信").font(.title3.bold())
      ForEach(threads) { thread in
        Button { chat(thread.person) } label: {
          row(symbol: nil, title: thread.nickname, detail: messagePreview ? thread.body : "私信内容已隐藏",
              unread: !thread.seen, member: thread.person)
        }.buttonStyle(.plain).accessibilityIdentifier("dm.thread." + thread.id)
      }
    }
    if !notices.isEmpty {
      Text("互动通知").font(.title3.bold())
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(notices) { note in
          if note.id != notices.first?.id {
            Divider().padding(.leading, 58).accessibilityHidden(true)
          }
          if note.seen {
            notification(note)
          } else {
            Button { read(note) } label: { notification(note) }
              .buttonStyle(.plain).disabled(busy)
              .accessibilityIdentifier("notice.unread." + note.id)
          }
        }
      }.background(PetPalette.surface, in: .rect(cornerRadius: 18))
    }
    if threads.isEmpty && notices.isEmpty {
      empty(term.isEmpty ? (inbox == "全部" ? "还没有消息" : "暂无" + inbox + "消息") : "没有匹配的消息", "bubble.left.and.bubble.right")
    }
  }

  private func notification(_ note: TrialMessage) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Image(systemName: note.seen ? "bell" : "bell.badge.fill")
        .font(.callout.weight(.medium)).foregroundStyle(note.seen ? PetPalette.secondary : PetPalette.accent)
        .frame(width: 32, height: 32)
        .background(note.seen ? PetPalette.socialPaper : PetPalette.parchment, in: Circle())
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 6) {
        Text(note.body).font(.body.weight(note.seen ? .regular : .semibold))
          .foregroundStyle(PetPalette.text).fixedSize(horizontal: false, vertical: true)
        Text(Date(timeIntervalSince1970: note.time / 1000).formatted(date: .abbreviated, time: .shortened))
          .font(.footnote).foregroundStyle(PetPalette.secondary)
          .accessibilityIdentifier("notice.time." + note.id)
      }
      Spacer(minLength: 0)
      if !note.seen {
        Circle().fill(PetPalette.accent).frame(width: 7, height: 7).padding(.top, 8)
          .accessibilityLabel("未读")
      }
    }.padding(.horizontal, 14).padding(.vertical, 14).frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
  }

  @ViewBuilder private var profile: some View {
    VStack(spacing: 0) {
      HStack(spacing: 16) {
        Button { editingAvatar = true } label: {
          MemberAvatar(avatar: timeline.me?.avatar, size: 80)
            .padding(3).background(PetPalette.surface, in: Circle())
            .overlay(alignment: .bottomTrailing) {
              Image(systemName: "camera.fill").font(.system(size: 13, weight: .medium))
                .foregroundStyle(PetPalette.surface).frame(width: 27, height: 27)
                .background(PetPalette.accent, in: Circle())
                .overlay(Circle().strokeBorder(PetPalette.surface, lineWidth: 2))
            }
        }.buttonStyle(.plain).disabled(timeline.me == nil)
          .accessibilityLabel("修改头像").accessibilityValue(MemberAvatar.label(timeline.me?.avatar))
          .accessibilityIdentifier("profile.avatar")
        VStack(alignment: .leading, spacing: 6) {
          Text(timeline.me?.nickname ?? "陪伴者").font(.title2.bold())
            .fixedSize(horizontal: false, vertical: true)
          if showID, let id = timeline.me?.id {
            Text("公开 ID " + id).font(.caption).lineLimit(1).truncationMode(.middle)
              .foregroundStyle(PetPalette.secondary).textSelection(.enabled)
          }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .background(LinearGradient(colors: [PetPalette.parchment, PetPalette.profileGlow],
                                   startPoint: .topLeading, endPoint: .bottomTrailing))
      HStack {
        metric(library.adopted.count, "认养", filter: "认养")
        Divider().frame(height: 22)
        metric(library.saved.count, "收藏", filter: "收藏")
        Divider().frame(height: 22)
        metric(library.liked.count, "喜欢", filter: "点赞")
      }.padding(.vertical, 10)
    }.background(PetPalette.surface).clipShape(.rect(cornerRadius: 22))
    sections(profileTabs, selected: $filter)
    if filter == "认养" {
      ForEach(library.adopted) { pet in
        VStack(alignment: .leading, spacing: 10) {
          Button { adoption(pet) } label: {
            HStack { portrait(pet, size: 48); row(symbol: nil, title: pet.displayName, detail: pet.memberNames ?? "查看认养信息") }
          }.buttonStyle(.plain).accessibilityIdentifier("member.adopted." + pet.id)
          HStack(spacing: 8) {
            Button { keeper(pet) } label: {
              Label("小比兜 · 爱宠档案", systemImage: "sun.max.fill")
                .frame(maxWidth: .infinity, minHeight: 32)
            }.accessibilityIdentifier("member.keeper." + pet.id)
            Button { open(pet, timeline.groups.filter { $0.petIdentity == pet.id }) } label: {
              Text("看作品").frame(minHeight: 32)
            }
          }.font(.subheadline.weight(.medium)).buttonStyle(.bordered)
        }
      }
      if library.adopted.isEmpty && timeline.nextCursor == nil { empty("还没有认养的爱宠", "pawprint") }
      if !library.available.isEmpty {
        Text("可认养的爱宠").font(.headline)
        // A pet keeps its ID when it moves to the adopted list. Keep the two sets
        // of rows in separate lazy layouts so a move can't reuse the previous button.
        LazyVStack(alignment: .leading, spacing: 16) {
          ForEach(library.available) { pet in
            Button { adoption(pet) } label: {
              HStack {
                portrait(pet, size: 48)
                row(symbol: nil, title: pet.displayName, detail: pet.directorySummary)
                Text("免费认养").font(.subheadline.bold()).foregroundStyle(PetPalette.accent)
              }
            }.buttonStyle(.plain).accessibilityIdentifier("member.adopt." + pet.id)
          }
        }
      }
    } else {
      let items = filter == "收藏" ? library.saved : library.liked
      if items.isEmpty && timeline.nextCursor == nil { empty(filter == "收藏" ? "暂无收藏" : "还没有喜欢的作品", "heart") }
      else { works(items) }
    }
  }

  private func sections(_ options: [(String, String)], selected: Binding<String>) -> some View {
    HStack(spacing: 20) {
      ForEach(options, id: \.0) { key, title in
        let active = selected.wrappedValue == key
        Button { selected.wrappedValue = key } label: {
          Text(title).font(.headline.weight(active ? .bold : .regular))
            .foregroundStyle(active ? PetPalette.text : PetPalette.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .overlay(alignment: .bottom) {
              if active { Capsule().fill(PetPalette.accent).frame(width: 24, height: 3) }
            }
        }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
      }
      Spacer(minLength: 0)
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
    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: items.count == 1 || typeSize.isAccessibilitySize ? 1 : 2), spacing: 12) {
      ForEach(items) { card in
        Button { open(card, items) } label: {
          VStack(alignment: .leading, spacing: 8) {
            Rectangle().fill(PetPalette.leafWash)
              .aspectRatio(items.count == 1 ? 1.8 : 0.91, contentMode: .fit)
              .overlay { ProfilePhoto(page: card.pages?.first, species: card.species) }
              .clipShape(.rect(cornerRadius: 12))
            Text(card.title ?? card.displayName).font(.subheadline.weight(.semibold))
              .foregroundStyle(PetPalette.text).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            HStack(spacing: 5) {
              let album = card.format == "album", live = card.format == "live"
              Image(systemName: album ? "photo.on.rectangle" : live ? "dot.radiowaves.left.and.right" : "play.fill")
              Text(album ? "图文" : live ? "直播" : "短视频")
              if card.hearts > 0 {
                Spacer()
                Label(card.hearts.formatted(), systemImage: "heart")
              }
            }.font(.caption).foregroundStyle(PetPalette.secondary)
          }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }
          .buttonStyle(.plain).accessibilityLabel(card.displayName + "，" + (card.title ?? card.species))
          .accessibilityIdentifier("member.work." + card.id)
      }
    }
  }

  private func tool(_ name: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
    Button(action: action) { Image(systemName: symbol).font(.body.weight(.semibold))
        .foregroundStyle(PetPalette.text).frame(width: 38, height: 38)
        .background(PetPalette.surface, in: Circle())
        .overlay { Circle().strokeBorder(PetPalette.line.opacity(0.65), lineWidth: 0.75) }
        .frame(width: 44, height: 44) }.accessibilityLabel(name)
  }
  private func portrait(_ pet: PetChannel, size: CGFloat) -> some View {
    PetPortrait(card: pet, primary: pet).frame(width: size, height: size).clipShape(Circle())
  }
  private func row(symbol: String?, title: String, detail: String, unread: Bool = false, member: TrialPerson? = nil) -> some View {
    HStack(spacing: 12) {
      if let member {
        MemberAvatar(avatar: member.avatar, size: 42).accessibilityHidden(true)
      } else if let symbol {
        let warm = symbol == "sun.max.fill" || symbol == "bell.fill"
        Image(systemName: symbol).font(.body.weight(.semibold))
          .foregroundStyle(warm ? PetPalette.accent : PetPalette.leafInk)
          .frame(width: 42, height: 42)
          .background(warm ? PetPalette.parchment : PetPalette.leafWash, in: Circle())
          .accessibilityHidden(true)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(.body.weight(unread ? .bold : .medium)).lineLimit(typeSize.isAccessibilitySize ? nil : 3)
        Text(detail).font(.footnote).lineLimit(typeSize.isAccessibilitySize ? nil : 2).foregroundStyle(PetPalette.secondary)
      }
      Spacer()
      if unread { Circle().fill(PetPalette.accent).frame(width: 9, height: 9).accessibilityLabel("未读") }
    }.frame(minHeight: 52).contentShape(Rectangle())
      .padding(.vertical, 9).padding(.horizontal, 12)
      .background(PetPalette.surface, in: .rect(cornerRadius: 16))
  }
  private func empty(_ title: String, _ symbol: String) -> some View {
    VStack(spacing: 12) {
      Image(systemName: symbol).font(.title2.weight(.medium))
        .foregroundStyle(PetPalette.leafInk).frame(width: 54, height: 54)
        .background(PetPalette.leafWash, in: Circle()).accessibilityHidden(true)
      Text(title).font(.body.weight(.medium)).foregroundStyle(PetPalette.secondary)
    }.padding(.vertical, 30).frame(maxWidth: .infinity)
      .background(PetPalette.surface, in: .rect(cornerRadius: 20))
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
          NavigationLink(value: person) {
            HStack { MemberAvatar(avatar: person.avatar, size: 36).accessibilityHidden(true); Text(person.nickname) }
          }
            .accessibilityIdentifier("contact." + person.id)
        }
      }
    }
  }
}
