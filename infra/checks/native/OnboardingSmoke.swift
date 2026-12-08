import Foundation

@main struct OnboardingSmoke {
    static func main() throws {
        typealias Flow = OnboardingState
        let candidates: [Flow.Candidate] = [
            .init(id: "closed", species: "rabbit", health: "resting", available: true),
            .init(id: "offline", species: "rabbit", health: "active", available: false),
            .init(id: "clover", species: "rabbit", health: "active", available: true),
            .init(id: "pip", species: "dog", health: "active", available: true),
        ]
        precondition(Flow.Step.allCases.count == 7)
        precondition(Flow.recommendation(candidates, species: "rabbit") == "clover")
        precondition(Flow.recommendation(candidates, species: "cat") == nil)
        var flow = Flow(owner: "guest-A")
        flow.start()
        flow.choose("clover")
        flow.back()
        precondition(flow.step == .species)
        flow.choose("clover")
        flow.pause()
        let saved = flow.encoded()
        precondition(Flow.restore(saved, owner: "guest-B", guest: true) == nil)
        precondition(Flow.restore(saved, owner: "guest-A", guest: false) == nil)
        precondition(Flow.restore(Data("corrupt".utf8), owner: "guest-A", guest: true) == nil)
        flow = Flow.restore(saved, owner: "guest-A", guest: true)!
        precondition(flow.paused && flow.pet == "clover")
        flow.resume()
        flow.registerToFollow()
        precondition(flow.step == .email)
        flow.back()
        precondition(flow.step == .room)
        flow.registerToFollow()
        precondition(Flow.recommendation([candidates[1]], species: "rabbit") == "offline")
        let start = Date(timeIntervalSince1970: 1000)
        flow.sentCode(at: start)
        precondition(flow.cooldown(at: start.addingTimeInterval(59.5)) == 1)
        precondition(flow.cooldown(at: start.addingTimeInterval(60)) == 0)
        flow.continueWithCode("12345")
        precondition(flow.step == .code)
        let code = Flow.digits("GH １２-34 56!")
        precondition(code == "123456")
        flow.continueWithCode(code)
        precondition(flow.step == .details)
        let draft = flow.encoded()
        let fields = try JSONSerialization.jsonObject(with: draft) as! [String: Any]
        precondition(Set(fields.keys).isDisjoint(with: ["email", "password", "code", "nickname", "age", "terms"]))
        var interrupted = Flow.restore(draft, owner: flow.owner, guest: true)!
        interrupted.resumeCode()
        precondition(interrupted.step == .code && interrupted.cooldown(at: start) == 60)
        precondition(Flow.restore(draft, owner: flow.owner, guest: true)?.step == .email)
        precondition(!flow.registered(as: "another"))
        precondition(flow.registered(as: "guest-A"))
        let member = Flow.restore(flow.encoded(), owner: flow.owner, guest: false)!
        precondition(member.step == .adoption && member.pet == "clover" && member.adoptionKey == flow.adoptionKey)
        flow.finish()
        precondition(Flow.restore(flow.encoded(), owner: flow.owner, guest: false) == nil)
        print("Free guest onboarding, optional follow, UID retention, safe resume and OTP cooldown passed.")
    }
}
