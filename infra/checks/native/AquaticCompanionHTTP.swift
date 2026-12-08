import Foundation

@main struct AquaticCompanionHTTP {
    static func main() async throws {
        let env = ProcessInfo.processInfo.environment
        let origin = URL(string:env["GH_CHECK_ORIGIN"]!)!
        func client(_ who: String) -> Client {
            Client(testOrigin:origin,testIdentity:Tokens(access_token:env[who]!,refresh_token:"unused",user_id:who,device_token:nil))
        }
        let member=client("member"),visitor=client("visitor"),other=client("other")
        let stage=env["GH_CHECK_STAGE"]!
        let room:Resident = try await member.request(.pet,id:"moss",authenticated:false)
        precondition(room.aquatic?.kind=="fish_group")
        if stage=="join" {
            let current = try await AquaticAPI.load(member,pet:"moss",owner:"member")
            let group=current.first { $0.kind=="fish_group" }!
            precondition(current.count==2 && current.contains{ $0.kind=="fish" })
            try await AquaticAPI.setFollow(member,subject:group.card,following:true,owner:"member")
            do {
                try await AquaticAPI.setFollow(visitor,subject:group.card,following:true,owner:"visitor")
                preconditionFailure("Unexpected guest subscription")
            } catch is APIError {}
            let list:MealSchedule = try await member.request(.watchMeals,id:"moss")
            let plan = list.items.first!
            precondition(plan.group_observation==true && plan.acceptsJoin)
            for who in [member,member,visitor] {
                let joined:PlannedMeal = try await who.request(.joinMeal,id:plan.id,body:payload())
                precondition(joined.joined && !joined.acceptsJoin && joined.receipt_id==nil)
            }
            return
        }
        let follows=try await AquaticAPI.load(member,pet:nil,owner:"member")
        let list:MealSchedule = try await member.request(.watchMeals,id:"moss")
        let plan = list.items.first { $0.joined }!
        precondition(plan.participants==2)
        let receipts:Items<Receipt> = try await member.request(.receipts)
        if stage=="pending" {
            precondition(plan.status=="unknown" && plan.receipt_id==nil && receipts.items.isEmpty)
            return
        }
        let receipt=receipts.items.first!
        precondition(plan.status=="group_observed" && plan.receipt_id==receipt.id && receipt.isGroupObservation)
        let hidden:Items<Receipt> = try await other.request(.receipts)
        precondition(hidden.items.isEmpty)
        if stage=="proof" {
            let week:CompanionWeek = try await member.request(.companionWeek,id:"moss")
            precondition(week.items.contains{ $0.kind=="receipt" && $0.media_kind=="group_observation" && !$0.hasMedia })
            let link:Shared = try await member.request(.share,body:payload(["receipt_id":receipt.id]))
            let shared = SharedReceiptLink(url:URL(string:link.path,relativeTo:origin)!.absoluteURL,origin:origin)!
            let publicCopy = try await shared.resolve(client:other)
            precondition(publicCopy.isGroupObservation && publicCopy.media.isEmpty && publicCopy.participants==2)
        } else if stage=="split" {
            let first=follows.first!
            precondition(first.canOpen && first.change=="split" && !first.choices[0].following && first.choices[0].pet=="clover")
            try await AquaticAPI.setFollow(member,subject:first.choices[0],following:true,owner:"member")
        } else if stage=="end" {
            precondition(!room.available && room.aquatic?.active==false)
            precondition(follows.contains{ $0.change=="ended" || ($0.change=="split" && !$0.canOpen) })
            precondition(follows.contains{ $0.pet=="clover" && $0.canOpen })
            let _:Empty=try await member.request(.revokeReceiptShare,id:receipt.id,owner:"member")
            let shared=SharedReceiptLink(url:URL(string:env["GH_CHECK_SHARE"]!,relativeTo:origin)!.absoluteURL,origin:origin)!
            do {
                _ = try await shared.resolve(client:other)
                preconditionFailure("Revoked observation was public")
            } catch let err as APIError { precondition(err.error.code=="NOT_FOUND") }
        } else { preconditionFailure("Unexpected stage") }
    }
}
