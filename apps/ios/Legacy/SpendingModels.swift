import Foundation

struct SpendingStatus: Decodable {
    let day, currency: String
    let spent_minor, reserved_minor, daily_reminder_minor: Int
    let daily_cap_minor: Int?
    let night_confirmation: Bool
    var remaining: Int? { daily_cap_minor.map { max(0, $0-spent_minor-reserved_minor) } }
}

struct PaymentIntent: Equatable {
    enum Kind: String { case feeding, retail, cart, visit, stay }
    let kind: Kind
    let id, owner: String
    let amount: Int

    // Request the short-lived confirmation only after the person chooses to
    // continue. Credentials stay in memory and belong to this account and bill.
    func confirmation(client: Client) async throws -> String {
        struct Confirmation: Decodable { let confirmation: String }
        let result: Confirmation = try await client.request(.confirmNightPayment,
            body:payload(["kind":kind.rawValue,"id":id,"amount_minor":amount]),owner:owner)
        try Task.checkCancellation()
        return result.confirmation
    }

    func body(client: Client, confirmed: Bool) async throws -> Data {
        if !confirmed { return try payload() }
        let proof = try await confirmation(client: client)
        return try payload(["confirmation":proof])
    }
}

struct SpendingDraft {
    var reminder: Int = 2000
    var cap: Int = 2000
    var limited = false
    var anonymous = false
    var valid: Bool { (0...1_000_000).contains(reminder) && (!limited || (0...1_000_000).contains(cap)) }

    static func parseUSD(_ input: String) -> Int? {
        let text=input.trimmingCharacters(in:.whitespacesAndNewlines)
        let parts=text.replacingOccurrences(of:",",with:".").split(separator:".",omittingEmptySubsequences:false)
        guard (1...2).contains(parts.count),
              parts.allSatisfy({ $0.allSatisfy { $0.isASCII && $0.isNumber } }),
              let dollars=Int(parts[0]), dollars<=10_000 else { return nil }
        let fraction=parts.count==2 ? String(parts[1]) : ""
        guard fraction.count<=2, let cents=Int((fraction+"00").prefix(2)) else { return nil }
        let total=dollars*100+cents
        return total<=1_000_000 ? total : nil
    }
    static func displayUSD(_ cents: Int) -> String { String(format:"%d.%02d",cents/100,cents%100) }

    init() {}
    init(status: SpendingStatus, anonymous: Bool) {
        reminder=status.daily_reminder_minor
        limited=status.daily_cap_minor != nil
        cap=status.daily_cap_minor ?? max(2000,reminder)
        self.anonymous=anonymous
    }

    func body() throws -> Data {
        guard valid else { throw CocoaError(.coderInvalidValue) }
        var fields: [String: Any] = ["daily_reminder_minor":reminder,"anonymous":anonymous]
        if limited { fields["daily_cap_minor"]=cap }
        else { fields["daily_cap_minor"]=NSNull() }
        return try payload(fields)
    }
}
