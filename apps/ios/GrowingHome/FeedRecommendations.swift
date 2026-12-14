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
    let index = PetFeedCards(source)
    var used = Set<String>()
    var result = keeping.compactMap { id in used.insert(id).inserted ? index.exactCard(id) : nil }
    var affinity = interest
    for card in source where card.loved || card.saved == true {
      let points = (card.loved ? 2 : 0) + (card.saved == true ? 3 : 0)
      for key in [card.petIdentity, card.format ?? "video"] {
        affinity[key] = min(10, affinity[key, default: 0] + points)
      }
    }
    let remaining = source.filter { used.insert($0.id).inserted }
    if seen.isEmpty && affinity.isEmpty && !remaining.contains(where: { $0.following || $0.isAdopted(by: member) }) {
      return result + remaining
    }
    func score(_ card: PetChannel) -> Int {
      let format = card.format ?? "video"
      let relationship = card.isAdopted(by: member) ? 8 : card.following ? 4 : 0
      return relationship + affinity[card.petIdentity, default: 0] + affinity[format, default: 0]
        - (seen.contains(card.id) || card.loved || card.saved == true ? 6 : 0)
    }
    // A bounded look-ahead mixes formats and other units without quadratic scans of a big catalogue.
    var candidates = remaining.sorted { score($0) > score($1) }
    for i in candidates.indices {
      if let last = result.last {
        let mixUnit = result.count >= 2 && result[result.count - 2].petIdentity == last.petIdentity
        let mixFormat = result.count >= 2 && result[result.count - 2].format == last.format
        if mixUnit || mixFormat {
          let window = candidates[i...].prefix(12)
          let alternate = window.firstIndex { mixUnit && $0.petIdentity != last.petIdentity }
            ?? window.firstIndex { mixFormat && $0.format != last.format }
          if let alternate { candidates.swapAt(i, alternate) }
        }
      }
      result.append(candidates[i])
    }
    return result
  }

  /// An inner feed begins on the tapped work and prioritizes that unit, then related formats.
  static func related(to entry: PetChannel, in source: [PetChannel], keeping: [String] = []) -> PetFeedCards {
    let index = PetFeedCards(source)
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
