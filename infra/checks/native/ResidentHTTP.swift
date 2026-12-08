import Foundation

@main
struct ResidentHTTP {
    static func main() async throws {
        let env = ProcessInfo.processInfo.environment
        let token = Tokens(access_token:"unused", refresh_token:"unused", user_id:"test", device_token:nil)
        let client = Client(testOrigin:URL(string:env["GH_CHECK_ORIGIN"]!)!, testIdentity:token)
        let page: Items<DirectoryEntry> = try await client.request(.pets,authenticated:false)
        let row = page.items.first { $0.id == "pip" }!
        let detail: ResidentRecord = try await client.request(.pet,id:row.id,authenticated:false)
        precondition(row.pet == detail.pet && detail.facts.age_estimated && detail.facts.age_months == 24)
        precondition(detail.facts.arrival == "2025-01-01" && detail.facts.sex == "female")
        precondition(row.matches(search:" MiXeD ",zone:"garden",status:row.state,tag:"Friendly"))
        precondition(!row.matches(search:"",zone:"wetland",status:"",tag:""))
        if env["GH_CHECK_STAGE"] == "home" {
            precondition(detail.health.count == 1 && detail.health.first?.grams == 6500)
            precondition(detail.health.first?.day == "2026-12-12" && detail.health.first?.public_summary == "recorded")
        } else {
            precondition(detail.welfare.return_ms == Int64(env["GH_CHECK_NOW"]!)! + 86400000)
            precondition(row.state == "away" && detail.health.isEmpty && detail.welfare.public_note == "See you soon.")
        }
    }
}
