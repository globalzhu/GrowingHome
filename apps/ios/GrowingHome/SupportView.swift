import SwiftUI

func supportText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Support", comment: "")
}
private func supportDate(_ ms: Int64) -> String {
    Date(timeIntervalSince1970: Double(ms)/1000).formatted(date: .abbreviated, time: .shortened)
}
private func supportAmount(_ minor: Int) -> String {
    (Double(minor) / 100).formatted(.currency(code: "USD"))
}
private func issue(_ error: Error) -> String {
    if let err = error as? APIError {
        switch err.error.code {
        case "DELETION_PENDING": return supportText("closing")
        case "LOGIN_REQUIRED", "SESSION_EXPIRED", "MEMBER_REQUIRED": return String(localized:"signInAgain")
        case "NOT_FOUND": return supportText("missing")
        case "REQUEST_CONFLICT": return supportText("conflict")
        default: break
        }
    }
    return supportText("failed")
}

struct SupportHome: View {
    let owner: String?
    @Environment(Park.self) private var park
    @State private var tickets: [TicketSummary] = []
    @State private var contact: HelpAddress?
    @State private var next: String?
    @State private var failure: String?
    @State private var busy = false
    @State private var version = UUID()
    private var active: Bool { owner != nil && owner == park.profile?.id && park.profile?.guest == false }

