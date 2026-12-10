import Foundation
import Security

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
  let following, loved, greeted: Bool
  let petId: String?
  let clip: String?
  let name, title, intro, format, liveNote, capability: String?
  let pages: [TrialPage]?
  let saves: Int?
  let saved: Bool?
  let adoption: String?
  let owner: TrialPerson?
  var displayName: String { name ?? species }
  var movie: URL? {
    guard let clip, clip.wholeMatch(of: #/[A-Za-z0-9_-]{1,80}\.mp4/#) != nil else { return nil }
    if clip.wholeMatch(of: #/asset-[a-f0-9]{64}\.mp4/#) != nil {
      return URL(string: PetService.apiBase + "/app/v1/assets/" + clip)
    }
    return URL(string: PetService.origin + "/app-clips/" + clip)
  }
}

struct PetTimeline: Codable {
  let username, today: String
  let groups: [PetChannel]
  let messages: [TrialMessage]?
  let me: TrialPerson?
  let threads: [TrialThread]?
  var signedIn: Bool { !username.isEmpty }
  var favorites: [PetChannel] { groups.filter(\.following) }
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

  private func send(_ path: String, token: String? = nil, body: [String: String]? = nil)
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
    if let body {
      request.httpMethod = "POST"
      request.setValue(Self.origin, forHTTPHeaderField: "Origin")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(body)
    }
    let (data, response) = try await (path == "keeper/ask" ? modelTransport : transport).data(for: request, delegate: self)
    if !Self.fixturePrefix.isEmpty, let expected = Self.fixturePrefix.split(separator: "/").last,
      (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Trial-Fixture")
        != String(expected)
    {
      throw Issue.api("FIXTURE")
    }
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      throw Issue.api((try? JSONDecoder().decode(Problem.self, from: data))?.code ?? "UNAVAILABLE")
    }
    return data
  }
  struct LiveRoom: Decodable { let state: String; let channel, path: String?; let expires: Double? }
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
  func timeline(token: String?) async throws -> PetTimeline {
    try await JSONDecoder().decode(
      PetTimeline.self, from: send(token == nil ? "feed" : "home", token: token))
  }
  func signIn(register: Bool, username: String, password: String, invite: String = "") async throws
    -> (String, PetTimeline)
  {
    var body = ["username": username, "password": password]
    if register { body["invite"] = invite }
    let data = try await send(register ? "register" : "login", body: body)
    let result = try JSONDecoder().decode(Login.self, from: data)
    return (result.token, result.home)
  }
  func interact(_ kind: String, group: String, token: String, request: String? = nil) async throws
    -> PetTimeline
  {
    var body = ["group": group, "kind": kind]
    body["request"] = request
    let data = try await send("interact", token: token, body: body)
    return try JSONDecoder().decode(PetTimeline.self, from: data)
  }
  func read(_ id: String, token: String) async throws -> PetTimeline {
    try await JSONDecoder().decode(
      PetTimeline.self, from: send("read", token: token, body: ["id": id]))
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
