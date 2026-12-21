import SwiftUI

/// The live room stack has its own cursor. Closing it leaves the mixed feed and its album page intact.
struct LiveRoomFeed: View {
  let entry: PetChannel
  let rooms: [FeedLiveRoom]
  let catalogue: PetFeedCards
  let token: String
  let stream: LivePlayback
  let close: () -> Void
  let action: (String, PetChannel) -> Void
  let busy: Bool
  let feedback: String?
  let followChanged: (String, Bool) -> Void
  let refresh: () async -> Bool
  let watched: (String) -> Void
  @State private var selected: String?
  @State private var plaza = false
  @State private var offset: CGFloat = 0
  @State private var settling = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    // Keep the entry's place in the directory, including when a sibling is its cover.
    let cards = roomCards
    let ids = cards.map(\.petIdentity)
    let current = selected.flatMap { ids.contains($0) ? $0 : nil } ?? entry.petIdentity
    let index = ids.firstIndex(of: current) ?? 0
    let card = cards[index]
    GeometryReader { safe in
      GeometryReader { screen in
        let height = screen.size.height
        ZStack {
          UnitLivePlayer(stream: stream, pet: current, token: token, note: card.liveNote,
                         title: title(card), insets: safe.safeAreaInsets, close: close,
                         demo: card.capability.map { kind in
                           .init(kind: kind, busy: busy, feedback: feedback) { action(kind, card) }
                         }, portrait: card.portrait ?? PetPortrait.page(card, primary: catalogue.exactCard(current))?.image,
                         followChanged: followChanged, showPlaza: { plaza = true }, watched: watched,
                         dragRoom: { dy, ended in
                           drag(dy, ended: ended, ids: ids, index: index, height: height)
                         })
            .id(current)
          // The neighboring page is a cover. It never joins a room or creates a player.
          if index > 0 { cover(cards[index - 1]).offset(y: -height) }
          if index + 1 < cards.count { cover(cards[index + 1]).offset(y: height) }
        }
        .offset(y: offset)
        .allowsHitTesting(!settling)
      }
      .clipped()
      .ignoresSafeArea()
      .statusBarHidden()
      .persistentSystemOverlays(.hidden)
    }
    .ignoresSafeArea(.keyboard)
    .environment(\.memberAvatarToken, token)
    .foregroundStyle(.white)
    .preferredColorScheme(.dark)
    .background(Color.black)
    .sheet(isPresented: $plaza) {
      LivePlaza(rooms: rooms, current: current, catalogue: catalogue, refresh: refresh) { room in
        if !room.contains(current) {
          selected = room.contains(entry.petIdentity) ? entry.petIdentity : room.pets.first?.id
        }
        plaza = false
      }
      .environment(\.memberAvatarToken, token)
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
      .presentationBackground(.ultraThinMaterial)
      .preferredColorScheme(.dark)
    }
    .onChange(of: ids) {
      if let selected, !ids.contains(selected) { self.selected = nil }
    }
  }

  private func title(_ card: PetChannel) -> String {
    rooms.first { $0.contains(card.petIdentity) }?.displayName ?? card.displayName
  }

  private func cover(_ card: PetChannel) -> some View {
    VStack(spacing: 16) {
      PetPortrait(card: card, primary: catalogue.exactCard(card.petIdentity))
        .frame(width: 96, height: 96).clipShape(Circle())
      Text(title(card)).font(.title3.bold())
      Label("直播中", systemImage: "waveform").font(.subheadline).foregroundStyle(PetPalette.sun)
    }.frame(maxWidth: .infinity, maxHeight: .infinity).background(.black)
      .allowsHitTesting(false).accessibilityHidden(true)
  }

  private func drag(_ dy: CGFloat, ended: Bool, ids: [String], index: Int, height: CGFloat) {
    guard !settling else { return }
    let next = index + (dy < 0 ? 1 : -1)
    let hasRoom = ids.indices.contains(next)
    if !ended {
      offset = hasRoom ? min(height, max(-height, dy)) : dy * 0.18
      return
    }
    guard dy != 0 && hasRoom else {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { offset = 0 }
      if dy > 0 { close() }
      if dy < 0 { plaza = true }
      return
    }
    // Keep the current visit until the cover has reached the center.
    settling = true
    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
      offset = dy < 0 ? -height : height
    } completion: {
      selected = ids[next]
      offset = 0
      settling = false
    }
  }

  private var roomCards: [PetChannel] {
    var cards = rooms.compactMap { room -> PetChannel? in
      if room.contains(entry.petIdentity) { return entry }
      return room.pets.first.map { room.card(for: $0) }
    }
    if !cards.contains(where: { $0.petIdentity == entry.petIdentity }) { cards.insert(entry, at: 0) }
    return cards
  }
}