    var body: some View {
        List {
            Section(supportText("faq")) {
                ForEach(["feeding", "report"], id: \.self) { topic in
                    DisclosureGroup(supportText("q." + topic)) {
                        Text(supportText("a." + topic)).foregroundStyle(.secondary)
                    }
                }
            }
            if let owner, active {
                Section(supportText("contact")) {
                    ForEach(["other", "report", "welfare"], id: \.self) { item in
                        NavigationLink(supportText("new." + item)) {
                            NewTicket(owner: owner, category: item)
                        }
                    }
                }
                Section(supportText("history")) {
                    if tickets.isEmpty && !busy && failure == nil { Text(supportText("empty")) }
                    ForEach(tickets) { ticket in
                        NavigationLink {
                            TicketThread(owner:owner,ticketID:ticket.id)
                        } label: {
                            VStack(alignment:.leading, spacing:5) {
                                if let item = ticket.retail, item.id == ticket.retail_id {
                                    Text(verbatim: item.name + " × " + String(item.qty)).bold()
                                    Text(supportText("retail.title") + " · " + supportAmount(item.amount_minor))
                                        .font(.footnote).foregroundStyle(.secondary)
                                } else { Text(supportText(ticket.category)).bold() }
                                Text(supportText(ticket.state) + " · " + supportDate(ticket.updated_ms)).font(.footnote)
                                Text(verbatim:String(ticket.id.prefix(8))).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let next { Button(supportText("more")) { Task { await load(cursor:next) } }.disabled(busy) }
                }
            } else { Text(supportText("signin")) }
            Section(supportText("welfare")) {
                Text(supportText("welfareInfo"))
                if let contact {
                    if let url = contact.link { Link(contact.address, destination:url) }
                    else { Text(verbatim:contact.address); Text(supportText("demo")).font(.footnote).foregroundStyle(.secondary) }
                }
            }
            if busy { ProgressView() }
            if let failure {
                Text(failure)
                Button("retry") { Task { await load() } }.disabled(busy)
            }
        }
        .navigationTitle(supportText("help"))
        .task { await load() }.refreshable { await load() }
        .onChange(of:park.profile?.id) { _,_ in
            version = UUID(); tickets = []; next = nil; busy = false
        }
    }
    private func load(cursor: String? = nil) async {
        let key = UUID()
        version = key; busy = true; failure = nil
        defer { if version == key { busy = false } }
        if cursor == nil {
            do {
                let address: HelpAddress = try await park.client.request(.helpContact,authenticated:false)
                guard version == key, !Task.isCancelled else { return }
                contact = address
            } catch { if version == key { failure = issue(error) } }
        }
        guard let owner, active, version == key else { return }
        do {
            let page: TicketPage = try await park.client.request(.myTickets,
                query: cursor.map { [URLQueryItem(name:"cursor",value:$0)] } ?? [], owner:owner)
            guard active, version == key, !Task.isCancelled else { return }
            var seen = Set((cursor == nil ? [] : tickets).map(\.id))
            tickets = (cursor == nil ? [] : tickets) + page.items.filter { seen.insert($0.id).inserted }
            next = page.next_cursor
        } catch { if active, version == key, !Task.isCancelled { failure = issue(error) } }
    }
}

private struct RetailTicketInfo: View {
    let item: TicketRetailLine

    var body: some View {
        Section(supportText("retail.title")) {
            Text(verbatim: item.name + " × " + String(item.qty)).bold()
            LabeledContent(supportText("retail.state"), value: supportText("retail.state." + item.state))
            LabeledContent(supportText("retail.amount"), value: supportAmount(item.amount_minor))
            LabeledContent(supportText("retail.refund"), value: supportText("retail.refund." + item.refund_state))
            if item.refunded_minor > 0 {
                LabeledContent(supportText("refunded"), value: supportAmount(item.refunded_minor))
            }
            reference("retail.line", item.id)
            if let cart = item.cart_id { reference("retail.cart", cart) }
        }
    }
    private func reference(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(supportText(label)).font(.caption).foregroundStyle(.secondary)
            Text(verbatim: value).font(.footnote.monospaced()).textSelection(.enabled)
        }
    }
}

private struct Composer: View {
    @Binding var draft: SupportDraft
    let title: String
    let busy: Bool
    let send: () -> Void
    var body: some View {
        Section {
            TextField(supportText("prompt"), text:$draft.text, axis:.vertical).lineLimit(4...12).disabled(busy)
            Text("\(draft.trimmed.utf16.count) / 1500").font(.caption).foregroundStyle(.secondary)
            Button(title,action:send).disabled(busy || !draft.valid)
            if busy { ProgressView() }
        } footer: { Text(supportText("privacy")) }
    }
}

private struct NewTicket: View {
    let owner, category: String
    @Environment(Park.self) private var park
    @State private var draft = SupportDraft()
    @State private var created: String?
    @State private var failure: String?
    @State private var busy = false
    var body: some View {
        if park.profile?.id != owner || park.profile?.guest != false { Text("signInAgain") }
        else if let created { TicketThread(owner:owner,ticketID:created) }
        else {
            Form {
                Text(supportText("hint." + category))
                Composer(draft:$draft,title:supportText("submit"),busy:busy) { Task { await submit() } }
                if let failure { Text(failure) }
            }.navigationTitle(supportText(category))
        }
    }
    private func submit() async {
        guard !busy, created == nil, park.profile?.id == owner, park.profile?.guest == false,
              let message = draft.submit(owner:owner,ticket:nil,category:category,order:nil) else { return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            let response: TicketSummary = try await park.client.request(.createTicket,body:JSONEncoder().encode(message),owner:owner)
            guard park.profile?.id == owner, !Task.isCancelled else { return }
            guard response.retail_id == nil, response.order_id == nil else {
                failure = supportText("conflict")
                return
            }
            draft = SupportDraft(); created = response.id
        } catch { failure = issue(error) }
    }
}

struct TicketThread: View {
    let owner, ticketID: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var detail: TicketConversation?
    @State private var draft = SupportDraft()
    @State private var busy = false
    @State private var failure: String?
    var body: some View {
        Form {
            if park.profile?.id != owner || park.profile?.guest != false { Text("signInAgain") }
            else {
                if let detail {
                    Section(supportText(detail.category)) {
                        Text(supportText(detail.state)).bold()
                        Text(verbatim:detail.id).font(.footnote.monospaced()).textSelection(.enabled)
                        if let id = detail.order_id { LabeledContent(supportText("number"),value:id).textSelection(.enabled) }
                    }
                    if let line = detail.retail, line.id == detail.retail_id {
                        RetailTicketInfo(item: line)
                    }
                    if !detail.refunds.isEmpty {
                        Section(supportText("reviews")) {
                            ForEach(detail.refunds) { row in
                                VStack(alignment: .leading, spacing: 4) {
                                    LabeledContent(supportText("refund." + row.state), value: supportAmount(row.amount_minor))
                                    if let stamp = row.reviewed_ms ?? row.created_ms {
                                        Text(supportDate(stamp)).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            Text(supportText("sandbox")).font(.footnote)
                        }
                    }
                    ForEach(detail.messages) { row in
                        Section {
                            Text(verbatim:row.body).textSelection(.enabled)
                        } header: { Text(supportText(row.author) + " · " + supportDate(row.created_ms)) }
                    }
                    Composer(draft:$draft,title:supportText(detail.state == "resolved" ? "reopen" : "reply"),busy:busy) {
                        Task { await update(send:true) }
                    }
                } else if busy { ProgressView() }
                if let failure {
                    Text(failure)
                    Button("retry") { Task { await update() } }.disabled(busy)
                }
            }
        }.navigationTitle(supportText("thread"))
        .refreshable { await update() }
        .task(id:phase) { if phase == .active { await update() } }
        .onChange(of:park.profile?.id) { _,_ in detail = nil; draft = SupportDraft() }
    }
    private func update(send: Bool = false) async {
        guard !busy, park.profile?.id == owner else { return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            var data: Data?
            if send {
                guard let message = draft.submit(owner:owner,ticket:ticketID,category:nil,order:nil) else { return }
                data = try JSONEncoder().encode(message)
            }
            let response: TicketConversation = try await park.client.request(send ? .ticketReply : .ticketDetail,id:ticketID,body:data,owner:owner)
            guard response.id == ticketID, park.profile?.id == owner, !Task.isCancelled else { return }
            detail = response
            if send { draft = SupportDraft() }
        } catch { if !Task.isCancelled { failure = issue(error) } }
    }
}
