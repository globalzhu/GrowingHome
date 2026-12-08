import Foundation
import Security

struct PetChannel: Decodable, Identifiable {
    let id, species, age: String
    let count, hearts, days: Int
    let following, loved, greeted: Bool
    let clip: String?
    var movie: URL? {
        guard let clip, clip.wholeMatch(of: #/[A-Za-z0-9_-]{1,80}\.mp4/#) != nil else { return nil }
        return URL(string: PetService.origin + "/app-clips/" + clip)
    }
}

struct PetTimeline: Decodable {
    let username, today: String
    let groups: [PetChannel]
    var signedIn: Bool { !username.isEmpty }
    var favorites: [PetChannel] { groups.filter(\.following) }
}

final class PetService: NSObject, URLSessionTaskDelegate {
    static let origin = "https://petgrowing.com"
    static let shared = PetService()
    private struct Login: Decodable { let token: String; let home: PetTimeline }
    private struct Problem: Decodable { let code: String }
    enum Issue: Error { case api(String) }

    private let transport: URLSession
    init(configuration: URLSessionConfiguration = .ephemeral) {
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        transport = URLSession(configuration: configuration)
        super.init()
    }
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    private func send(_ path: String, token: String? = nil, body: [String:String]? = nil) async throws -> Data {
        var request = URLRequest(url: URL(string: Self.origin + "/app/v1/" + path)!)
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            request.setValue(Self.origin, forHTTPHeaderField: "Origin")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await transport.data(for: request, delegate: self)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw Issue.api((try? JSONDecoder().decode(Problem.self, from: data))?.code ?? "UNAVAILABLE")
        }
        return data
    }
    func timeline(token: String?) async throws -> PetTimeline {
        try await JSONDecoder().decode(PetTimeline.self, from: send(token == nil ? "feed" : "home", token: token))
    }
    func signIn(register: Bool, username: String, password: String) async throws -> (String, PetTimeline) {
        let data = try await send(register ? "register" : "login", body:["username":username,"password":password])
        let result = try JSONDecoder().decode(Login.self, from: data)
        return (result.token, result.home)
    }
    func interact(_ kind: String, group: String, token: String) async throws -> PetTimeline {
        let data = try await send("interact", token: token, body: ["group":group,"kind":kind])
        return try JSONDecoder().decode(PetTimeline.self, from: data)
    }
    func logout(token: String) async throws { _ = try await send("logout", token: token, body: [:]) }
}

enum PetSession {
    private static var key: [String:Any] {
        [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:"com.petgrowing.ios",
         kSecAttrAccount as String:"companion-v1"]
    }
    static func load() -> String? {
        var q = key
        q[kSecReturnData as String] = true
        var output: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &output) == errSecSuccess,
              let data = output as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func save(_ token: String?) throws {
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw PetService.Issue.api("KEYCHAIN") }
        guard let token else { return }
        var q = key
        q[kSecValueData as String] = Data(token.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else { throw PetService.Issue.api("KEYCHAIN") }
    }
    static func removeOldCookie() {
        let jar = HTTPCookieStorage.shared
        for cookie in jar.cookies ?? [] where cookie.domain == "petgrowing.com" && cookie.name == "gh_staff" {
            jar.deleteCookie(cookie)
        }
    }
}
