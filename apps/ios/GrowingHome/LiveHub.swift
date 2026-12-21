import SwiftUI

/// Browsing a preview does not join chat, send presence or add a history entry.
struct LiveHub: View {
  let rooms: [FeedLiveRoom]
  let catalogue: PetFeedCards
  let recent: [String]
  let token: String
  let stream: LivePlayback
  let playing: Bool
  @Binding var focus: String?
  @Binding var directory: Bool
  @Binding var fill: Bool
  let refresh: () async -> Bool
  let open: (PetChannel) -> Void
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false
  @State private var filter: Filter?
  @AppStorage(LiveFraming.key) private var preferred: LiveFraming = .balanced
  @AppStorage(PetPreference.rank) private var showRank = true
  @AppStorage(PetPreference.history) private var rememberHistory = true
  @Environment(\.scenePhase) private var scene

  private struct Preview: Equatable {
    let pet, token: String
  }

  static var background: some View {
    ZStack(alignment: .topLeading) {
      Color(white: 0.071)
      RadialGradient(colors: [Color(red: 0.36, green: 0.19, blue: 0.18),
                              Color(red: 0.16, green: 0.115, blue: 0.18), .clear],
                     center: .topLeading, startRadius: 0, endRadius: 245)
    }
  }

  private enum Filter: Hashable {
    case followed, popular, species(String), recent

    var title: String {
      switch self {
      case .followed: "关注"
      case .popular: "人气"
      case .recent: "观看记录"
      case .species(let name): name
      }
    }
    var key: String {
      switch self {
      case .followed: "followed"
      case .popular: "popular"
      case .recent: "recent"
      case .species(let name): "species." + name
      }
    }
  }

  private struct Entry: Identifiable {
    let room: FeedLiveRoom
    let pet: FeedLiveRoom.Pet
    var id: String { room.identity }
  }

  private var entries: [Entry] {
    rooms.compactMap { room in room.pets.first.map { Entry(room: room, pet: $0) } }
  }

  private func visible(_ all: [Entry]) -> [Entry] {
    switch filter {
    case nil: all
    case .followed: all.filter { $0.room.followed }
    case .popular: all.sorted {
      ($0.room.viewers ?? 0, $0.room.hearts ?? 0) > ($1.room.viewers ?? 0, $1.room.hearts ?? 0)
    }
    case .species(let name): all.filter { $0.pet.species == name }
    case .recent: recent.compactMap { id in all.first { $0.id == id } }
    }
  }

  var body: some View {
    let all = entries
    let list = visible(all)
    let selected = list.first { $0.id == focus } ?? list.first
    let active = playing && scene == .active ? selected.map { Preview(pet: $0.pet.id, token: token) } : nil
    let species = Set(all.compactMap(\.pet.species).filter { !$0.isEmpty }).sorted()
    let filters: [Filter] = [.followed, .popular] + species.map(Filter.species)
    GeometryReader { box in
      let compact = box.size.height < 400
      VStack(spacing: compact ? 4 : 12) {
        if !compact { portraits(all, selected: selected?.id) }
        categories(compact && rememberHistory ? filters + [.recent] : filters)
        if let selected {
          // A full-screen room is presented in a separate hosting controller.
          // Retire the entire preview, including its controls, for that visit.
          if playing { preview(selected, list: list) }
          else { Color.black }
        } else {
          empty
        }
      }.padding(.top, compact ? 0 : 8)
    }
    .foregroundStyle(.white).buttonStyle(.plain)
    // Own the connection on the tab, not on the surface that SwiftUI replaces
    // when the old pager disappears or the color scheme changes.
    .task(id: active) {
      guard let active else { return }
      do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
      while !Task.isCancelled {
        await stream.watch(pet: active.pet, token: active.token, muted: muted)
        // A disappearing page may have acquired and then released the shared
        // player in the same transition. Only the still-visible tab may retry.
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
      }
    }
    // Lock the preview once selected, even as popularity rankings change.
    .onChange(of: selected?.id, initial: true) {
      if let selected { focus = selected.id }
    }
    .onChange(of: filters) {
      if let current = filter, current != .recent && !filters.contains(current) { filter = nil }
    }
    .sheet(isPresented: $directory) {
      LivePlaza(rooms: rooms, current: "", catalogue: catalogue, refresh: refresh) { room in
        filter = nil
        focus = room.identity
        directory = false
      }
      .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
      .presentationBackground(.ultraThinMaterial).preferredColorScheme(.dark)
    }
  }

