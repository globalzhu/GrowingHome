import Foundation

enum StayDates {
    static let day: Int64 = 86_400_000

    // Handovers are scheduled in UTC. A local DST transition must never add
    // or remove a night, nor change the day sent to the service.
    static func options(now: Int64) -> [Int64] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let ten = (now / day) * day + 10 * 3_600_000
        return (1...90).compactMap { offset -> Int64? in
            let start = ten + Int64(offset) * day
            guard start >= now + day, start <= now + 90 * day else { return nil }
            let weekday = calendar.component(.weekday, from: date(start))
            return weekday == 6 || weekday == 7 ? start : nil
        }
    }

    static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }
    static func utcDay(_ ms: Int64) -> String {
        String(date(ms).ISO8601Format().prefix(10))
    }
}

struct StayFees: Decodable {
    let transport_minor, insurance_minor, food_minor, deposit_minor, total_minor: Int
}

struct StayCandidate: Decodable, Identifiable {
    let pet, name, species: String
    let eligible: Bool
    let reason: String?
    let eligible_ms: Int64
    let points, monthly_limit: Int
    var id: String { pet }
}

struct StayStatus: Decodable {
    let enabled, simulation, identity_checked: Bool
    let as_of_ms: Int64
    let agreement_version: String
    let one_night, two_nights: StayFees
    let items: [StayCandidate]

    func price(nights: Int) -> StayFees { nights == 1 ? one_night : two_nights }
}

struct StayHousehold: Codable, Equatable {
    var home = ""
    var other_pets = false
    var children = false
    var secure = false
    var separate = false
    var supervision = false

    var complete: Bool {
        ["apartment", "house", "other"].contains(home) && secure && separate && supervision
    }
}

struct StayDraft: Equatable {
    var start: Int64
    var nights = 1
    var household = StayHousehold()
    var address = ""
    var phone = ""
    var agreement = false

    private func valid(_ raw: String, limit: Int) -> Bool {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return !text.isEmpty && text.utf16.count <= limit && text.rangeOfCharacter(from: .controlCharacters) == nil
    }

    var complete: Bool {
        (1...2).contains(nights) && household.complete && valid(address, limit: 200) &&
            valid(phone, limit: 32) && agreement
    }

    func apply(client: Client, owner: String, pet: String, policy: StayStatus, requestID: String) async throws -> StayRecord {
        guard complete, policy.enabled, policy.simulation,
              policy.items.contains(where: { $0.pet == pet && $0.eligible }),
              StayDates.options(now: policy.as_of_ms).contains(start) else { throw CocoaError(.coderInvalidValue) }
        let price = policy.price(nights: nights).total_minor
        let questions = try JSONSerialization.jsonObject(with: JSONEncoder().encode(household))
        let data = try payload([
            "pet": pet, "start_day": StayDates.utcDay(start), "nights": nights,
            "agreement": agreement, "agreement_version": policy.agreement_version,
            "expected_total": price, "request_id": requestID, "questionnaire": questions,
            "address": address.trimmingCharacters(in: .whitespacesAndNewlines),
            "phone": phone.trimmingCharacters(in: .whitespacesAndNewlines)
        ])
        let record: StayRecord = try await client.request(.applyStay, body: data, key: requestID, owner: owner)
        guard record.pet == pet, record.starts_ms == start, record.nights == nights,
              record.fees.total_minor == price else { throw URLError(.badServerResponse) }
        return record
    }
}

struct StayCheckin: Decodable, Identifiable {
    let id, day, body: String
    let created_ms: Int64
    let has_photo: Bool

    func photo(client: Client, owner: String) async throws -> Data {
        struct Photo: Decodable { let image: String }
        let value: Photo = try await client.request(.stayPhoto, id: id, owner: owner)
        guard let bytes = Data(base64Encoded: value.image) else { throw URLError(.cannotDecodeContentData) }
        return bytes
    }
}

struct StayRecord: Decodable, Identifiable {
    let id, pet, name, state: String
    let created_ms: Int64
    let starts_ms, ends_ms, departure_ms, returned_ms, reviewed_ms: Int64?
    let nights: Int
    let fees: StayFees
    let paid_minor, refunded_minor: Int
    let agreement_version: String
    let accepted_ms: Int64?
    let questionnaire: StayHousehold?
    let household, video, accident, liability: Bool
    let reason, hotline: String?
    let collar: String
    let collar_ms: Int64?
    let overdue, missing_checkin: Bool
    let checkin_due_ms: Int64?
    let can_checkin, can_pay, can_cancel, can_depart, legacy: Bool
    let checkins: [StayCheckin]

    func intent(owner: String) -> PaymentIntent {
        PaymentIntent(kind: .stay, id: id, owner: owner, amount: fees.total_minor)
    }

    static func load(client: Client, owner: String, id: String) async throws -> StayRecord {
        let result: StayRecord = try await client.request(.getStay, id: id, owner: owner)
        guard result.id == id else { throw URLError(.badServerResponse) }
        return result
    }

    private func send(_ op: Operation, client: Client, owner: String, key: String, data: Data) async throws -> StayRecord {
        let value: StayRecord = try await client.request(op, id: id, body: data, key: key, owner: owner)
        guard value.id == id, value.pet == pet else { throw URLError(.badServerResponse) }
        return value
    }

    func pay(client: Client, owner: String, confirmed: Bool = false) async throws -> StayRecord {
        let proof = confirmed ? try await intent(owner: owner).confirmation(client: client) : nil
        try Task.checkCancellation()
        var fields: [String: Any] = ["expected_total": fees.total_minor]
        if let proof { fields["confirmation"] = proof }
        return try await send(.payStay, client: client, owner: owner, key: "stay-pay-" + id, data: payload(fields))
    }

    func cancel(client: Client, owner: String) async throws -> StayRecord {
        try await send(.cancelStay, client: client, owner: owner, key: "stay-cancel-" + id, data: payload())
    }

    func checkin(client: Client, owner: String, body: String, photo: Data, requestID: String) async throws -> StayRecord {
        let body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, body.utf16.count <= 600, !photo.isEmpty, photo.count <= 2_100_000
        else { throw CocoaError(.coderInvalidValue) }
        let data = try payload(["request_id": requestID, "body": body, "photo_base64": photo.base64EncodedString()])
        return try await send(.checkin, client: client, owner: owner, key: requestID, data: data)
    }
}
