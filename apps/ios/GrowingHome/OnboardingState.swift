import Foundation

/// A single device checkpoint. Credentials and media are never written to this value.
struct OnboardingState: Codable, Equatable {
    enum Step: Int, Codable, CaseIterable {
        case welcome = 1, species, room, email, code, details, adoption
    }
    struct Candidate {
        let id, species, health: String
        let available: Bool
    }
    static let storageKey = "gh.onboarding.free.v2"
    let owner: String
    private(set) var step: Step = .welcome
    private(set) var pet: String?
    private(set) var paused = false
    private(set) var completed = false
    private(set) var retryAfter: Date?
    private(set) var adoptionKey = UUID().uuidString

    init(owner: String) { self.owner = owner }

    static func recommendation(_ candidates: [Candidate], species: String) -> String? {
        candidates.filter { $0.health == "active" && $0.species == species }
            .sorted { ($0.available ? 0 : 1, $0.id) < ($1.available ? 0 : 1, $1.id) }.first?.id
    }

    static func restore(_ data: Data, owner: String, guest: Bool) -> Self? {
        guard !owner.isEmpty, var saved = try? JSONDecoder().decode(Self.self, from: data),
              saved.owner == owner, !saved.completed else { return nil }
        guard saved.step.rawValue < Step.room.rawValue || saved.pet?.isEmpty == false else { return nil }
        if !guest {
            guard saved.step == .adoption else { return nil }
            saved.step = .adoption
        } else if [.code, .details, .adoption].contains(saved.step) {
            saved.step = .email
        }
        return saved
    }

    func encoded() -> Data { (try? JSONEncoder().encode(self)) ?? Data() }

    mutating func start() { if step == .welcome { step = .species } }
    mutating func choose(_ id: String) {
        guard step == .species, !id.isEmpty else { return }
        pet = id
        step = .room
    }
    mutating func back() {
        switch step {
        case .species: step = .welcome
        case .room: step = .species
        case .email: step = .room
        case .code: step = .email
        case .details: step = .code
        default: break
        }
    }
    var canGoBack: Bool {
        [.species, .email, .code, .details].contains(step) || step == .room
    }

    mutating func registerToFollow() {
        guard step == .room, pet != nil else { return }
        step = .email
    }
    mutating func resumeCode() {
        if step == .email && retryAfter != nil { step = .code }
    }
    mutating func sentCode(at time: Date) {
        guard [.email, .code].contains(step) else { return }
        retryAfter = time.addingTimeInterval(60)
        step = .code
    }
    func cooldown(at time: Date) -> Int {
        max(0, Int(ceil(retryAfter?.timeIntervalSince(time) ?? 0)))
    }
    static func digits(_ text: String) -> String {
        String(text.compactMap { char -> Character? in
            guard let n = char.wholeNumberValue, (0...9).contains(n) else { return nil }
            return Character(String(n))
        }.prefix(6))
    }
    mutating func continueWithCode(_ value: String) {
        if step == .code && value.count == 6 && Self.digits(value) == value { step = .details }
    }
    mutating func registered(as uid: String) -> Bool {
        guard uid == owner, step == .details, pet != nil else { return false }
        step = .adoption
        return true
    }
    mutating func pause() { paused = true }
    mutating func resume() { paused = false }
    mutating func finish() { completed = true; paused = false }
}
