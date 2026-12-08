import Foundation

struct AquaticSubject: Decodable, Identifiable {
    struct Choice: Decodable, Identifiable {
        let id, kind, pet: String
        let active, following: Bool
    }
    let id, kind, pet: String
    let following, active: Bool
    let change: String?
    let choices: [Choice]

    var card: Choice { .init(id: id, kind: kind, pet: pet, active: active, following: following) }
    var canOpen: Bool { following && active }
}

enum AquaticAPI {
    static func load(_ client: Client, pet: String?, owner: String) async throws -> [AquaticSubject] {
        let list: Items<AquaticSubject> = try await client.request(pet == nil ? .aquaticFollows : .aquaticSubjects,
            id: pet ?? "", owner: owner)
        return list.items
    }
    static func setFollow(_ client: Client, subject: AquaticSubject.Choice, following: Bool, owner: String) async throws {
        guard !following || subject.active else { throw URLError(.resourceUnavailable) }
        let _: Empty = try await client.request(.setAquaticFollow, id: subject.id,
            body: payload(["pet": subject.pet, "following": following]), owner: owner)
    }
}
