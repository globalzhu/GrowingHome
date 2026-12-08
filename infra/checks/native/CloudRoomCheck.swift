import Foundation

private final class RoomFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.scheme == "https" && url.host == "petgrowing.com")
        if request.httpMethod == "POST" {
            precondition(request.value(forHTTPHeaderField: "Origin") == RoomAPI.origin)
            precondition(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        }
        let text: String
        let session = #"{"role":"admin","csrf":"sample","remaining_ms":604800000}"#
        switch url.path {
        case "/admin/v1/auth/session": text = session
        case "/admin/v1/auth/login":
            precondition(request.httpMethod == "POST")
            text = session
        case "/admin/v1/auth/logout":
            precondition(request.value(forHTTPHeaderField: "X-CSRF-Token") == "sample")
            text = #"{"ok":true}"#
        case "/admin/v1/kits":
            let kit = #"{"id":"x","unit":{"name":"一号","species":"龟","age":"成年","count":3,"purpose":"occupied","container":"tank","length":40,"width":30,"height":30},"parts":[],"needs":[],"advice":[],"blocks":["检查空间"],"phase":"draft","issued":[],"pending":[]}"#
            text = "{\"items\":[" + kit + "," + kit.replacingOccurrences(of: "occupied", with: "bench") + "]}"
        case "/admin/v1/equipment":
            text = #"{"plans":[{"id":"p","name":"线材"}],"summary":{"in_transit":2},"orders":[{"id":"c","plan_id":"p","in_transit":1}],"assets":[{"id":"tank","model":"缸","state":"received"},{"id":"a","model":"探头","state":"received","inventory":{"condition":"unchecked","in_stock":false,"treatment":"linear36","start_day":null}},{"id":"b","model":"旧灯","state":"returned"}]}"#
        default: fatalError("Unexpected endpoint")
        }
        let response = HTTPURLResponse(url: url, statusCode: url.path.hasSuffix("session") && request.value(forHTTPHeaderField: "X-Fixture") == "expired" ? 401 : 200,
                                       httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(text.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@main struct CloudRoomCheck {
    static func main() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RoomFixture.self]
        configuration.httpAdditionalHeaders = ["X-Fixture":"expired"]
        let expired = RoomAPI(configuration: configuration)
        do { _ = try await expired.session(); fatalError("Expected signed out") }
        catch RoomAPI.Failure.signedOut {}
        configuration.httpAdditionalHeaders = [:]
        let api = RoomAPI(configuration: configuration)
        let login = try await api.session(password: "fixture")
        precondition(login.remaining_ms == 604800000)
        let restored = try await api.session()
        precondition(login.csrf == restored.csrf)
        let room = try await api.snapshot()
        precondition(room.kits.count == 3 && room.kits.items.count == 2)
        precondition(room.stock.stored.map(\.id) == ["tank"])
        precondition(room.stock.current.count == 2 && room.stock.summary.in_transit == 2)
        precondition(room.stock.name(room.stock.incoming[0].plan_id) == "线材")
        try await api.logout(login.csrf)
        print("PASS: authentication, occupied units, inventory, incoming orders and CSRF logout")
    }
}
