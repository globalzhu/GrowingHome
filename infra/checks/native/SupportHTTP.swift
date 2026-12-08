import Foundation

@main
struct SupportHTTP {
    static func main() async throws {
        let env = ProcessInfo.processInfo.environment
        let token = Tokens(access_token:env["GH_CHECK_TOKEN"]!, refresh_token:"unused", user_id:"member", device_token:nil)
        let client = Client(testOrigin:URL(string:env["GH_CHECK_ORIGIN"]!)!, testIdentity:token)
        let owner = token.user_id
        if let id = env["GH_CHECK_TICKET"] {
            let notices: Items<Note> = try await client.request(.notices,owner:owner)
            precondition(notices.items.contains { $0.ref == id && $0.kind == "ticket.updated" && $0.category == "transaction" })
            let updated: TicketConversation = try await client.request(.ticketDetail,id:id,owner:owner)
            precondition(updated.messages.count == 2 && updated.messages.last?.body == "Checked.")
            precondition(updated.refunds.first?.amount_minor == 50 && updated.refunds.first?.state == "approved")
            var reply = SupportDraft()
            reply.text = "Follow-up"
            let data = try JSONEncoder().encode(reply.submit(owner:owner,ticket:id,category:nil,order:nil)!)
            for _ in 0..<2 {
                let result: TicketConversation = try await client.request(.ticketReply,id:id,body:data,owner:owner)
                precondition(result.messages.count == 3 && result.state == "open")
            }
            let order: Order = try await client.request(.order,id:"meal",owner:owner)
            precondition(order.refunded_minor == 50 && order.state == "served")
            let page: TicketPage = try await client.request(.myTickets,owner:owner)
            precondition(page.items.count == 1 && page.items.first?.id == id)
            print("Swift client read a partial refund and a support message, reopened once and preserved the served order.")
        } else {
            let _: HelpAddress = try await client.request(.helpContact, authenticated:false)
            let orders: Items<Order> = try await client.request(.orders,owner:owner)
            precondition(orders.items.count == 1 && orders.items[0].id == "meal")
            var draft = SupportDraft()
            draft.text = "Please check this meal."
            let data = try JSONEncoder().encode(draft.submit(owner:owner,ticket:nil,category:"feeding",order:"meal")!)
            do {
                let _: TicketSummary = try await client.request(.createTicket,body:data,owner:"previous")
                fatalError("wrong-account request accepted")
            } catch is CancellationError {}
            let first: TicketSummary = try await client.request(.createTicket,body:data,owner:owner)
            let retry: TicketSummary = try await client.request(.createTicket,body:data,owner:owner)
            precondition(first.id == retry.id && retry.order_id == "meal")
            print(first.id)
        }
    }
}
