import Foundation

struct VisitSlot: Decodable, Identifiable {
    let id, site_id, site_name, guide: String
    let starts_ms, ends_ms, public_ms: Int64
    let capacity, remaining, price_minor: Int
    let cancelled, priority_only, bookable: Bool

    var start: Date { Date(timeIntervalSince1970: Double(starts_ms) / 1000) }
    var end: Date { Date(timeIntervalSince1970: Double(ends_ms) / 1000) }
    var opens: Date { Date(timeIntervalSince1970: Double(public_ms) / 1000) }
    var admission: Date { start.addingTimeInterval(-15 * 60) }
}

struct VisitSchedule: Decodable {
    let enabled, guardian, keeper_priority: Bool
    let items: [VisitSlot]
}

struct VisitTicket: Decodable, Identifiable {
    let id, state: String
    let slot: VisitSlot
    let booked_ms: Int64
    let redeemed_ms, cancelled_ms: Int64?
    let code: String?
    let can_cancel: Bool
    let refunded_minor: Int

    var admissionCode: String? {
        guard state == "approved", !slot.cancelled, let code,
              code.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil else { return nil }
        return code
    }

    func cancel(client: Client, owner: String) async throws -> VisitTicket {
        let result: VisitTicket = try await client.request(.cancelVisit, id: id, body: payload(),
            key: "visit-cancel-" + id, owner: owner)
        guard result.id == id, result.slot.id == slot.id else { throw URLError(.badServerResponse) }
        return result
    }
}

struct VisitWallet: Decodable {
    let enabled: Bool
    var items: [VisitTicket]

    func active(for slotID: String) -> VisitTicket? {
        items.first { $0.slot.id == slotID && $0.state == "approved" }
    }
}

// The same request ID survives a lost response and a night-confirmation round
// trip. No confirmation token or admission code is persisted on the device.
struct VisitAttempt {
    let intent: PaymentIntent
    let requestID: String

    init(owner: String, slot: VisitSlot, requestID: String = UUID().uuidString) {
        self.intent = PaymentIntent(kind: .visit, id: slot.id, owner: owner, amount: slot.price_minor)
        self.requestID = requestID
    }

    func book(client: Client, confirmed: Bool = false) async throws -> VisitTicket {
        let proof = confirmed && intent.amount > 0 ? try await intent.confirmation(client: client) : nil
        try Task.checkCancellation()
        var fields: [String: Any] = [
            "slot_id": intent.id, "request_id": requestID,
            "expected_price": intent.amount, "rules_accepted": true,
        ]
        if let proof { fields["confirmation"] = proof }
        let result: VisitTicket = try await client.request(.bookVisit, body: payload(fields),
            key: requestID, owner: intent.owner)
        guard result.slot.id == intent.id, result.slot.price_minor == intent.amount else {
            throw URLError(.badServerResponse)
        }
        return result
    }
}
