import Foundation

private final class FeedFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.host == "petgrowing.com" && url.scheme == "https")
        precondition(request.value(forHTTPHeaderField:"Cookie") == nil)
        let home = #"{"username":"test","today":"2026-12-08","groups":[{"id":"one","species":"猫","age":"成年","count":1,"hearts":1,"days":3,"following":true,"loved":true,"greeted":false,"clip":"a.mp4"},{"id":"two","species":"鱼","age":"成年","count":2,"hearts":0,"days":0,"following":false,"loved":false,"greeted":false,"clip":"../private.mp4"}]}"#
        var payload = home
        switch url.path {
        case "/app/v1/feed":
            precondition(request.value(forHTTPHeaderField:"Authorization") == nil)
            payload = #"{"username":"","today":"2026-12-08","groups":[]}"#
        case "/app/v1/register","/app/v1/login":
            precondition(request.httpMethod == "POST")
            precondition(request.value(forHTTPHeaderField:"Origin") == PetService.origin)
            payload = "{\"token\":\"sample\",\"home\":" + home + "}"
        case "/app/v1/home", "/app/v1/interact", "/app/v1/logout":
            precondition(request.value(forHTTPHeaderField:"Authorization") == "Bearer sample")
        default: fatalError("Unexpected request")
        }
        let response = HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:nil)!
        client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:Data(payload.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
@main struct PetFeedCheck {
    static func main() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FeedFixture.self]
        let service = PetService(configuration:config)
        let preview = try await service.timeline(token:nil)
        precondition(!preview.signedIn)
        for register in [true,false] {
            let (token,home) = try await service.signIn(register:register,username:"test",password:"fixture123")
            precondition(home.signedIn && home.groups.count == 2 && home.favorites.map(\.id) == ["one"])
            precondition(home.groups[0].movie?.absoluteString == "https://petgrowing.com/app-clips/a.mp4")
            precondition(home.groups[1].movie == nil)
            _ = try await service.timeline(token:token)
            _ = try await service.interact("heart",group:"one",token:token)
            try await service.logout(token:token)
        }
        print("PASS: preview, registration, login, multiple channels, safe clip paths, interaction and logout")
    }
}
