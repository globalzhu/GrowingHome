import Foundation

enum ShareRoute {
    static var origin: URL {
        if let s=Bundle.main.object(forInfoDictionaryKey:"GHShareOrigin") as? String,let u=URL(string:s),u.scheme=="https",u.host != nil { return u }
        #if DEBUG
        return URL(string:"http://127.0.0.1:3000")!
        #else
        return URL(string:"https://growinghome.invalid")!
        #endif
    }
    static func token(from url:URL,origin:URL=Self.origin)->String?{
        guard let parts=URLComponents(url:url,resolvingAgainstBaseURL:false),parts.scheme==origin.scheme,parts.host?.lowercased()==origin.host?.lowercased(),parts.port==origin.port,
              parts.user==nil,parts.password==nil,parts.percentEncodedPath.range(of:"^/share/[A-Za-z0-9_-]{43}$",options:.regularExpression) != nil else{return nil}
        return String(parts.percentEncodedPath.dropFirst("/share/".count))
    }
    static func link(path:String)->URL? {
        guard let url=URL(string:path,relativeTo:origin)?.absoluteURL,token(from:url) != nil else{return nil};return url
    }
    static func post(id:String)->URL? {
        guard UUID(uuidString:id) != nil, id.utf8.count==36 else{return nil}
        return origin.appendingPathComponent("post").appendingPathComponent(id)
    }
    static func certificateLink(path:String)->URL? {
        guard path.range(of:"^/certificate/[A-Za-z0-9_-]{43}$",options:.regularExpression) != nil,
              path.utf8.count == "/certificate/".utf8.count+43 else{return nil}
        return URL(string:path,relativeTo:origin)?.absoluteURL
    }
}

// The token authorizes a single read-only public document. It never becomes
// a private album entry or a navigation path saved for a later session.
struct SharedReceiptLink: Identifiable {
    let id = UUID()
    private let token: String

    init?(url: URL, origin: URL = ShareRoute.origin) {
        guard let value = ShareRoute.token(from: url, origin: origin) else { return nil }
        token = value
    }

    func resolve(client: Client) async throws -> Receipt {
        let receipt: Receipt = try await client.request(.shared, id: token, authenticated: false)
        try Task.checkCancellation()
        guard receipt.isCompanionReceipt,
              receipt.isGroupObservation || receipt.media[receipt.kind == "video" ? "landscape" : "image"] != nil
        else { throw URLError(.cannotDecodeContentData) }
        return receipt
    }
}
