import Foundation

@main struct CompanionMealsHTTP {
    static func main() async throws {
        let env = ProcessInfo.processInfo.environment
        let origin = URL(string: env["GH_CHECK_ORIGIN"]!)!
        let slot = env["GH_CHECK_SLOT"]!
        func client(_ id: String) -> Client {
            Client(testOrigin: origin, testIdentity: Tokens(access_token: env[id]!, refresh_token: "unused", user_id: id, device_token: nil))
        }
        let guest = client("visitor"), member = client("member"), stranger = client("other")
        func read(_ client: Client, _ owner: String) async throws -> MealSchedule {
            let schedule: MealSchedule = try await client.request(.watchMeals, id: "moss", owner: owner)
            precondition(schedule.simulation && schedule.pet == "moss")
            return schedule
        }
        @Sendable func join(_ client: Client, _ owner: String) async throws -> PlannedMeal {
            try await client.request(.joinMeal, id: slot, body: payload(), owner: owner)
        }
        var schedule = try await read(guest, "visitor")
        let meal = schedule.items.first { $0.id == slot }!
        let stage = env["GH_CHECK_STAGE"]!
        if stage == "illustration" || stage == "revoked" {
            let url = URL(string:env["GH_CHECK_SHARE"]!, relativeTo:origin)!.absoluteURL
            let route = SharedReceiptLink(url:url, origin:origin)!
            if stage == "illustration" {
                let shared = try await route.resolve(client:stranger)
                precondition(shared.id == meal.receipt_id && shared.participants == 2)
                precondition(shared.kind == "snapshot" && shared.media["image"]?.lastPathComponent == "poster-moss.png")
                precondition(shared.media["landscape"] == nil && shared.media["portrait"] == nil)
            } else {
                do {
                    _ = try await route.resolve(client:stranger)
                    preconditionFailure("revoked public receipt remained accessible")
                } catch let error as APIError { precondition(error.error.code == "NOT_FOUND") }
            }
        } else if stage == "join" {
            precondition(meal.acceptsJoin && !meal.joined && meal.participants == 0)
            async let a = join(guest, "visitor")
            async let b = join(member, "member")
            async let retry = join(guest, "visitor")
            for item in try await [a,b,retry] {
                precondition(item.joined && !item.acceptsJoin && item.receipt_id == nil)
            }
            let confirmed = try await join(guest, "visitor")
            precondition(confirmed.participants == 2 && !schedule.apply(confirmed, for: "stale"))
            precondition(schedule.apply(confirmed, for: slot))
            do {
                _ = try await join(guest, "member")
                preconditionFailure("cross-account join")
            } catch is CancellationError {}
            for retired in ["shop.paid","stay.approved","order.paid","spending.reminder","visit.booked","wish.opened","subscription.ended","refund"] {
                precondition(!companionNotice(retired))
            }
            precondition(companionNotice("resident.appeared") && companionNotice("receipt.ready"))
            for path in ["/checkout", "/orders/old", "/shop", "/stay", "/share/checkout"] {
                precondition(ShareRoute.token(from:URL(string:path,relativeTo:origin)!.absoluteURL,origin:origin) == nil)
            }
        } else if stage == "paused" {
            precondition(meal.status == "paused" && !meal.acceptsJoin)
            do {
                _ = try await join(stranger, "other")
                preconditionFailure("joined a paused plan")
            } catch let error as APIError { precondition(error.error.code == "MEAL_OBSERVE_ONLY") }
        } else {
            precondition(meal.status == stage && meal.joined && !meal.acceptsJoin)
            precondition(meal.receipt_id != nil && meal.participants == 2)
            let link: Shared = try await member.request(.share, body: payload(["receipt_id":meal.receipt_id!]), owner: "member")
            let route = SharedReceiptLink(url: URL(string:link.path,relativeTo:origin)!.absoluteURL,origin:origin)!
            let shared = try await route.resolve(client:stranger)
            precondition(shared.id == meal.receipt_id && shared.participants == 2 && shared.isCompanionReceipt)
            precondition(shared.sponsors.isEmpty && shared.messages?.isEmpty != false)
            // The unrelated account can view the link but still has no album entitlement.
            let week: CompanionWeek = try await member.request(.companionWeek, id: "moss", owner: "member")
            precondition(week.simulation && week.pet == "moss")
            let citations = week.summary.flatMap { week.citations(for:$0) }
            precondition(citations.map(\.id).sorted() == week.items.map(\.id).sorted())
            let mine = citations.first { $0.kind == "witness" }!
            guard case .meal(_,let plan) = try await WeekSource.read(mine,pet:"moss",owner:"member",client:member) else {
                preconditionFailure("meal source missing")
            }
            precondition(plan.id == slot && plan.joined)
            let denied = try await WeekSource.read(mine,pet:"moss",owner:"other",client:stranger)
            precondition(denied == nil)
            precondition(week.items.contains { $0.kind == "witness" && $0.source_id == slot && $0.outcome == stage })
            precondition(week.items.contains { $0.kind == "receipt" && $0.source_id == meal.receipt_id && $0.hasMedia && $0.origin == "simulation" })
            let otherWeek: CompanionWeek = try await stranger.request(.companionWeek, id: "moss", owner: "other")
            precondition(otherWeek.items.allSatisfy { $0.kind != "witness" && $0.kind != "receipt" })
            for (who, connection) in [("visitor", guest), ("member", member), ("other", stranger)] {
                let view = try await read(connection, who)
                let row = view.items.first { $0.id == slot }!
                let receipts: Items<Receipt> = try await connection.request(.receipts, owner: who)
                if who == "other" {
                    precondition(receipts.items.isEmpty && row.receipt_id == nil && !row.joined)
                } else {
                    precondition(receipts.items.count == 1 && receipts.items[0].id == meal.receipt_id)
                    precondition(receipts.items[0].pet == "moss" && row.receipt_id == meal.receipt_id)
                }
            }
        }
        print("Swift companion HTTP passed · " + stage)
    }
}