/// Only published covers and public audience information are needed to browse.
/// Opening this sheet never creates an HLS session or a second presence.
struct LivePlaza: View {
  let rooms: [FeedLiveRoom]
  let current: String
  let catalogue: PetFeedCards
  let refresh: () async -> Bool
  let enter: (FeedLiveRoom) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scene
  @State private var followingOnly = false
  @State private var stale = false

  var body: some View {
    let visible = rooms.filter { !$0.pets.isEmpty && (!followingOnly || $0.followed) }
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text("直播广场").font(.title3.bold())
        Text("\(rooms.count) 场直播").font(.footnote).foregroundStyle(.secondary)
        Spacer()
        Button { dismiss() } label: {
          Image(systemName: "xmark").frame(width: 40, height: 40).background(.white.opacity(0.12), in: Circle())
        }.accessibilityLabel("关闭直播广场").accessibilityIdentifier("live.plaza.close")
      }
      HStack(spacing: 8) {
        filter("全部", followed: false)
        filter("已关注", followed: true)
        Spacer()
        if stale { Text("正在重新连接…").font(.caption).foregroundStyle(.secondary) }
      }
      ScrollView {
        LazyVStack(spacing: 12) {
          ForEach(visible, id: \.identity) { room in
            if let pet = room.pets.first { row(room, pet: pet) }
          }
          if visible.isEmpty {
            ContentUnavailableView(followingOnly ? "关注的饲养单元暂未开播" : "暂时没有直播",
                                   systemImage: "video.slash", description: Text("下拉刷新直播列表"))
          }
        }.padding(.bottom, 20)
      }.scrollIndicators(.hidden).refreshable { await reload() }
    }.padding(.top, 22).padding(.horizontal, 16)
      .foregroundStyle(.white).buttonStyle(.plain)
      .task(id: scene) {
        guard scene == .active else { return }
        while !Task.isCancelled {
          await reload()
          do { try await Task.sleep(for: .seconds(5)) } catch { return }
        }
      }
  }

  private func reload() async {
    let success = await refresh()
    if !Task.isCancelled { stale = !success }
  }

  private func filter(_ title: String, followed: Bool) -> some View {
    let active = followingOnly == followed
    return Button { followingOnly = followed } label: {
      Text(title).font(.subheadline.bold()).padding(.horizontal, 16).frame(height: 36)
        .foregroundStyle(active ? PetPalette.mediaShade : Color.white)
        .background(active ? PetPalette.sun : Color.white.opacity(0.12), in: Capsule())
    }.accessibilityAddTraits(active ? .isSelected : [])
      .accessibilityIdentifier(followed ? "live.plaza.followed" : "live.plaza.all")
  }

  private func row(_ room: FeedLiveRoom, pet: FeedLiveRoom.Pet) -> some View {
    let watching = room.contains(current)
    let label = room.displayName
    return Button { enter(room) } label: {
      HStack(spacing: 12) {
        PetPortrait(card: room.card(for: pet), primary: catalogue.exactCard(pet.id))
          .frame(width: 82, height: 92).clipShape(.rect(cornerRadius: 14))
          .overlay(alignment: .bottomLeading) {
            Label(watching ? "观看中" : "直播中", systemImage: "waveform")
              .font(.caption2.bold()).padding(.horizontal, 6).frame(height: 22)
              .background(Color(red: 0.89, green: 0.14, blue: 0.32), in: Capsule()).padding(6)
          }
        VStack(alignment: .leading, spacing: 8) {
          Text(label).font(.headline).lineLimit(2).multilineTextAlignment(.leading)
          HStack(spacing: 6) {
            if let audience = room.audience, !audience.isEmpty {
              HStack(spacing: -6) {
                ForEach(audience.prefix(3)) { LiveAvatar(guest: $0, size: 20) }
              }
            }
            if let count = room.viewers { Text("\(count) 人在线") }
          }.font(.footnote).foregroundStyle(.white.opacity(0.88))
          HStack(spacing: 8) {
            if let count = room.hearts { Label(count.formatted(), systemImage: "heart.fill") }
            if room.followed { Text("已关注").foregroundStyle(PetPalette.sun) }
          }.font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.74))
        }
        Spacer(minLength: 0)
        Image(systemName: watching ? "checkmark" : "chevron.right")
          .font(.subheadline.bold()).foregroundStyle(watching ? PetPalette.sun : .white.opacity(0.65))
      }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.09), in: .rect(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(watching ? PetPalette.sun.opacity(0.7) : .clear))
    }.accessibilityIdentifier("live.plaza.room." + pet.id)
  }
}
