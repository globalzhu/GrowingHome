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

struct TrialPage: Codable {
  let image, text: String
  var url: URL? {
    guard image.wholeMatch(of: #/asset-[a-f0-9]{64}\.jpg/#) != nil else { return nil }
    return URL(string: PetService.apiBase + "/app/v1/assets/" + image)
  }
}
struct TrialMessage: Codable, Identifiable {
  let id, body: String
  let time: Double
  let seen: Bool
}

struct TrialPerson: Codable, Identifiable, Hashable { let id, nickname: String }
struct TrialThread: Codable, Identifiable {
  let id, nickname, body: String
  let seen: Bool
  var person: TrialPerson { TrialPerson(id: id, nickname: nickname) }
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
  var following: Bool
  let loved, greeted: Bool
  var soundMode: String? = nil
  var audio: String? = nil
  var albumTrack: URL? {
    guard format == "album", let audio, audio.wholeMatch(of: #/(?:asset-[a-f0-9]{64}|preset-[a-z]+)\.m4a/#) != nil else { return nil }
    return URL(string: PetService.apiBase + "/app/v1/assets/" + audio)
  }
  var portrait: String? = nil
  var petIdentity: String { petId ?? id }
  let petId: String?
  var compactClip: String? = nil
  let clip: String?
  let name, title, intro, format, liveNote, capability: String?
  let pages: [TrialPage]?
  let saves: Int?
  let saved: Bool?
  let adoption: String?
  let owner: TrialPerson?
  var displayName: String { name ?? species }
  var compactMovie: URL? {
    guard let compactClip, compactClip.wholeMatch(of: #/asset-[a-f0-9]{64}\.mp4/#) != nil else { return nil }
    return URL(string: PetService.apiBase + "/app/v1/assets/" + compactClip)
  }
  var movie: URL? {
    guard let clip, clip.wholeMatch(of: #/[A-Za-z0-9_-]{1,80}\.mp4/#) != nil else { return nil }
    if clip.wholeMatch(of: #/asset-[a-f0-9]{64}\.mp4/#) != nil {
      return URL(string: PetService.apiBase + "/app/v1/assets/" + clip)
    }
    return URL(string: PetService.origin + "/app-clips/" + clip)
  }
}

struct FeedLiveRoom: Decodable, Equatable {
  struct Pet: Decodable, Equatable { let id, name: String }
  let pets: [Pet]

  func card(for pet: Pet) -> PetChannel {
    PetChannel(id: "unit-live:" + pet.id, species: "", age: "", count: 0, hearts: 0, days: 0,
               following: false, loved: false, greeted: false, petId: pet.id, clip: nil,
               name: pet.name, title: pets.map(\.name).joined(separator: " · "), intro: nil,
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
  let me: TrialPerson?
  let threads: [TrialThread]?
  var signedIn: Bool { !username.isEmpty }
  var favorites: [PetChannel] { groups.filter(\.following) }
  mutating func appendPage(_ page: PetTimeline, after cursor: String) {
    guard username == page.username, nextCursor == cursor else { return }
    var known = Set(groups.map(\.id))
    groups.append(contentsOf: page.groups.filter { known.insert($0.id).inserted })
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
      card.following || (card.owner != nil && card.owner?.id == timeline?.me?.id)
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
      else if let parent = result[i].petId.flatMap({ changed[$0] }) { result[i].following = parent.following }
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
  struct Reel: Decodable, Identifiable {
    let id, path: String
    let at, seconds: Double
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
  let owner: Bool
  let count: Int
  let since: Double?
  let memory: [Entry]
  let dialogue: [Turn]
  let reels: [Reel]
}

final class PetService: NSObject, URLSessionTaskDelegate {
  static let origin = "https://petgrowing.com"
  static var apiBase: String {
    #if DEBUG && targetEnvironment(simulator)
      if !fixturePrefix.isEmpty, let value = ProcessInfo.processInfo.environment["GH_TRIAL_LOCAL_PORT"],
        let port = UInt16(value), port >= 1024 {
        return "http://127.0.0.1:\(port)" + fixturePrefix
      }
    #endif
    return origin + fixturePrefix
  }
  // A signed Debug UI test may select an isolated same-origin fixture. Production always uses /app/v1.
  static var fixturePrefix: String {
    #if DEBUG
      if let id = ProcessInfo.processInfo.environment["GH_TRIAL_FIXTURE"],
        UUID(uuidString: id) != nil
      {
        return "/trial-check/" + id.lowercased()
      }
    #endif
    return ""
  }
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
    modelConfiguration.timeoutIntervalForRequest = 55
    modelConfiguration.timeoutIntervalForResource = 65
    modelTransport = URLSession(configuration: modelConfiguration)
    super.init()
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }

  private func send(_ path: String, token: String? = nil, body: [String: String]? = nil, window: Bool = false, encoded: Data? = nil)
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
      request.httpBody = payload
    }
    let (data, response) = try await (path == "keeper/ask" ? modelTransport : transport).data(for: request, delegate: self)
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
    struct Water: Decodable { let at, celsius: Double }
    let water: [Water]?
    let state: String; let channel, path: String?; let expires: Double? }
  func powerUnits(token: String) async throws -> [PowerUnit] {
    struct ListResponse: Decodable { let units: [PowerUnit] }
    return try JSONDecoder().decode(ListResponse.self, from: await send("unit-power", token: token)).units
  }
  func switchOutlet(kit: String, outlet: Int, expected: Bool, token: String) async throws {
    struct Command: Encodable { let request, kit: String; let outlet: Int; let expected, on: Bool }
    let command = Command(request: UUID().uuidString, kit: kit, outlet: outlet, expected: expected, on: !expected)
    _ = try await send("unit-power/switch", token: token, encoded: JSONEncoder().encode(command))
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
  func recordKeeper(pet: String, kind: String, value: String, request: UUID, token: String) async throws {
    _ = try await send("keeper/observe", token: token, body: ["pet":pet,"kind":kind,"value":value,"request":request.uuidString])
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
  func timeline(token: String?, retaining selected: String? = nil, loadedCount: Int = 0,
                complete: Bool = false) async throws -> PetTimeline {
    if complete {
      return try await JSONDecoder().decode(PetTimeline.self, from: send(token == nil ? "feed" : "home", token: token))
    }
    let first = try await cataloguePage(token: token)
    return try await restoring(first, token: token, selected: selected, loadedCount: loadedCount)
  }
  func restoring(_ first: PetTimeline, token: String?, selected: String?, loadedCount: Int) async throws -> PetTimeline {
    var feed = first
    // Revalidate the visited window when resuming deep in the feed. Cold launch reads just one page.
    var visited = Set<String>()
    while let selected, feed.groups.count < loadedCount, !feed.groups.contains(where: { $0.id == selected }),
          let cursor = feed.nextCursor, visited.insert(cursor).inserted {
      try Task.checkCancellation()
      let page = try await cataloguePage(token: token, after: cursor)
      feed.appendPage(page, after: cursor)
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
