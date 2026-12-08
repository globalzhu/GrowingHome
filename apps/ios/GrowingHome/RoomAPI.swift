import Foundation

struct RoomKits: Decodable {
    struct Kit: Decodable, Identifiable {
        struct Unit: Decodable {
            let name, species, age, purpose, container: String
            let count: Int
            let length, width, height: Double
        }
        struct Part: Decodable { let asset: String }
        struct Need: Decodable { let plan: String; let qty: Int }
        let id, phase: String
        let unit: Unit
        let parts: [Part]
        let needs: [Need]
        let pending, issued, advice, blocks: [String]
        var phaseName: String {
            ["draft":"待确认", "issued":"已下发", "paused":"已暂停", "active":"已启用"][phase] ?? phase
        }
    }
    let items: [Kit]
    var count: Int {
        items.filter { $0.unit.purpose == "occupied" }.reduce(0) { $0 + $1.unit.count }
    }
}

struct RoomStock: Decodable {
    struct Plan: Decodable { let id, name: String }
    struct Asset: Decodable, Identifiable {
        struct Policy: Decodable {
            let in_stock: Bool?
            let condition, treatment: String
            let start_day: String?
        }
        let id, model, state: String
        let inventory: Policy?
        let paid_minor: Int?
        var inStock: Bool { inventory?.in_stock != false }
        var condition: String {
            switch inventory?.condition {
            case "normal": return "正常"
            case "fault": return "异常"
            default: return "待检测"
            }
        }
    }
    struct Order: Decodable, Identifiable { let id, plan_id: String; let in_transit: Int }
    struct Summary: Decodable { let in_transit: Int }
    let summary: Summary
    let plans: [Plan]
    let assets: [Asset]
    let orders: [Order]
    var current: [Asset] { assets.filter { !["retired","returned"].contains($0.state) } }
    var stored: [Asset] { current.filter(\.inStock) }
    var incoming: [Order] { orders.filter { $0.in_transit > 0 } }
    func name(_ plan: String) -> String { plans.first { $0.id == plan }?.name ?? plan }
}

struct RoomSnapshot {
    let kits: RoomKits
    let stock: RoomStock
    let fetched = Date()
}

final class RoomAPI: NSObject, URLSessionTaskDelegate {
    static let origin = "https://petgrowing.com"
    static let base = URL(string: origin + "/admin/v1/")!
    static let shared = RoomAPI()
    struct Session: Decodable { let role, csrf: String; let remaining_ms: Int }
    enum Failure: Error { case signedOut, invalid, unavailable, limited }
    private let transport: URLSession
    init(configuration: URLSessionConfiguration = .default) {
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 18
        transport = URLSession(configuration: configuration)
        super.init()
    }
    // Never replay a password or CSRF header across a redirect.
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    private func send(_ path: String, body: [String:String]? = nil, csrf: String? = nil) async throws -> Data {
        var request = URLRequest(url: Self.base.appendingPathComponent(path))
        request.mainDocumentURL = Self.base
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpMethod = "POST"
            request.httpBody = try JSONEncoder().encode(body)
            request.setValue(Self.origin, forHTTPHeaderField: "Origin")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(csrf, forHTTPHeaderField: "X-CSRF-Token")
        }
        let (data, response) = try await transport.data(for: request, delegate: self)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: return data
        case 401: throw path == "auth/login" ? Failure.invalid : Failure.signedOut
        case 429: throw Failure.limited
        default: throw Failure.unavailable
        }
    }
    func session(password: String? = nil) async throws -> Session {
        let data = try await send(password == nil ? "auth/session" : "auth/login",
                                  body: password.map { ["role":"admin", "password":$0] })
        let session = try JSONDecoder().decode(Session.self, from: data)
        guard session.role == "admin", session.remaining_ms > 0 else { throw Failure.signedOut }
        return session
    }
    func snapshot() async throws -> RoomSnapshot {
        async let kits = send("kits")
        async let stock = send("equipment")
        return try await RoomSnapshot(kits: JSONDecoder().decode(RoomKits.self, from: kits),
                                      stock: JSONDecoder().decode(RoomStock.self, from: stock))
    }
    func logout(_ csrf: String) async throws {
        defer {
            let store = transport.configuration.httpCookieStorage
            store?.cookies(for: Self.base)?.filter { $0.name == "gh_staff" }.forEach { store?.deleteCookie($0) }
        }
        _ = try await send("auth/logout", body: [:], csrf: csrf)
    }
}
