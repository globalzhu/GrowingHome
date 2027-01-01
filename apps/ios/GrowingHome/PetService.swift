import Foundation
import Security

/// Coalesces catalogue reads when connectivity returns during an account or feed request.
struct PetFeedRefresh {
  private(set) var online = true
  private(set) var pending = false

  mutating func network(_ available: Bool) -> Bool {
    let reconnected = available && !online
    online = available
    if reconnected { pending = true }
    return reconnected
  }
  mutating func request() { pending = true }
  mutating func begin(queuedOnly: Bool, ready: Bool) -> Bool {
    guard ready else {
      if !queuedOnly { pending = true }
      return false
    }
    guard !queuedOnly || pending else { return false }
    pending = false
    return true
  }
}

// A page can request the same asset for display, preload, playback and status
// several times in a single transaction. Cache only validated immutable URLs.
// Check the requested extension before consulting the shared cache.
private enum PublishedAsset {
  enum Kind: String { case jpg, mp4, m4a }
  private static let urls: NSCache<NSString, NSURL> = {
    let cache = NSCache<NSString, NSURL>()
    cache.countLimit = 256
    return cache
  }()

  static func url(_ name: String?, _ kind: Kind) -> URL? {
    guard let name, name.hasSuffix("." + kind.rawValue) else { return nil }
    if let url = urls.object(forKey: name as NSString) { return url as URL }
    guard name.wholeMatch(of: #/asset-[a-f0-9]{64}\.(?:jpg|mp4|m4a)/#) != nil
          || (kind == .m4a && name.wholeMatch(of: #/preset-[a-z]+\.m4a/#) != nil),
          let url = URL(string: PetService.apiBase + "/app/v1/assets/" + name) else { return nil }
    urls.setObject(url as NSURL, forKey: name as NSString)
    return url
  }
}

struct TrialPage: Codable {
  let image, text: String
  var url: URL? { PublishedAsset.url(image, .jpg) }
}
struct TrialMessage: Codable, Identifiable {
  let id, body: String
  let time: Double
  let seen: Bool
}

struct TrialPerson: Codable, Identifiable, Hashable {
  let id, nickname: String
  var avatar: String? = nil
}
enum PetAccountChange {
  case nickname(String)
  case password(current: String, new: String)
  case avatar(String?)
  case avatarPhoto(Data)
}
struct TrialThread: Codable, Identifiable {
  let id, nickname, body: String
  let seen: Bool
  var avatar: String? = nil
  var person: TrialPerson { TrialPerson(id: id, nickname: nickname, avatar: avatar) }
}
struct TrialLine: Codable, Identifiable {
  let id, body: String
  let time: Double
  let mine: Bool
}
struct TrialConversation: Decodable {
  let peer: TrialPerson
  let items: [TrialLine]
}
struct PetChannel: Codable, Identifiable {
  let id, species, age: String
  let count, hearts, days: Int
  var comments: Int? = nil
  var following: Bool
  let loved, greeted: Bool
  var soundMode: String? = nil
  var audio: String? = nil
  var albumTrack: URL? { format == "album" ? PublishedAsset.url(audio, .m4a) : nil }
  var portrait: String? = nil
  var members: [String]? = nil
  var petIdentity: String { petId ?? id }
  var memberNames: String? {
    guard let members, !members.isEmpty else { return nil }
    return members.joined(separator: "、")
  }
  var speciesSummary: String {
    guard memberNames != nil else { return species }
    return "\(count) 只" + species
  }
  var directorySummary: String {
    guard let memberNames else { return species }
    return speciesSummary + " · " + memberNames
  }
  let petId: String?
  var compactClip: String? = nil
  let clip: String?
  let name, title, intro, format, liveNote, capability: String?
  let pages: [TrialPage]?
  let saves: Int?
  let saved: Bool?
  var adoption: String?
  var adoptable: Bool? = nil
  var adoptedAt: Double? = nil
  var owner: TrialPerson?
  func isAdopted(by member: TrialPerson?) -> Bool {
    guard let member else { return false }
    return adoptedAt != nil || owner?.id == member.id
  }
  func adoptionLabel(for member: TrialPerson?) -> String {
    if isAdopted(by: member) { return "已认养" }
    if adoptable == true { return "可认养" }
    return adoption ?? "暂不开放"
  }
  var displayName: String { name ?? species }
  var compactMovie: URL? { PublishedAsset.url(compactClip, .mp4) }
  var movie: URL? {
    if let asset = PublishedAsset.url(clip, .mp4) { return asset }
    guard let clip, clip.wholeMatch(of: #/[A-Za-z0-9_-]{1,80}\.mp4/#) != nil else { return nil }
    #if DEBUG
      // Loopback UI tests must never fetch legacy sample movies from the public origin.
      if !PetService.fixturePrefix.isEmpty && PetService.apiBase.hasPrefix("http://127.0.0.1:") { return nil }
    #endif
    return URL(string: PetService.origin + "/app-clips/" + clip)
  }
}

struct PowerUnit: Decodable {
  struct Feeder: Decodable {
    enum Action: String, Codable {
      case feed, stop, autoOn, autoOff
      var isSchedule: Bool { self == .autoOn || self == .autoOff }
    }
    struct Plan: Decodable, Equatable {
      let seconds: Double
      let dailyLimit, minGapMinutes: Int
      let weekdays: [Int]
      let times: [String]
      let automatic, remote: Bool
      let reserveAutomatic: Bool?
      var reservedCount: Int { automatic && reserveAutomatic == true ? times.count : 0 }
      var durationLabel: String {
        switch seconds {
        case 0.5: return "0.5 秒"
        case 1: return "1 秒"
        default: return "时长异常"
        }
      }
    }
    struct Control: Decodable {
      let revision: Int
      let pulse: Int?
      let halfSecond: Bool?
      let plan: Plan?
      let usedCount: Int
      let manualUsed, manualLimit: Int?
      let manualIndependent, canSetAutomatic: Bool?
      let automaticReason: String?
      let canFeed, pending, review: Bool
      let reason: String
      let latest: String?
    }
    struct Target: Equatable {
      let kit: String
      let revision: Int
    }
    struct Portion: Equatable {
      let target: Target
      let plan: Plan
      let usedCount: Int
      let manualUsed, manualLimit: Int?
    }
    enum Availability: Equatable {
      case ready(Portion)
      case blocked(String)
      case paused(automatic: Bool)

      var portion: Portion? {
        guard case .ready(let portion) = self else { return nil }
        return portion
      }
      var reason: String? {
        switch self {
        case .ready: return nil
        case .blocked(let reason): return reason
        case .paused(let automatic):
          let state = automatic ? "远程喂食已暂停，定时仍开启" : "远程和定时喂食已暂停"
          return state + "。请管理员在电脑后台「喂食设置」中恢复。"
        }
      }
    }
    let observed: Double
    let on: Bool?
    var control: Control? = nil

    // The feeder reports separately from the strip. Expire it even if a poll stalls.
    var expires: Date { Date(timeIntervalSince1970: observed / 1000 + 15) }
    func power(at date: Date) -> Bool? {
      guard observed > 0, date < expires, observed / 1000 <= date.timeIntervalSince1970 + 2 else { return nil }
      return on
    }
  }
  struct Outlet: Decodable, Equatable {
    let outlet: Int
    let label: String
    let on: Bool?
    let canStart: Bool
    var available: Bool { on == true || (on == false && canStart) }
    // Only the regular light is a one-tap switch.
    var requiresConfirmation: Bool { outlet != 3 }
    var stateLabel: String {
      guard let on else { return "暂无读数" }
      return on ? "已开启" : canStart ? "已关闭" : "启动保护中"
    }
  }
  struct Receipt: Decodable {
    let id: UUID
    let status: String
    var waiting: Bool { status == "queued" || status == "sent" }
  }
  struct PendingSwitch {
    let request = UUID()
    let kit: String
    let outlet: Outlet
    let started = ContinuousClock.now
    var submitting = true

    var activity: String { outlet.on == true ? "关闭中" : "开启中" }

    // The POST can wait briefly for the edge. Speed up reads only when
    // falling back to polling, including on servers without wait support.
    func readDelay(at now: ContinuousClock.Instant = .now) -> Duration {
      guard !submitting else { return .seconds(1) }
      let elapsed = now - started
      if elapsed < .seconds(4) { return .milliseconds(300) }
      if elapsed < .seconds(8) { return .milliseconds(500) }
      return .seconds(1)
    }

    func result(in unit: PowerUnit, at now: ContinuousClock.Instant = .now) -> String? {
      guard unit.kit == kit else { return "设备已变更，请核对状态" }
      guard let receipt = unit.latest, receipt.id == request, !receipt.waiting else {
        return now - started >= .seconds(15) ? "未收到回执，请核对设备状态" : nil
      }
      switch receipt.status {
      case "confirmed":
        guard let on = unit.outlets.first(where: { $0.outlet == outlet.outlet })?.on,
              let previous = outlet.on, on != previous else { return "状态已变化，请核对设备" }
        return outlet.label + (on ? "已开启" : "已关闭")
      case "blocked": return "设备保护或状态已变，操作未执行"
      case "cancelled": return "本次操作已取消"
      default: return "未确认结果，请核对设备状态"
      }
    }
  }
  let kit, name: String
  // Last edge observation in milliseconds, not the time the phone polled.
  var observed: Double? = nil
  let outlets: [Outlet]
  let latest: Receipt?
  let feeder: Feeder?

  var feederTarget: Feeder.Target? {
    feeder?.control.map { .init(kit: kit, revision: $0.revision) }
  }

  // Only enable a saved timetable. The server checks the same revision again.
  // Turning it off is safe even after the last device reading has expired.
  func automaticIssue(at date: Date) -> String? {
    guard let feeder, let control = feeder.control, let plan = control.plan else {
      return "请管理员先设置喂食器"
    }
    guard let allowed = control.canSetAutomatic else { return "请在电脑后台「喂食设置」调整定时" }
    guard !control.review else { return "请管理员先现场复核" }
    guard !control.pending else { return "等待设备回执" }
    guard allowed else { return control.automaticReason ?? "当前无法更改定时" }
    if plan.automatic { return nil }
    guard !plan.times.isEmpty else { return "请先在「喂食设置」添加时刻" }
    guard feeder.power(at: date) == false, control.pulse == 1,
          plan.seconds == 1 || (plan.seconds == 0.5 && control.halfSecond == true) else {
      return "请等喂食器确认关停和目标时长"
    }
    return nil
  }

  // Only a fresh, authorized read may enable a new pulse. Stop is independent.
  func feeding(playing: Bool, at date: Date) -> Feeder.Availability {
    guard let feeder, let target = feederTarget, let control = feeder.control else {
      return .blocked("喂食器仅支持查看状态")
    }
    if control.review { return .blocked("上次操作需要管理员现场核实，喂食已暂停") }
    if control.pending { return .blocked("正在等待设备回执，请勿重复投喂") }
    guard let plan = control.plan else { return .blocked("请管理员在电脑后台设置喂食计划") }
    guard plan.remote else {
      if control.manualIndependent == true { return .blocked(control.reason) }
      return .paused(automatic: plan.automatic)
    }
    guard let on = feeder.power(at: date) else { return .blocked("暂无最新读数，正在自动刷新") }
    guard !on else { return .blocked("请先确认喂食器已关停") }
    guard playing else { return .blocked("直播画面恢复后才能喂食") }
    guard control.canFeed else { return .blocked(control.reason) }
    guard control.pulse == 1 else { return .blocked("尚未确认设备支持 1 秒点动") }
    guard plan.seconds == 0.5 || plan.seconds == 1 else { return .blocked("喂食时长异常，请管理员核对计划") }
    if plan.seconds == 0.5 && control.halfSecond != true {
      return .blocked("缸边机未确认支持 0.5 秒喂食")
    }
    guard control.usedCount >= 0, (control.manualUsed ?? 0) >= 0 else { return .blocked("投喂记录待核实") }
    // Earlier servers share a daily quota. Keep their safeguards until the
    // response explicitly advertises independent hand feeding.
    if control.manualIndependent != true {
      guard control.usedCount < plan.dailyLimit else { return .blocked("今日喂食次数已用完") }
      if let used = control.manualUsed, let limit = control.manualLimit {
        guard used < limit, used < plan.dailyLimit - plan.reservedCount else {
          return .blocked("今日手动喂食次数已用完")
        }
      } else if plan.reservedCount > 0 {
        return .blocked("手动剩余次数待核实，定时餐已预留")
      }
    }
    return .ready(.init(target: target, plan: plan, usedCount: control.usedCount,
                        manualUsed: control.manualUsed, manualLimit: control.manualLimit))
  }
}

struct LiveGuest: Identifiable, Decodable, Equatable {
  let id, nickname: String
  let host: Bool
  var avatar: String? = nil
}

struct LiveLeader: Decodable, Equatable {
  let person: LiveGuest
  let score: Int
}

struct FeedLiveRoom: Decodable, Equatable {
  struct Pet: Decodable, Equatable {
    let id, name: String
    var following: Bool?
    let species, portrait: String?
  }
  let unit, title: String?
  var following: Bool?
  var pets: [Pet]
  let viewers, hearts, gifts: Int?
  let audience: [LiveGuest]?
  let leaders: [LiveLeader]?

  func contains(_ pet: String) -> Bool { pets.contains { $0.id == pet } }
  // The public unit identifies the room across page/stream changes. Older
  // directories only carried the published playback routes.
  var identity: String { unit ?? pets.first?.id ?? "" }
  var displayName: String { title ?? pets.map(\.name).joined(separator: "、") }
  var followed: Bool { following ?? pets.contains { $0.following == true } }
  mutating func setFollowed(_ value: Bool) {
    following = value
    for i in pets.indices { pets[i].following = value }
  }

  func card(for pet: Pet) -> PetChannel {
    PetChannel(id: "unit-live:" + pet.id, species: pet.species ?? "", age: "", count: 0, hearts: 0, days: 0,
               following: followed, loved: false, greeted: false, portrait: pet.portrait, petId: pet.id, clip: nil,
               name: displayName, title: displayName, intro: nil,
               format: "live", liveNote: nil, capability: nil, pages: nil, saves: nil, saved: nil,
               adoption: nil, owner: nil)
  }
}

struct PetTimeline: Codable {
  let username, today: String
  var groups: [PetChannel]
  var nextCursor: String?
  var publicationRevision: String?
  var catalogMode: String?
  let messages: [TrialMessage]?
  var me: TrialPerson?
  let threads: [TrialThread]?
  var signedIn: Bool { !username.isEmpty }
  var favorites: [PetChannel] { groups.filter(\.following) }
  // Apply the unit receipt to every loaded page and work sharing that room.
  func followPatch(pages: Set<String>, following: Bool) -> PetTimeline {
    var patch = self
    patch.catalogMode = "patch"
    patch.groups = groups.filter { pages.contains($0.petIdentity) }.map { card in
      var updated = card
      updated.following = following
      return updated
    }
    return patch
  }
  mutating func updateProfile(_ profile: TrialPerson) {
    guard me?.id == profile.id else { return }
    me = profile
    for i in groups.indices where groups[i].owner?.id == profile.id {
      groups[i].owner = profile
    }
  }
  mutating func appendPage(_ page: PetTimeline, after cursor: String) {
    guard username == page.username, nextCursor == cursor else { return }
    var known = Set(groups.lazy.map(\.id))
    appendPage(page, after: cursor, known: &known)
  }
  mutating func appendPage(_ page: PetTimeline, after cursor: String, known: inout Set<String>) {
    guard username == page.username, nextCursor == cursor else { return }
    for card in page.groups where known.insert(card.id).inserted { groups.append(card) }
    nextCursor = page.nextCursor == cursor ? nil : page.nextCursor
  }
  func applying(_ patch: PetTimeline, metadataOnly: Bool = false) -> PetTimeline {
    guard signedIn, patch.username == username, metadataOnly || patch.catalogMode == "patch" else { return patch }
    var result = patch
    result.publicationRevision = publicationRevision
    result.nextCursor = nextCursor
    result.catalogMode = nil
    result.groups = groups
    if !metadataOnly { result.groups = PetFeedCards.updating(groups, with: patch.groups) }
    return result
  }
}

// Index once per catalogue update; vertical paging never filters the catalogue on a frame.
struct MemberPetFeeds {
  let pets: [PetChannel]
  let works: [String: PetFeedCards]

  init(_ timeline: PetTimeline? = nil) {
    let cards = timeline?.groups.filter { card in
      card.following || card.isAdopted(by: timeline?.me)
    } ?? []
    var seen = Set<String>()
    let ids = cards.map(\.petIdentity).filter { seen.insert($0).inserted }
    let grouped = Dictionary(grouping: cards, by: \.petIdentity)
    pets = ids.compactMap { id in
      grouped[id]?.first { $0.id == id } ?? grouped[id]?.first
    }
    works = grouped.mapValues { PetFeedCards($0) }
  }
  func cards(for selected: String?) -> PetFeedCards {
    if let selected, let list = works[selected] { return list }
    return pets.first.flatMap { works[$0.petIdentity] } ?? PetFeedCards()
  }
}

struct PetFeedCards {
  let channels: [PetChannel]
  let ids: [String]
  private let positions: [String: Int]
  init(_ channels: [PetChannel] = []) {
    self.channels = channels
    ids = channels.map(\.id)
    positions = Dictionary(ids.enumerated().lazy.map { ($0.element, $0.offset) }, uniquingKeysWith: { first, _ in first })
  }
  func index(of id: String?) -> Int? { id.flatMap { positions[$0] } }
  func exactCard(_ id: String?) -> PetChannel? { index(of: id).map { channels[$0] } }
  func card(_ id: String?) -> PetChannel? { exactCard(id) ?? channels.first }
  static func updating(_ groups: [PetChannel], with patch: [PetChannel]) -> [PetChannel] {
    guard !patch.isEmpty else { return groups }
    let changed = Dictionary(patch.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    var result = groups
    for i in result.indices {
      if let replacement = changed[result[i].id] { result[i] = replacement }
      else if let parent = result[i].petId.flatMap({ changed[$0] }) {
        result[i].following = parent.following
        result[i].adoption = parent.adoption
        result[i].adoptable = parent.adoptable
        result[i].adoptedAt = parent.adoptedAt
        result[i].owner = parent.owner
      }
    }
    return result
  }
  func retainedSelection(_ id: String?, from previous: PetFeedCards) -> String? {
    if index(of: id) != nil { return id }
    guard let anchor = previous.index(of: id), !ids.isEmpty else { return ids.first }
    for distance in 1..<previous.ids.count {
      for offset in [anchor + distance, anchor - distance] where previous.ids.indices.contains(offset) {
        let neighbor = previous.ids[offset]
        if positions[neighbor] != nil { return neighbor }
      }
    }
    return ids.first
  }
}

enum PetCatalogueSearch {
  static func match(_ groups: [PetChannel], term: String) -> (pets: [PetChannel], works: [PetChannel]) {
    var pets: [PetChannel] = [], works: [PetChannel] = []
    var names: [String: Bool] = [:]
    func matchesName(_ value: String) -> Bool {
      if let found = names[value] { return found }
      let found = value.localizedCaseInsensitiveContains(term)
      names[value] = found
      return found
    }
    for c in groups {
      if Task.isCancelled { break }
      let named = term.isEmpty || matchesName(c.displayName) || matchesName(c.species)
        || c.members?.contains(where: matchesName) == true
      if c.petId == nil && named { pets.append(c) }
      if !term.isEmpty && (named || c.title?.localizedCaseInsensitiveContains(term) == true || c.intro?.localizedCaseInsensitiveContains(term) == true) { works.append(c) }
    }
    return (pets, works)
  }
}

struct PetSearchPage: Decodable {
  var pets, works: [PetChannel]
  var nextCursor: String?
  mutating func append(_ batch: Self, after cursor: String) {
    guard nextCursor == cursor else { return }
    var knownPets = Set(pets.map(\.id)), knownWorks = Set(works.map(\.id))
    pets.append(contentsOf: batch.pets.filter { knownPets.insert($0.id).inserted })
    works.append(contentsOf: batch.works.filter { knownWorks.insert($0.id).inserted })
    nextCursor = batch.nextCursor == cursor ? nil : batch.nextCursor
  }
}

struct KeeperHome: Decodable {
  struct Archive: Decodable {
    struct Person: Decodable, Identifiable {
      var id: String { member ?? name }
      let name: String
      let member, trait, meal: String?
      let grams, massAt, firstGrams, cm, lengthAt, firstCm, traitAt, mealAt: Double?
      let meals, eaten, refused, masses, lengths: Int
    }
    let name, species: String
    let age: String?
    let people: [Person]
    let count, telemetry, reels, videos, reviews, plans, executions: Int
    let since, waterC, waterAt: Double?
  }
  struct Reel: Decodable, Identifiable {
    struct Story: Decodable {
      struct Frame: Decodable {
        let path, caption: String
        let at, start: Double
      }
      let title, intro, theme: String
      let width, height: Int
      let frames: [Frame]

      func scene(at seconds: Double) -> Int {
        frames.lastIndex { $0.start <= seconds } ?? 0
      }
    }
    let id, path: String
    let at, seconds: Double
    let story: Story?
  }
  struct Entry: Decodable, Identifiable {
    let id: String
    enum Value: Decodable {
      case number(Double), text(String)
      init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let number = try? value.decode(Double.self) { self = .number(number) }
        else { self = .text(try value.decode(String.self)) }
      }
      var display: String {
        switch self { case .number(let n): n.formatted(); case .text(let s): s }
      }
    }
    var heading: String {
      switch kind {
      case "individual": return "个体观察"
      case "review": return "饲养员已复核"
      case "reel": return "已制成同缸影像"
      case "plan": return "关爱计划"
      case "assessment": return "健康与心情观察"
      case "execution": return "计划执行"
      default: return "同缸传感器实测"
      }
    }
    let kind, source: String
    let at: Double
    let detail: [String: Value]
  }
  struct Turn: Identifiable, Decodable {
    let id, question, answer, model: String
    let at: Double
  }
  let name: String
  let members: [String]?
  let owner: Bool
  let count: Int
  let since: Double?
  let memory: [Entry]
  let dialogue: [Turn]
  let reels: [Reel]
  let archive: Archive?
}

struct KeeperGrowthPage: Decodable {
  struct Entry: Decodable, Identifiable {
    let id, kind, title, detail: String
    let at: Double
    let member: String?
    let grams, cm: Double?
  }
  let archive: KeeperHome.Archive?
  var entries: [Entry]
  let series: [Entry]?
  var next: String?
}

struct KeeperPlan: Decodable {
  struct Item: Decodable { let time, title, detail, mode: String }
  struct Event: Decodable, Identifiable {
    let id, title, result, detail: String
    let at: Double
  }
  struct Suggestion: Decodable, Identifiable {
    let id, note: String
    let at: Double
  }
  struct Outlet: Decodable, Identifiable {
    var id: Int { outlet }
    let outlet: Int
    let label: String
    let on: Bool?
  }
  struct Draft: Decodable, Equatable {
    var lightOn, lightOff, mealAt, oxygenAt, note: String

    // Times refer to the unit's wall clock, even when the phone travels.
    static func minutes(_ time: String) -> Int? {
      guard time.wholeMatch(of: #/[0-2][0-9]:[0-5][0-9]/#) != nil,
            let hour = Int(time.prefix(2)), let minute = Int(time.suffix(2)), hour < 24 else { return nil }
      return hour * 60 + minute
    }
    var validTimes: Bool {
      guard let start = Self.minutes(lightOn), let end = Self.minutes(lightOff),
            let meal = Self.minutes(mealAt), let pump = Self.minutes(oxygenAt) else { return false }
      return [start, end, meal, pump].allSatisfy { (360...1320).contains($0) }
        && (480...720).contains(end - start)
    }
    func summary(pump: Bool) -> String {
      let oxygen = pump ? " · 打氧泵 \(oxygenAt)" : ""
      return "开灯 \(lightOn) · 关灯 \(lightOff)" + oxygen + " · 喂养观察 \(mealAt)"
    }
    func suggestion(pump: Bool) -> String {
      summary(pump: pump) + (note.isEmpty ? "" : "\n" + note)
    }
  }
  struct Smart: Codable, Equatable {
    private enum CodingKeys: String, CodingKey { case devices, baskOn, baskOff, weekdays, extraTimes, feed }
    struct Devices: Codable, Equatable {
      var light = true
      var bask = true
      var oxygen = true
    }
    var devices: Devices
    let explicitModes: Bool
    var baskOn, baskOff: String
    var weekdays: [Int]
    var extraTimes: [String]
    var feed: Bool

    init(from decoder: Decoder) throws {
      let data = try decoder.container(keyedBy: CodingKeys.self)
      // Existing smart plans scheduled all three outlets. Always encode
      // the full choice when submitting, including an all-manual plan.
      devices = try data.decodeIfPresent(Devices.self, forKey: .devices) ?? Devices()
      explicitModes = data.contains(.devices)
      baskOn = try data.decode(String.self, forKey: .baskOn)
      baskOff = try data.decode(String.self, forKey: .baskOff)
      weekdays = try data.decode([Int].self, forKey: .weekdays)
      extraTimes = try data.decodeIfPresent([String].self, forKey: .extraTimes) ?? []
      feed = try data.decode(Bool.self, forKey: .feed)
    }
    var portions: Int { 1 + extraTimes.count }
    var automatic: Bool { devices.light || devices.bask || devices.oxygen || feed }
    func times(_ draft: Draft) -> [String] { [draft.mealAt] + extraTimes }
    func mealLabel(_ draft: Draft) -> String {
      guard feed else { return "手动" }
      return Self.dayLabel(weekdays) + " " + times(draft).joined(separator: "、")
    }
    static let days = ["一", "二", "三", "四", "五", "六", "日"]
    static func dayLabel(_ days: [Int]) -> String {
      if Set(days) == Set(1...7) { return "每天" }
      if days.isEmpty { return "未选日期" }
      return "周" + days.sorted().compactMap { (1...7).contains($0) ? Self.days[$0 - 1] : nil }.joined(separator: "、")
    }
    func issue(_ draft: Draft, feeder: Painted.Feeder? = nil) -> String? {
      guard let on = Draft.minutes(draft.lightOn), let off = Draft.minutes(draft.lightOff),
            let start = Draft.minutes(baskOn), let end = Draft.minutes(baskOff),
            let oxygen = Draft.minutes(draft.oxygenAt),
            [on, off, start, end, oxygen].allSatisfy({ (360...1320).contains($0) }) else {
        return "设备时刻限 06:00–22:00。"
      }
      if devices.light && !(600...720).contains(off - on) { return "请安排 10–12 小时照明。" }
      if devices.bask && end - start < 60 { return "请安排至少 1 小时晒背。" }
      if devices.bask && devices.light && (start < on || end > off) { return "请把晒背安排在照明时段内。" }
      if feed {
        let limit = feeder?.portionLimit ?? 4
        let gap = max(60, feeder?.minGapMinutes ?? 60)
        guard portions <= limit else { return "该喂食器每天最多允许投喂 \(limit) 次。" }
        var previous: Int?
        for time in times(draft) {
          guard let minute = Draft.minutes(time), (360...1320).contains(minute) else {
            return "投喂时刻限 06:00–22:00。"
          }
          if devices.bask && !(start..<end).contains(minute) {
            return "请把每次投喂安排在晒背灯开启后、关闭前。"
          }
          if devices.light && !(on..<off).contains(minute) { return "请把每次投喂安排在照明时段内。" }
          if let previous, minute - previous < gap {
            return "请按先后顺序安排投喂，至少间隔 \(gap) 分钟。"
          }
          previous = minute
        }
      }
      guard !weekdays.isEmpty, Set(weekdays).count == weekdays.count,
            weekdays.allSatisfy({ (1...7).contains($0) }) else { return "请至少选择一个投喂日。" }
      return nil
    }
    func summary(_ draft: Draft) -> String {
      let meal = feed ? "自动 · " + mealLabel(draft) : "手动"
      let light = devices.light ? "自动 · \(draft.lightOn)–\(draft.lightOff)" : "手动"
      let bask = devices.bask ? "自动 · \(baskOn)–\(baskOff)" : "手动"
      let oxygen = devices.oxygen ? "自动 · \(draft.oxygenAt) 按需开启" : "手动"
      return "喂食器 \(meal)\n照明灯 \(light)\n晒背灯 \(bask)\n氧气泵 \(oxygen)"
    }
  }
  struct Painted: Decodable {
    struct Recommended: Decodable {
      let lightOn, lightOff, mealAt, oxygenAt: String
      let smart: Smart
      func draft(note: String) -> Draft {
        Draft(lightOn: lightOn, lightOff: lightOff, mealAt: mealAt, oxygenAt: oxygenAt, note: note)
      }
    }
    struct Feeder: Decodable {
      let ready, linked, active, automatic: Bool
      let remote: Bool?
      let dailyLimit, minGapMinutes: Int?
      let reason: String
      let seconds: Double?
      let times: [String]
      let weekdays: [Int]
      var portionLimit: Int {
        guard let dailyLimit, dailyLimit > 0 else { return 4 }
        return min(4, dailyLimit)
      }
      var duration: String? {
        switch seconds {
        case 0.5: "0.5 秒"
        case 1: "1 秒"
        default: nil
        }
      }
      func dailyTarget(_ portions: Int) -> String {
        guard let duration, let seconds else { return "投喂时长待核实" }
        let total = (Double(portions) * seconds).formatted(.number.precision(.fractionLength(0...1)))
        return "每次 \(duration) × \(portions) 次 · 当日电机共 \(total) 秒"
      }
      var schedule: String {
        automatic ? Smart.dayLabel(weekdays) + " " + times.joined(separator: "、") : "定时喂食已暂停"
      }
    }
    let canEdit, hold, baskReady: Bool
    let token, lightReason, baskReason, oxygenReason, feedReason: String
    let recommended: Recommended
    let feeder: Feeder?
  }
  struct Preview: Decodable {
    let lightOn, lightOff, mealAt, oxygenAt, note, explanation, model: String
    var draft: Draft { Draft(lightOn: lightOn, lightOff: lightOff, mealAt: mealAt, oxygenAt: oxygenAt, note: note) }
  }
  struct Pending: Decodable, Identifiable {
    let id, lightOn, lightOff, mealAt, oxygenAt, note, reason: String
    let at: Double
    let approved, required: Int
    let canApprove, canWithdraw, automatic: Bool
    let smart: Smart?
    var draft: Draft { Draft(lightOn: lightOn, lightOff: lightOff, mealAt: mealAt, oxygenAt: oxygenAt, note: note) }
  }
  struct Assessment: Decodable {
    let at: Double
    let model, health, mood, confidence, advice, origin, habits, reason: String
    let evidence: [String]
    let hasImage: Bool
    let recommendation: Draft
  }
  enum Edit {
    case assess, save(Draft), adopt(Assessment), enable, pause, reset, suggest(String), resolve(String)
    case smart(Draft, Smart, start: Bool)
    case approve(Pending), reject(Pending), withdraw(Pending)
  }
  let kit, unit, species, age: String
  let revision: Int
  let enabled, canEdit, canEnable, canSuggest, online, ready, hasPump: Bool
  let requiresConsent, canReview, canAssess, assessmentCurrent: Bool
  let pending: Pending?
  let smart: Smart?
  let painted: Painted?
  let assessment: Assessment?
  let observedAt: Double?
  let outlets: [Outlet]
  let approvalToken: String?
  var mayStart: Bool { smart == nil && canEnable && ready && online && !enabled && pending == nil && approvalToken?.isEmpty == false }
  let reason: String
  let basis: [String]
  let lightOn, lightOff, mealAt, oxygenAt, note: String
  let tasks: [Item]
  let history: [Event]
  let suggestions: [Suggestion]
  var draft: Draft { Draft(lightOn: lightOn, lightOff: lightOff, mealAt: mealAt, oxygenAt: oxygenAt, note: note) }
  var baskingNotice: String? {
    guard smart == nil, outlets.contains(where: { $0.outlet == 4 }) else { return nil }
    return "照明计划只控制 S3 照明灯。S4 晒背灯需手动开关。"
  }
  func startIssue(_ settings: Smart) -> String? {
    guard canEnable else { return "你可以调整并保存计划，启用设备还需管理员授权。" }
    guard ready, online else { return "插排暂未就绪，请等待读数更新。" }
    if settings.devices.bask && painted?.baskReady != true { return "晒背灯暂未就绪，请核对安装和读数。" }
    guard settings.feed else { return nil }
    guard painted?.hold == false else { return "近两天有拒食记录，暂缓自动投喂。请先核对个体情况。" }
    guard let feeder = painted?.feeder else { return "请管理员先配置并校准喂食器。" }
    guard feeder.ready, feeder.duration != nil else { return feeder.reason.isEmpty ? "请管理员核对喂食器状态和时长。" : feeder.reason }
    return nil
  }
  var saveImpact: String {
    if !canEdit { return "提交给照护者审核，现有计划保持不变。" }
    if !requiresConsent {
      guard canEnable else { return "保存后更新本单元的关爱计划，不启用设备。" }
      return "暂无认养人。通过设备核验后，新计划将自动执行。请先核对插孔 1 加温器、2 打氧泵、3 照明灯。"
    }
    let role = canReview ? "确认即表示你同意变更。" : ""
    return role + "全部认养人同意后更新计划，并暂停自动执行。"
  }
}

final class PetService: NSObject, URLSessionTaskDelegate {
  static let origin = "https://petgrowing.com"
  static let apiBase: String = {
    #if DEBUG && targetEnvironment(simulator)
      if !fixturePrefix.isEmpty, let value = ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"],
        let port = UInt16(value), port >= 1024 {
        return "http://127.0.0.1:\(port)" + fixturePrefix
      }
    #endif
    return origin + fixturePrefix
  }()
  // A signed Debug UI test may select an isolated same-origin fixture. Production always uses /app/v1.
  static let fixturePrefix: String = {
    #if DEBUG
      if let id = ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"],
        UUID(uuidString: id) != nil
      {
        return "/trial-check/" + id.lowercased()
      }
    #endif
    return ""
  }()
  static let shared = PetService()
  private struct Login: Decodable {
    let token: String
    let home: PetTimeline
  }
  private struct Problem: Decodable { let code: String }
  enum Issue: Error { case api(String) }

  private let transport: URLSession
  private let modelTransport: URLSession
  init(configuration: URLSessionConfiguration = .ephemeral) {
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 6
    configuration.timeoutIntervalForResource = 9
    transport = URLSession(configuration: configuration)
    let modelConfiguration = configuration.copy() as! URLSessionConfiguration
    modelConfiguration.timeoutIntervalForRequest = 70
    modelConfiguration.timeoutIntervalForResource = 85
    modelTransport = URLSession(configuration: modelConfiguration)
    super.init()
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }

  func send(_ path: String, token: String? = nil, body: [String: String]? = nil, window: Bool = false, encoded: Data? = nil)
    async throws -> Data
  {
    var request = URLRequest(
      url: URL(string: Self.apiBase + "/app/v1/" + path)!)
    #if DEBUG
      if !Self.fixturePrefix.isEmpty, path == "logout",
        ProcessInfo.processInfo.environment["GH_TRIAL_DELAY"] == "logout" {
        try await Task.sleep(for: .seconds(12))
      }
      if !Self.fixturePrefix.isEmpty,
        ProcessInfo.processInfo.environment["GH_TRIAL_DELAY"] == "timeout"
      {
        request.setValue("timeout", forHTTPHeaderField: "X-Trial-Delay")
      }
    #endif
    if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    if window { request.setValue("window-v1", forHTTPHeaderField: "X-GH-Catalog") }
    if let payload = try encoded ?? body.map({ try JSONEncoder().encode($0) }) {
      request.httpMethod = "POST"
      request.setValue(Self.origin, forHTTPHeaderField: "Origin")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      if path.hasPrefix("unit-power/switch?") {
        request.setValue("1", forHTTPHeaderField: "X-GH-Switch-Wait")
      }
      request.httpBody = payload
    }
    let usesModel = ["keeper/ask", "keeper/plan/draft", "keeper/plan/assess"].contains(path)
    let (data, response) = try await (usesModel ? modelTransport : transport).data(for: request, delegate: self)
    if !Self.fixturePrefix.isEmpty, let expected = Self.fixturePrefix.split(separator: "/").last,
      (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Trial-Fixture")
        != String(expected)
    {
      throw Issue.api("FIXTURE")
    }
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      if path.hasPrefix("search?"), (response as? HTTPURLResponse)?.statusCode == 404 {
        throw Issue.api("SEARCH_UNAVAILABLE")
      }
      throw Issue.api((try? JSONDecoder().decode(Problem.self, from: data))?.code ?? "UNAVAILABLE")
    }
    return data
  }
  func liveDirectory(token: String) async throws -> [FeedLiveRoom] {
    struct Directory: Decodable { let rooms: [FeedLiveRoom] }
    return try JSONDecoder().decode(Directory.self, from: await send("live-directory", token: token)).rooms
  }
  struct LiveRoom: Decodable {
    struct Qualities: Decodable {
      let auto, standard, smooth: String
      let balanced: String?
      let sourceWidth, sourceHeight: Int?
    }
    let qualities: Qualities?
    let fastPath: String?
    struct Water: Decodable { let at, celsius: Double }
    let water: [Water]?
    let state: String; let channel, path: String?; let expires: Double? }
  private func powerScope(pet: String, channel: String) throws -> String {
    guard pet.wholeMatch(of: #/[A-Za-z0-9-]{1,40}/#) != nil, UUID(uuidString: channel) != nil else {
      throw Issue.api("INPUT")
    }
    return "?pet=" + pet + "&channel=" + channel
  }
  func powerUnit(pet: String, channel: String, token: String) async throws -> PowerUnit? {
    struct Response: Decodable { let channel: String?; let units: [PowerUnit] }
    let path = try "unit-power" + powerScope(pet: pet, channel: channel) + "&feeder=ms"
    let response = try JSONDecoder().decode(Response.self, from: await send(path, token: token))
    // Never show an older server's account-wide device list in a single live room.
    guard response.channel == channel, response.units.count <= 1 else { throw Issue.api("ROOM_CHANGED") }
    return response.units.first
  }
  func requestFeeder(_ kind: PowerUnit.Feeder.Action, target: PowerUnit.Feeder.Target, request: UUID,
                     pet: String, channel: String, token: String) async throws {
    struct Command: Encodable {
      let kit: String
      let request: UUID
      let revision: Int
      let kind: PowerUnit.Feeder.Action
    }
    struct Accepted: Decodable { let ok: Bool }
    let path = try "unit-power/feeder" + powerScope(pet: pet, channel: channel)
    let command = Command(kit: target.kit, request: request, revision: target.revision, kind: kind)
    let data = try await send(path, token: token, encoded: JSONEncoder().encode(command))
    guard try JSONDecoder().decode(Accepted.self, from: data).ok else { throw Issue.api("RECEIPT") }
  }
  func switchOutlet(pet: String, channel: String, kit: String, outlet: Int, expected: Bool,
                    request: UUID, token: String) async throws -> PowerUnit.Receipt {
    struct Command: Encodable { let request: UUID; let kit: String; let outlet: Int; let expected, on: Bool }
    let path = try "unit-power/switch" + powerScope(pet: pet, channel: channel)
    let command = Command(request: request, kit: kit, outlet: outlet, expected: expected, on: !expected)
    let data = try await send(path, token: token, encoded: JSONEncoder().encode(command))
    let receipt = try JSONDecoder().decode(PowerUnit.Receipt.self, from: data)
    guard receipt.id == request else { throw Issue.api("RECEIPT") }
    return receipt
  }
  func liveRoom(pet: String, token: String) async throws -> LiveRoom {
    guard pet.wholeMatch(of: #/[A-Za-z0-9-]{1,40}/#) != nil else { throw Issue.api("INPUT") }
    return try JSONDecoder().decode(LiveRoom.self, from: await send("live?pet=" + pet, token: token))
  }
  func poster(_ page: TrialPage) async throws -> Data {
    guard page.url != nil else { throw Issue.api("INPUT") }
    return try await send("assets/" + page.image)
  }
  func keeper(pet: String, token: String, before: String? = nil) async throws -> KeeperHome {
    try await JSONDecoder().decode(KeeperHome.self, from: send("keeper?pet=" + pet + (before.map { "&before=" + $0 } ?? ""), token: token))
  }
  func askKeeper(pet: String, question: String, token: String, request: UUID) async throws {
    _ = try await send("keeper/ask", token: token, body: ["pet":pet, "question":question, "request":request.uuidString])
  }
  func recordKeeper(pet: String, member: String?, kind: String, value: String, request: UUID, token: String,
                    corrects: String? = nil) async throws {
    var data = ["pet":pet,"kind":kind,"value":value,"request":request.uuidString]
    data["member"] = member
    data["corrects"] = corrects
    _ = try await send("keeper/observe", token: token, body: data)
  }
  func keeperGrowth(pet: String, token: String, member: String? = nil,
                    before: String? = nil) async throws -> KeeperGrowthPage {
    var components = URLComponents()
    components.queryItems = [URLQueryItem(name: "pet", value: pet)]
    if let member { components.queryItems?.append(URLQueryItem(name: "member", value: member)) }
    if let before { components.queryItems?.append(URLQueryItem(name: "before", value: before)) }
    let query = (components.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    let data = try await send("keeper/growth?" + query, token: token)
    return try JSONDecoder().decode(KeeperGrowthPage.self, from: data)
  }
  private struct PlanResponse: Decodable { let plan: KeeperPlan? }
  func keeperPlan(pet: String, token: String, channel: String? = nil) async throws -> KeeperPlan? {
    guard pet.wholeMatch(of: #/[a-zA-Z0-9_-]{1,60}/#) != nil else { throw Issue.api("INPUT") }
    let scope = try channel.map { try powerScope(pet: pet, channel: $0) } ?? "?pet=" + pet
    let data = try await send("keeper/plan" + scope, token: token)
    return try JSONDecoder().decode(PlanResponse.self, from: data).plan
  }
  func assessPlan(pet: String, token: String, plan: KeeperPlan) async throws -> KeeperPlan? {
    struct Body: Encodable { let pet, kit: String; let revision: Int }
    let body = Body(pet: pet, kit: plan.kit, revision: plan.revision)
    let data = try await send("keeper/plan/assess", token: token, encoded: JSONEncoder().encode(body))
    return try JSONDecoder().decode(PlanResponse.self, from: data).plan
  }
  func changePlan(pet: String, token: String, plan: KeeperPlan, edit: KeeperPlan.Edit,
                  channel: String? = nil) async throws -> KeeperPlan? {
    struct Body: Encodable {
      let pet, kit: String
      let revision: Int
      var action: String
      var lightOn, lightOff, mealAt, oxygenAt, note, id, approvalToken: String?
      var assessmentAt: Double?
      var channel, smartToken: String?
      var smart: KeeperPlan.Smart?
      var start, confirmed, modesConfirmed: Bool?
      mutating func save(_ draft: KeeperPlan.Draft, token: String?) throws {
        guard smart != nil || draft.validTimes, draft.note.utf16.count <= 180 else { throw Issue.api("INPUT") }
        action = "save"; approvalToken = token
        lightOn = draft.lightOn; lightOff = draft.lightOff
        mealAt = draft.mealAt; oxygenAt = draft.oxygenAt; note = draft.note
      }
    }
    var body = Body(pet: pet, kit: plan.kit, revision: plan.revision, action: "", channel: channel)
    switch edit {
    case .assess: throw Issue.api("INPUT")
    case .smart(let draft, let smart, let start):
      guard let painted = plan.painted, painted.canEdit, plan.pending == nil, plan.approvalToken != nil,
            smart.issue(draft, feeder: painted.feeder) == nil, !start || plan.startIssue(smart) == nil else { throw Issue.api("INPUT") }
      body.smart = smart
      try body.save(draft, token: plan.approvalToken)
      body.action = "smart"; body.smartToken = painted.token
      body.start = start; body.confirmed = start
    case .save(let draft):
      try body.save(draft, token: plan.approvalToken)
    case .adopt(let analysis):
      guard plan.assessmentCurrent, plan.assessment?.at == analysis.at,
            plan.assessment?.recommendation == analysis.recommendation else { throw Issue.api("CONFLICT") }
      try body.save(analysis.recommendation, token: plan.approvalToken)
      body.assessmentAt = analysis.at
    case .enable:
      guard plan.mayStart else { throw Issue.api("CONFLICT") }
      body.action = "enable"; body.approvalToken = plan.approvalToken
    case .pause: body.action = "pause"
    case .reset: body.action = "reset"; body.approvalToken = plan.approvalToken
    case .approve(let pending):
      body.action = "approve"; body.id = pending.id
      if pending.smart != nil {
        guard let painted = plan.painted else { throw Issue.api("CONFLICT") }
        body.smartToken = painted.token
        if pending.smart?.explicitModes == true { body.modesConfirmed = true }
      }
    case .reject(let pending): body.action = "reject"; body.id = pending.id
    case .withdraw(let pending): body.action = "withdraw"; body.id = pending.id
    case .suggest(let note): body.action = "suggest"; body.note = note
    case .resolve(let id): body.action = "resolve"; body.id = id
    }
    let data = try await send("keeper/plan", token: token, encoded: JSONEncoder().encode(body))
    return try JSONDecoder().decode(PlanResponse.self, from: data).plan
  }
  func previewPlan(pet: String, token: String, plan: KeeperPlan, draft: KeeperPlan.Draft,
                   text: String) async throws -> KeeperPlan.Preview {
    struct Body: Encodable {
      let pet, kit: String
      let revision: Int
      let text, lightOn, lightOff, mealAt, oxygenAt, note: String
    }
    let body = Body(pet: pet, kit: plan.kit, revision: plan.revision, text: text, lightOn: draft.lightOn,
                    lightOff: draft.lightOff, mealAt: draft.mealAt, oxygenAt: draft.oxygenAt, note: draft.note)
    let data = try await send("keeper/plan/draft", token: token, encoded: JSONEncoder().encode(body))
    let preview = try JSONDecoder().decode(KeeperPlan.Preview.self, from: data)
    guard preview.draft.validTimes, preview.note.utf16.count <= 180 else { throw Issue.api("INVALID_DRAFT") }
    return preview
  }
  static let guestPageSize = 24
  func search(_ term: String, after: String? = nil, token: String) async throws -> PetSearchPage {
    var parts = URLComponents()
    parts.queryItems = [URLQueryItem(name: "q", value: term)]
    if let after { parts.queryItems?.append(URLQueryItem(name: "after", value: after)) }
    let query = (parts.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    return try await JSONDecoder().decode(PetSearchPage.self, from: send("search?" + query, token: token))
  }
  func publicationRevision() async throws -> String {
    struct Revision: Decodable { let revision: String }
    return try await JSONDecoder().decode(Revision.self, from: send("publication")).revision
  }

  func cataloguePage(token: String?, after cursor: String? = nil) async throws -> PetTimeline {
    var query = [URLQueryItem(name: "limit", value: String(Self.guestPageSize))]
    if let cursor { query.append(URLQueryItem(name: "after", value: cursor)) }
    var parts = URLComponents()
    parts.queryItems = query
    let encoded = (parts.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    return try await JSONDecoder().decode(PetTimeline.self, from: send((token == nil ? "feed?" : "home?") + encoded, token: token, window: true))
  }
  func timeline(token: String?, retaining selected: String? = nil, origin: String? = nil, loadedCount: Int = 0,
                complete: Bool = false) async throws -> PetTimeline {
    if complete {
      return try await JSONDecoder().decode(PetTimeline.self, from: send(token == nil ? "feed" : "home", token: token))
    }
    let first = try await cataloguePage(token: token)
    return try await restoring(first, token: token, selected: selected, origin: origin, loadedCount: loadedCount)
  }
  func restoring(_ first: PetTimeline, token: String?, selected: String?, origin: String? = nil, loadedCount: Int) async throws -> PetTimeline {
    var feed = first
    // Revalidate the visited window when resuming deep in the feed. Cold launch reads just one page.
    var visited = Set<String>()
    var needed = Set([selected, origin].compactMap { $0 })
    var known = Set(first.groups.lazy.map(\.id))
    needed.subtract(known)
    while !needed.isEmpty, feed.groups.count < loadedCount,
          let cursor = feed.nextCursor, visited.insert(cursor).inserted {
      try Task.checkCancellation()
      let page = try await cataloguePage(token: token, after: cursor)
      guard page.username == first.username else { throw Issue.api("SIGN_IN") }
      feed.appendPage(page, after: cursor, known: &known)
      needed.subtract(page.groups.lazy.map(\.id))
    }
    return feed
  }
  func signIn(register: Bool, username: String, password: String, invite: String = "") async throws
    -> (String, PetTimeline)
  {
    var body = ["username": username, "password": password]
    if register { body["invite"] = invite }
    let data = try await send(register ? "register" : "login", body: body, window: true)
    let result = try JSONDecoder().decode(Login.self, from: data)
    return (result.token, result.home)
  }
  func interact(_ kind: String, group: String, token: String, request: String? = nil) async throws
    -> PetTimeline
  {
    var body = ["group": group, "kind": kind]
    body["request"] = request
    let data = try await send("interact", token: token, body: body, window: true)
    return try JSONDecoder().decode(PetTimeline.self, from: data)
  }
  func read(_ id: String, token: String) async throws -> PetTimeline {
    try await JSONDecoder().decode(
      PetTimeline.self, from: send("read", token: token, body: ["id": id], window: true))
  }
  func chat(peer: String, token: String, text: String? = nil, request: String? = nil) async throws
    -> TrialConversation
  {
    var body = ["peer": peer]
    body["text"] = text
    body["request"] = request
    return try await JSONDecoder().decode(
      TrialConversation.self, from: send(text == nil ? "chat" : "send", token: token, body: body))
  }
  func changeAccount(_ change: PetAccountChange, token: String) async throws -> TrialPerson? {
    switch change {
    case .avatar(let value):
      // An explicit null restores the shared default portrait.
      let body: [String: String?] = ["avatar": value]
      let data = try await send("account/avatar", token: token, encoded: JSONEncoder().encode(body))
      return try JSONDecoder().decode(TrialPerson.self, from: data)
    case .avatarPhoto(let photo):
      guard photo.count <= Self.avatarLimit, photo.starts(with: [0xff, 0xd8]) else { throw Issue.api("INPUT") }
      let data = try await send("account/avatar", token: token, body: ["jpeg": photo.base64EncodedString()])
      return try JSONDecoder().decode(TrialPerson.self, from: data)
    case .nickname(let value):
      let data = try await send("account/nickname", token: token, body: ["nickname": value])
      return try JSONDecoder().decode(TrialPerson.self, from: data)
    case .password(let current, let new):
      struct Result: Decodable { let ok: Bool }
      let data = try await send("account/password", token: token,
                                body: ["currentPassword": current, "newPassword": new])
      guard try JSONDecoder().decode(Result.self, from: data).ok else { throw Issue.api("UNAVAILABLE") }
      return nil
    }
  }
  static let avatarLimit = 96 * 1024
  func avatarPhoto(id: UUID, token: String) async throws -> Data {
    let data = try await send("account/avatar/" + id.uuidString.lowercased(), token: token)
    guard data.count <= Self.avatarLimit, data.starts(with: [0xff, 0xd8]) else { throw Issue.api("INPUT") }
    return data
  }
  func logout(token: String) async throws { _ = try await send("logout", token: token, body: [:]) }
}

enum PetSession {
  private static var key: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "com.petgrowing.ios",
      kSecAttrAccount as String: "companion-v1" + PetService.fixturePrefix,
    ]
  }
  static func load() -> String? {
    var q = key
    q[kSecReturnData as String] = true
    var output: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &output) == errSecSuccess,
      let data = output as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }
  static func save(_ token: String?) throws {
    let status = SecItemDelete(key as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw PetService.Issue.api("KEYCHAIN")
    }
    guard let token else { return }
    var q = key
    q[kSecValueData as String] = Data(token.utf8)
    q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else {
      throw PetService.Issue.api("KEYCHAIN")
    }
  }

  // Move the active item atomically. A terminated or offline app can resume revocation
  // without ever loading this bearer as an active session again.
  private static var retiredService: String { "com.petgrowing.ios.revocations" + PetService.fixturePrefix }
  static func retire(_ token: String) throws {
    let changes = [
      kSecAttrService as String: retiredService,
      kSecAttrAccount as String: UUID().uuidString,
    ]
    var status = SecItemUpdate(key as CFDictionary, changes as CFDictionary)
    if status == errSecItemNotFound {
      var item: [String: Any] = changes
      item[kSecClass as String] = kSecClassGenericPassword
      item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      item[kSecValueData as String] = Data(token.utf8)
      status = SecItemAdd(item as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw PetService.Issue.api("KEYCHAIN")
    }
  }

  @MainActor static func revokeRetired(using api: PetService) async {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: retiredService,
      kSecReturnAttributes as String: true, kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let items = result as? [[String: Any]] else { return }
    for item in items {
      guard let data = item[kSecValueData as String] as? Data,
        let token = String(data: data, encoding: .utf8),
        let id = item[kSecAttrAccount as String] as? String else { continue }
      do {
        try await api.logout(token: token)
      } catch PetService.Issue.api("SIGN_IN") {
        // The server already revoked this bearer, or it expired.
      } catch { continue }
      let completed: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: retiredService, kSecAttrAccount as String: id,
      ]
      SecItemDelete(completed as CFDictionary)
    }
  }
  static func removeOldCookie() {
    let jar = HTTPCookieStorage.shared
    for cookie in jar.cookies ?? []
    where cookie.domain == "petgrowing.com" && cookie.name == "gh_staff" {
      jar.deleteCookie(cookie)
    }
  }
}
