import SwiftUI

/// The live room stack has its own cursor. Closing it leaves the mixed feed and its album page intact.
struct LiveRoomFeed: View {
  let entry: PetChannel
  let rooms: [FeedLiveRoom]
  let token: String
  let stream: LivePlayback
  let close: () -> Void
  let action: (String, PetChannel) -> Void
  let busy: Bool
  let feedback: String?
  @State private var selected: String?

  var body: some View {
    let cards = [entry] + rooms.compactMap { room -> PetChannel? in
      guard !room.pets.contains(where: { $0.id == entry.petIdentity }), let pet = room.pets.first else { return nil }
      return room.card(for: pet)
    }
    let ids = cards.map(\.petIdentity)
    let current = selected.flatMap { ids.contains($0) ? $0 : nil } ?? entry.petIdentity
    GeometryReader { safe in
      PetPager(ids: ids, selected: current, revision: 0, visible: true, refresh: {}, select: { selected = $0 }) { index in
        let card = cards[index]
        if card.petIdentity == current {
          UnitLivePlayer(stream: stream, pet: current, token: token, note: card.liveNote,
                         title: card.displayName, insets: safe.safeAreaInsets, close: close,
                         demo: card.capability.map { kind in
                           .init(kind: kind, busy: busy, feedback: feedback) { action(kind, card) }
                         })
        } else { Color.black }
      }
      .ignoresSafeArea()
      .statusBarHidden()
      .persistentSystemOverlays(.hidden)
    }.background(Color.black).onChange(of: ids) {
      if let selected, !ids.contains(selected) { self.selected = nil }
    }
  }
}