  private func portraits(_ all: [Entry], selected: String?) -> some View {
    ScrollViewReader { proxy in
      ScrollView(.horizontal) {
        LazyHStack(spacing: 10) {
          ForEach(all) { entry in
            let pet = entry.pet
            let primary = catalogue.exactCard(pet.id)
            let image = pet.portrait ?? primary?.portrait ?? primary?.pages?.first?.image
            let active = selected == entry.id
            Button {
              if !visible(all).contains(where: { $0.id == entry.id }) { filter = nil }
              focus = entry.id
            } label: {
              VStack(spacing: 6) {
                ProfilePhoto(page: image.map { TrialPage(image: $0, text: "") }, species: pet.species ?? "")
                  .frame(width: 54, height: 54).clipShape(Circle())
                  .padding(3).overlay(Circle().strokeBorder(.pink, lineWidth: 2))
                  .padding(4).overlay(Circle().strokeBorder(.pink.opacity(active ? 0.66 : 0.18), lineWidth: 2))
                  .overlay(alignment: .bottom) {
                    Text("直播中").font(.system(size: 10, weight: .semibold))
                      .padding(.horizontal, 5).frame(height: 16)
                      .background(.pink, in: .rect(cornerRadius: 4))
                  }
                Text(entry.room.displayName).foregroundStyle(.white.opacity(active ? 1 : 0.8))
              }.font(.caption.weight(.medium)).lineLimit(1).frame(width: 72)
            }.id(entry.id).accessibilityLabel(entry.room.displayName + "直播预览")
              .accessibilityAddTraits(active ? .isSelected : [])
              .accessibilityIdentifier("live.hub.pet." + pet.id)
          }
          if rememberHistory {
            Button {
              filter = filter == .recent ? nil : .recent
              focus = visible(all).first?.id
            } label: {
              VStack(spacing: 6) {
                Image(systemName: "ellipsis").font(.title2.weight(.semibold))
                  .frame(width: 60, height: 60).background(.white.opacity(0.10), in: Circle())
                  .overlay(Circle().strokeBorder(filter == .recent ? .pink : .white.opacity(0.13)))
                  .padding(4)
                Text("观看记录").font(.caption.weight(.medium))
              }.frame(width: 72)
            }.accessibilityIdentifier("live.hub.recent")
              .accessibilityAddTraits(filter == .recent ? .isSelected : [])
          }
        }.padding(.horizontal, 8)
      }.frame(height: 96).scrollIndicators(.hidden)
        .onChange(of: selected, initial: true) {
          if let selected, filter != .recent { proxy.scrollTo(selected) }
        }
    }
  }

  private func categories(_ filters: [Filter]) -> some View {
    ScrollView(.horizontal) {
      HStack(spacing: 9) {
        ForEach(filters, id: \.self) { item in
          let selected = filter == item
          Button {
            filter = selected ? nil : item
            focus = visible(entries).first?.id
          } label: {
            Text(item.title).font(.subheadline.weight(.semibold)).lineLimit(1)
              .frame(minWidth: 38).padding(.horizontal, 14).frame(height: 31)
              .foregroundStyle(selected ? Color(white: 0.09) : .white.opacity(0.78))
              .background(.white.opacity(selected ? 0.77 : 0.045), in: Capsule())
              .frame(height: 38).contentShape(Rectangle())
          }.accessibilityIdentifier("live.hub." + item.key)
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }.padding(.horizontal, 13)
    }.scrollIndicators(.hidden).fixedSize(horizontal: false, vertical: true)
  }

  private var empty: some View {
    let title = switch filter {
    case .followed: "关注的饲养单元暂未开播"
    case .recent: "暂无仍在直播的观看记录"
    default: "暂时没有直播"
    }
    return VStack(spacing: 14) {
      Image(systemName: filter == .recent ? "clock" : "video.slash").font(.title)
      Text(title).font(.headline)
      if filter == .recent {
        Text("仅显示本次登录后看过的在播饲养单元").font(.footnote).foregroundStyle(.secondary)
      }
      Button(filter == nil ? "刷新直播" : "取消筛选") {
        if filter == nil { Task { _ = await refresh() } }
        else { filter = nil }
      }.foregroundStyle(PetPalette.sun).frame(height: 44)
    }.frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func preview(_ entry: Entry, list: [Entry]) -> some View {
    let room = entry.room
    let pet = entry.pet
    let card = room.card(for: pet)
    return ZStack {
      Color.black
      UnitLivePlayer(stream: stream, pet: pet.id, token: token, note: nil, title: room.displayName,
                     enterRoom: { open(card) }, hubSwipe: { direction in
                       switch direction {
                       case .left: directory = true
                       case .right: open(card)
                       case .up, .down:
                         guard let i = list.firstIndex(where: { $0.id == entry.id }) else { return }
                         let next = i + (direction == .up ? 1 : -1)
                         if list.indices.contains(next) { focus = list[next].id }
                         else if direction == .up { open(card) }
                         else { directory = true }
                       }
                     }, hubFill: fill)
        .id(pet.id)
      VStack(alignment: .leading) {
        if showRank {
          LiveContributionCard(leaders: room.leaders ?? [], gifts: room.gifts ?? 0, hearts: room.hearts ?? 0)
            .id(pet.id).padding([.top, .leading], 12)
        }
        Spacer(minLength: 0)
        HStack(spacing: 8) {
          Button { open(card) } label: {
            HStack(spacing: 6) {
              Image(systemName: "waveform").foregroundStyle(.pink)
              Text(room.displayName).font(.subheadline.bold()).lineLimit(1)
              if let count = room.viewers { Text("\(count) 人在线").font(.caption) }
              Image(systemName: "chevron.right").font(.caption.bold())
            }.padding(.horizontal, 12).frame(height: 35).background(.black.opacity(0.37), in: Capsule())
          }
          Spacer(minLength: 0)
          Button {
            fill.toggle()
            preferred = fill ? .fill : .fit
          } label: {
            Text(fill ? "看全缸" : "铺满").font(.caption.bold())
              .padding(.horizontal, 12).frame(height: 35).background(.black.opacity(0.37), in: Capsule())
          }.accessibilityIdentifier("live.hub.fill")
          Button { muted.toggle() } label: {
            Image(systemName: muted ? "speaker.slash.fill" : "speaker.wave.2.fill").font(.subheadline)
              .frame(width: 36, height: 36).background(.black.opacity(0.37), in: Circle())
          }.accessibilityLabel(muted ? "打开声音" : "静音").accessibilityIdentifier("live.hub.mute")
        }.padding(12)
      }
    }.clipShape(UnevenRoundedRectangle(topLeadingRadius: 16, topTrailingRadius: 16))
  }
}
