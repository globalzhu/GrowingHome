import Foundation

@main struct GrowthSmoke {
    static func main() async throws {
        let decoder = JSONDecoder()
        let legacy = try decoder.decode(ProgressData.self, from: Data(#"{"days":8,"hearts":9,"today":["treat"]}"#.utf8))
        precondition(!legacy.readyToOpen && legacy.week.count == 7 && legacy.days == 8)
        let payload = """
        {"day":"2026-12-16","days":10,"hearts":12,"today":["pat"],"week":[true,false,true,false,false,false,false],
         "keeper_level":3,"chest_open":false,"quests":[
         {"id":"pat","count":15,"target":10,"claimed":true},
         {"id":"visit","count":1,"target":1,"claimed":true},
         {"id":"snapshot","count":1,"target":1,"claimed":true}],
         "bonds":[{"pet":"pip","active":true,"points":20,"level":2,"next_points":35},
         {"pet":"moss","active":false,"points":120,"level":10,"next_points":null}],
         "badges":["all_quests"],"rewards":[{"id":"example","kind":"sticker","value":"flower","hearts":0,"day":"2026-12-15","redeemed":false}]}
        """
        func read(_ text:String) throws -> ProgressData {
            try decoder.decode(ProgressData.self, from: Data(text.utf8))
        }
        let profile = try read(payload)
        precondition(profile.quests[0].displayedCount == 10 && profile.readyToOpen)
        precondition(profile.totalBond == 140 && profile.bonds.last?.active == false)
        precondition(profile.rewards.first?.kind == "sticker" && profile.rewards.first?.value == "flower")
        let sponsored = payload.replacingOccurrences(of:"sticker", with:"snack")
        let voucher = try read(sponsored)
        let spent = try read(sponsored.replacingOccurrences(of:"\"redeemed\":false", with:"\"redeemed\":true"))
        // Retired inventory stays readable as history, without a redeemable action.
        precondition(voucher.rewards.first?.redeemed == false && spent.rewards.first?.redeemed == true)
        let claimed = try read(payload.replacingOccurrences(of:"\"chest_open\":false",with:"\"chest_open\":true"))
        let waiting = try read(payload.replacingOccurrences(of:"\"claimed\":true",with:"\"claimed\":false"))
        let incomplete = try read(payload.replacingOccurrences(of:"\"count\":15",with:"\"count\":9"))
        precondition(!claimed.readyToOpen && !incomplete.readyToOpen && waiting.readyToOpen && waiting.quests[0].canClaim)
        let badSelection = try read(payload.replacingOccurrences(of:"snapshot",with:"visit"))
        precondition(!badSelection.readyToOpen)
        let instant = ISO8601DateFormatter().date(from:"2026-12-16T23:59:59Z")!
        precondition(GrowthClock.secondsUntilReset(instant) == 1 && GrowthClock.secondsUntilReset(instant.addingTimeInterval(1)) == 86400)
        let canceled = Task {
            try await GrowthClock.visit(delay: .seconds(30), start: {"invalidated"}, finish: {_ in fatalError("Canceled visit was counted")})
        }
        try await Task.sleep(for:.milliseconds(20))
        canceled.cancel()
        do {try await canceled.value; fatalError("Canceled visit did not throw")} catch is CancellationError {}
        try await GrowthClock.visit(delay:.milliseconds(5), start:{"signed"},finish:{precondition($0 == "signed")})
        print("Growth model, seven-day markers, retained bonds, reward gate, UTC rollover and canceled visit passed.")
    }
}
