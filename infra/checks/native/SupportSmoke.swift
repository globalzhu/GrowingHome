import Foundation

@main
struct SupportSmoke {
    static func main() throws {
        var draft = SupportDraft()
        draft.text = "   \n "
        precondition(!draft.valid)
        draft.text = String(repeating:"🐾",count:751)
        precondition(!draft.valid)
        draft.text = String(repeating:"🐾",count:750)
        precondition(draft.valid)
        draft.text = "  missed meal  "
        let first = draft.submit(owner:"a",ticket:nil,category:"feeding",order:"abc")!
        precondition(first.body == "missed meal")
        precondition(first.request_id == draft.submit(owner:"a",ticket:nil,category:"feeding",order:"abc")?.request_id)
        precondition(first.request_id != draft.submit(owner:"a",ticket:nil,category:"feeding",order:"xyz")?.request_id)
        let reply = draft.submit(owner:"a",ticket:"ticket",category:nil,order:nil)!
        precondition(reply.request_id != draft.submit(owner:"b",ticket:"ticket",category:nil,order:nil)?.request_id)
        let request = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as! [String:String]
        precondition(Set(request.keys) == ["body","request_id"])
        precondition(HelpAddress(address:"example@domain.org",enabled:true).link?.scheme == "mailto")
        precondition(HelpAddress(address:"x@domain.org?bcc=x@y.org",enabled:true).link == nil)
        precondition(HelpAddress(address:"demo@growinghome.example",enabled:false).link == nil)
        let data = Data(#"{"id":"abc","category":"order","state":"resolved","order_id":"123","refunds":[{"id":"r","amount_minor":49,"state":"approved"}],"messages":[{"id":"m","author":"support","created_ms":1790000000000,"body":"Verified."}]}"#.utf8)
        let detail = try JSONDecoder().decode(TicketConversation.self,from:data)
        precondition(detail.refunds[0].amount_minor == 49 && detail.messages[0].author == "support")
        print("Swift support drafts, retry identity, contact links and refund conversation passed.")
    }
}
