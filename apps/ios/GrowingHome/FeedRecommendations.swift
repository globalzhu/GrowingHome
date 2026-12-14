import Foundation

/// Session-only signals. No watch history or identifiers are written to disk or sent to a server.
struct FeedRecommendations {
  private var interest: [String: Int] = [:]
  private var seen = Set<String>()

  mutating func visit(_ card: PetChannel, seconds: TimeInterval, opened: Bool = false) {
    guard card.format != "live" else { return }
    seen.insert(card.id)
    let change = opened ? 3 : seconds >= 6 ? 2 : seconds < 1.5 ? -2 : 0
    for key in [card.petIdentity, card.format ?? "video"] {
      interest[key] = min(8, max(-8, interest[key, default: 0] + change))
    }
  }

  // Preserve every visible position while a mark, live directory or next catalogue page arrives.
  // A deliberate refresh starts a new ranked list, with stable editorial order for cold starts.
  func ordered(_ source: [PetChannel], member: TrialPerson?, keeping: [String] = []) -> [PetChannel] {
    ordered(PetFeedCards(source), member: member, keeping: keeping)
  }

  func ordered(_ index: PetFeedCards, member: TrialPerson?, keeping: [String]) -> [PetChannel] {
    let source = index.channels
    var used = Set<String>(minimumCapacity: source.count)
    var result = [PetChannel]()
    result.reserveCapacity(source.count)
    for id in keeping {
      if let card = index.exactCard(id), used.insert(id).inserted { result.append(card) }
    }
    // A like or save usually updates existing cards without adding any candidates.
    if result.count == source.count { return result }
    var affinity = interest
    for card in source where card.loved || card.saved == true {
      let points = (card.loved ? 2 : 0) + (card.saved == true ? 3 : 0)
      for key in [card.petIdentity, card.format ?? "video"] {
        affinity[key] = min(10, affinity[key, default: 0] + points)
      }
    }
    let remaining = source.indices.filter { used.insert(source[$0].id).inserted }
    if seen.isEmpty && affinity.isEmpty && !remaining.contains(where: { source[$0].following || source[$0].isAdopted(by: member) }) {
      for i in remaining { result.append(source[i]) }
      return result
    }
    func score(_ card: PetChannel) -> Int {
      let format = card.format ?? "video"
      let relationship = card.isAdopted(by: member) ? 8 : card.following ? 4 : 0
      return relationship + affinity[card.petIdentity, default: 0] + affinity[format, default: 0]
        - (seen.contains(card.id) || card.loved || card.saved == true ? 6 : 0)
    }
    // A bounded look-ahead mixes formats and other units without quadratic scans of a big catalogue.
    // Compute each score once and sort small offsets, not full cards and their metadata.
    var candidates = remaining.map { (index: $0, score: score(source[$0])) }
    candidates.sort { $0.score > $1.score }
    for i in candidates.indices {
      if let last = result.last {
        let mixUnit = result.count >= 2 && result[result.count - 2].petIdentity == last.petIdentity
        let mixFormat = result.count >= 2 && result[result.count - 2].format == last.format
        if mixUnit || mixFormat {
          let window = i..<min(i + 12, candidates.count)
          let alternate = window.firstIndex { mixUnit && source[candidates[$0].index].petIdentity != last.petIdentity }
            ?? window.firstIndex { mixFormat && source[candidates[$0].index].format != last.format }
          if let alternate { candidates.swapAt(i, alternate) }
        }
      }
      result.append(source[candidates[i].index])
    }
    return result
  }

  /// An inner feed begins on the tapped work and prioritizes that unit, then related formats.
  static func related(to entry: PetChannel, in source: [PetChannel], keeping: [String] = []) -> PetFeedCards {
    related(to: entry, in: PetFeedCards(source), keeping: keeping)
  }

  static func related(to entry: PetChannel, in index: PetFeedCards, keeping: [String] = []) -> PetFeedCards {
    let source = index.channels
    var used: Set<String> = [entry.id]
    let pinned = keeping.compactMap { id in used.insert(id).inserted ? index.exactCard(id) : nil }
    var sameUnit = [PetChannel](), similar = [PetChannel](), other = [PetChannel]()
    for card in source where card.format != "live" && used.insert(card.id).inserted {
      if card.petIdentity == entry.petIdentity { sameUnit.append(card) }
      else if card.format == entry.format { similar.append(card) }
      else { other.append(card) }
    }
    return PetFeedCards([entry] + pinned + sameUnit + similar + other)
  }
}

// Build one consistent snapshot away from the UI executor. Selection and room
// changes are reconciled on the main actor only after the snapshot is complete.
struct FeedCatalogue {
  let data: PetTimeline
  let all: PetFeedCards
  let members: MemberPetFeeds
  let discover: PetFeedCards
  let rooms: [FeedLiveRoom]
  let related: PetFeedCards?

  init(_ data: PetTimeline, recommendations: FeedRecommendations, keeping: [String], rooms: [FeedLiveRoom],
       relatedTo: String? = nil, relatedOrder: [String] = []) {
    self.data = data
    all = PetFeedCards(data.groups)
    members = MemberPetFeeds(data)
    self.rooms = rooms
    let ranked = recommendations.ordered(all, member: data.me, keeping: keeping)
    discover = Self.mixed(ranked, rooms: rooms)
    if let entry = all.exactCard(relatedTo) {
      related = FeedRecommendations.related(to: entry, in: discover, keeping: relatedOrder)
    } else { related = nil }
  }

  static func prepare(_ response: PetTimeline, merging current: PetTimeline? = nil,
                      recommendations: FeedRecommendations, keeping: [String], rooms: [FeedLiveRoom],
                      relatedTo: String? = nil, relatedOrder: [String] = []) async -> FeedCatalogue {
    let data = current?.applying(response) ?? response
    return FeedCatalogue(data, recommendations: recommendations, keeping: keeping, rooms: rooms,
                         relatedTo: relatedTo, relatedOrder: relatedOrder)
  }

  static func appending(_ page: PetTimeline, after cursor: String, to current: PetTimeline,
                        recommendations: FeedRecommendations, keeping: [String], rooms: [FeedLiveRoom],
                        relatedTo: String? = nil, relatedOrder: [String] = []) async -> FeedCatalogue {
    var data = current
    data.appendPage(page, after: cursor)
    return FeedCatalogue(data, recommendations: recommendations, keeping: keeping, rooms: rooms,
                         relatedTo: relatedTo, relatedOrder: relatedOrder)
  }

  static func mixed(_ works: [PetChannel], rooms: [FeedLiveRoom]) -> PetFeedCards {
    guard !rooms.isEmpty else { return PetFeedCards(works) }
    var result = [PetChannel]()
    result.reserveCapacity(works.count + rooms.count)
    var start = 0
    for room in rooms {
      guard let pet = room.pets.first else { continue }
      let end = min(works.count, start + (result.isEmpty ? 1 : 4))
      result.append(contentsOf: works[start..<end])
      result.append(room.card(for: pet))
      start = end
    }
    result.append(contentsOf: works[start...])
    return PetFeedCards(result)
  }
}
