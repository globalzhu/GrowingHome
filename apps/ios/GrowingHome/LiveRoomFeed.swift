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
  let hubFill: Bool?
  @State private var selected: String?
  @State private var plaza = false

  var body: some View {
    let cards = [entry] + rooms.compactMap { room -> PetChannel? in
      guard !room.contains(entry.petIdentity), let pet = room.pets.first else { return nil }
      return room.card(for: pet)
    }
    let ids = cards.map(\.petIdentity)
    let current = selected.flatMap { ids.contains($0) ? $0 : nil } ?? entry.petIdentity
    GeometryReader { safe in
      PetPager(ids: ids, selected: current, revision: 0, visible: true, refresh: {}, select: { selected = $0 }) { index in
        let card = cards[index]
        if card.petIdentity == current {
          UnitLivePlayer(stream: stream, pet: current, token: token, note: card.liveNote,
                         title: rooms.first { $0.contains(current) }?.displayName ?? card.displayName, insets: safe.safeAreaInsets, close: close,
                         demo: card.capability.map { kind in
                           .init(kind: kind, busy: busy, feedback: feedback) { action(kind, card) }
                         }, portrait: card.portrait ?? PetPortrait.page(card, primary: catalogue.exactCard(current))?.image,
                         followChanged: followChanged, showPlaza: { plaza = true }, watched: watched, hubFill: hubFill)
            .environment(\.memberAvatarToken, token)
        } else { Color.black }
      }
      .ignoresSafeArea()
      .statusBarHidden()
      .persistentSystemOverlays(.hidden)
    }.background(Color.black)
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
