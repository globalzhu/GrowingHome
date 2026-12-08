import Foundation

struct HelpAddress: Decodable {
    let address: String
    let enabled: Bool
    var link: URL? {
        guard enabled, address.range(of: #"^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$"#, options: .regularExpression) != nil else { return nil }
        return URL(string: "mailto:" + address)
    }
}
struct TicketRetailLine: Decodable, Identifiable {
    let id, name, state, refund_state: String
    let qty, amount_minor, refunded_minor: Int
    let cart_id: String?
}
struct TicketSummary: Decodable, Identifiable {
    let id, category, state: String
    let order_id: String?
    let retail_id: String?
    let retail: TicketRetailLine?
    let updated_ms: Int64
}
struct TicketPage: Decodable {
    let items: [TicketSummary]
    let next_cursor: String?
}
struct TicketConversation: Decodable {
    struct Entry: Decodable, Identifiable {
        let id, author, body: String
        let created_ms: Int64
    }
    struct Review: Decodable, Identifiable {
        let id, state: String
        let amount_minor: Int
        let created_ms, reviewed_ms: Int64?
    }
    let id, category, state: String
    let order_id: String?
    let retail_id: String?
    let retail: TicketRetailLine?
    let messages: [Entry]
    let refunds: [Review]
}
/// Keep retries stable until text, order, or recipient changes. Drafts live in memory only.
struct SupportDraft {
    struct Submission: Encodable {
        let request_id, body: String
        let order_id, category, retail_id: String?
    }
    var text = ""
    private var previous: Submission?
    private var recipient: String?
    var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    var valid: Bool { !trimmed.isEmpty && trimmed.utf16.count <= 1500 && !text.utf8.contains(0) }
    mutating func submit(owner: String, ticket: String?, category: String?, order: String?, retail: String? = nil) -> Submission? {
        guard !owner.isEmpty, valid, (ticket == nil) != (category == nil) else { return nil }
        if let retail {
            guard category == "order", order == nil, !retail.isEmpty else { return nil }
        }
        let destination = owner + "/" + (ticket ?? "")
        if let previous, destination == recipient, previous.body == trimmed,
           previous.order_id == order, previous.category == category, previous.retail_id == retail { return previous }
        let data = Submission(request_id: UUID().uuidString, body: trimmed, order_id: order, category: category, retail_id: retail)
        previous = data
        recipient = destination
        return data
    }
}
