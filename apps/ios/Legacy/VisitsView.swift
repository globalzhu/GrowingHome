import SwiftUI

func visitText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Visits", comment: "")
}

private func visitIssue(_ error: Error, fallback: String) -> String {
    guard let api = error as? APIError else { return visitText(fallback) }
    return NSLocalizedString(api.error.code, tableName: "Visits", value: visitText(fallback), comment: "")
}

private func visitTime(_ date: Date) -> String {
    date.formatted(.dateTime.year().month().day().hour().minute())
}

struct VisitsLink: View {
    let owner: String

    var body: some View {
        NavigationLink { VisitsView(owner: owner).id(owner) } label: {
            Label(visitText("title"), systemImage: "ticket")
        }
    }
}

private struct VisitSummary: View {
    let slot: VisitSlot

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Label(slot.site_name, systemImage: "mappin.and.ellipse").font(.headline)
            Text(slot.start.formatted(date: .complete, time: .omitted)).font(.subheadline)
            let end = Calendar.current.isDate(slot.start, inSameDayAs: slot.end)
                ? slot.end.formatted(date: .omitted, time: .shortened) : visitTime(slot.end)
            let start = slot.start.formatted(date: .omitted, time: .shortened)
            Text([start, " – ", end, " · ", TimeZone.current.identifier].joined())
                .font(.footnote).foregroundStyle(.secondary)
            Text(slot.guide)
        }
        .padding(.vertical, 4)
    }
}

struct VisitsView: View {
    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var tab: Int
    @State private var focus: String?
    @State private var schedule: VisitSchedule?
    @State private var wallet: VisitWallet?
    @State private var selection: VisitSlot?
    @State private var cancelling: VisitTicket?
    @State private var loading = false
    @State private var saving = false
    @State private var issue: String?
    @State private var revision = UUID()
    @State private var boundary = UUID()

    init(owner: String, ticketID: String? = nil) {
        self.owner = owner
        _focus = State(initialValue: ticketID)
        _tab = State(initialValue: ticketID == nil ? 0 : 1)
    }

    private var member: Bool { park.profile?.id == owner && park.profile?.guest == false }
    private var active: Bool { member && !park.offline && phase == .active }
    private var canAct: Bool { active && !loading && !saving }
    private var tickets: [VisitTicket] {
        guard let rows = wallet?.items else { return [] }
        if let focus { return rows.filter { $0.id == focus } }
        return rows
    }
    private var nextRefresh: Date? {
        guard active, selection == nil, !saving, issue == nil else { return nil }
        let times: [Date]
        if tab == 0 {
            times = schedule?.items.flatMap { [$0.opens, $0.start] } ?? []
        } else {
            times = tickets.filter { $0.state == "approved" }.flatMap { [$0.slot.start, $0.slot.end] }
        }
        let now = Date()
        return times.filter { $0 > now }.min()
    }

    var body: some View {
        Group {
            if !member {
                ContentUnavailableView("signInAgain", systemImage: "lock")
            } else if park.offline {
                ContentUnavailableView(visitText("offline"), systemImage: "wifi.slash")
            } else if phase == .active {
                contents
            } else {
                Color.clear
            }
        }
        .navigationTitle(visitText("title"))
        .task(id: nextRefresh) {
            guard let deadline = nextRefresh else { return }
            do { try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow) + 0.5)) }
            catch { return }
            // Changing the next deadline cancels this timer. Keep the actual
            // refresh on the account-scoped task so its response can finish.
            if canAct { boundary = UUID() }
        }
        .task(id: String(active) + "/" + String(tab) + "/" + boundary.uuidString) {
            if !active {
                revision = UUID()
                cancelling = nil
                wallet = nil
                schedule = nil
                loading = false
                if !member { selection = nil; focus = nil; issue = nil }
            } else { await reload() }
        }
        .sheet(item: $selection, onDismiss: { Task { await reload() } }) { slot in
            VisitBookingForm(owner: owner, slot: slot) { ticket in
                guard member else { return }
                if let ticket {
                    wallet?.items.removeAll { $0.id == ticket.id }
                    wallet?.items.insert(ticket, at: 0)
                }
                focus = ticket?.id
                tab = 1
                selection = nil
            }
        }
        .confirmationDialog(visitText("cancelTitle"), isPresented: Binding(
            get: { cancelling != nil }, set: { if !$0 { cancelling = nil } }
        ), titleVisibility: .visible, presenting: cancelling) { ticket in
            Button(visitText("cancelTicket"), role: .destructive) { cancel(ticket) }
            Button(visitText("keep"), role: .cancel) {}
        } message: { ticket in
            Text(ticket.slot.price_minor == 0 ? visitText("release") :
                 String(format: visitText("refundConfirm"), storePrice(ticket.slot.price_minor)))
        }
    }

    private var contents: some View {
        List {
            Picker(visitText("title"), selection: $tab) {
                Text(visitText("dates")).tag(0)
                Text(visitText("wallet")).tag(1)
            }.pickerStyle(.segmented).disabled(saving)
            if let issue {
                Text(issue).foregroundStyle(.red)
                Button("retry") { Task { await reload() } }.disabled(!canAct)
            }
            if loading || saving { ProgressView() }
            if tab == 0 {
                if let schedule { dates(schedule) }
                else if wallet?.enabled == false { Text(visitText("closed")) }
            } else if let wallet {
                if !wallet.enabled { Text(visitText("closed")).font(.footnote) }
                if focus != nil {
                    Button(visitText("allTickets")) { focus = nil }
                }
                if tickets.isEmpty {
                    Text(visitText(focus == nil ? "noTickets" : "missing"))
                }
                ForEach(tickets) { ticket in ticketCard(ticket) }
            }
            Text(visitText("sandbox")).font(.footnote).foregroundStyle(.secondary)
        }.refreshable { await reload() }
    }

    @ViewBuilder private func dates(_ calendar: VisitSchedule) -> some View {
        if !calendar.enabled { Text(visitText("closed")) }
        else if calendar.items.isEmpty { Text(visitText("noDates")) }
        else {
            let access = calendar.guardian ? "guardian" : (calendar.keeper_priority ? "keeper" : "priority")
            Text(visitText(access)).font(.footnote)
            ForEach(calendar.items) { slot in
                Section {
                    VisitSummary(slot: slot)
                    LabeledContent(visitText("one"), value: slot.price_minor == 0 ? visitText("free") : storePrice(slot.price_minor))
                    if let existing = wallet?.active(for: slot.id) {
                        Button(visitText("showTicket")) { focus = existing.id; tab = 1 }
                    } else if slot.cancelled {
                        Text(visitText("cancelled"))
                    } else if slot.remaining <= 0 {
                        Text(visitText("VISIT_FULL"))
                    } else {
                        Text(String(format: visitText("remaining"), slot.remaining, slot.capacity))
                            .font(.subheadline).foregroundStyle(.secondary)
                        if slot.priority_only {
                            Text(String(format: visitText("opens"), visitTime(slot.opens))).font(.footnote)
                        }
                        if slot.price_minor > 0 && park.profile?.adult != true {
                            Text(visitText("ADULT_REQUIRED")).font(.footnote)
                        } else if slot.bookable {
                            Button(visitText("review")) { selection = slot }.disabled(!canAct)
                        } else if !slot.priority_only { Text(visitText("VISIT_CLOSED")) }
                    }
                }
            }
        }
    }

    private func ticketCard(_ ticket: VisitTicket) -> some View {
        Section(visitText("state." + ticket.state)) {
            VisitSummary(slot: ticket.slot)
            if issue == nil, let code = ticket.admissionCode {
                VStack(alignment: .leading, spacing: 8) {
                    Text(visitText("code")).font(.caption)
                    Text(verbatim: code).font(.system(.title, design: .monospaced).weight(.semibold))
                        .minimumScaleFactor(0.65).lineLimit(1)
                        .accessibilityLabel(code.map { String($0) }.joined(separator: " "))
                    Text(String(format: visitText("entry"), visitTime(ticket.slot.admission)))
                        .font(.footnote)
                    Text(visitText("rules")).font(.footnote).foregroundStyle(.secondary)
                }.privacySensitive()
            }
            LabeledContent(visitText("price"), value: ticket.slot.price_minor == 0 ? visitText("free") : storePrice(ticket.slot.price_minor))
            if ticket.refunded_minor > 0 {
                LabeledContent(visitText("refunded"), value: storePrice(ticket.refunded_minor))
            }
            LabeledContent(visitText("booked"), value: visitTime(Date(timeIntervalSince1970: Double(ticket.booked_ms) / 1000)))
            if let ms = ticket.redeemed_ms {
                LabeledContent(visitText("redeemed"), value: visitTime(Date(timeIntervalSince1970: Double(ms) / 1000)))
            }
            if let ms = ticket.cancelled_ms {
                LabeledContent(visitText("cancelled"), value: visitTime(Date(timeIntervalSince1970: Double(ms) / 1000)))
            }
            if issue == nil && ticket.can_cancel {
                Button(visitText("cancelTicket"), role: .destructive) { cancelling = ticket }.disabled(!canAct)
            }
        }
    }

    private func reload() async {
        guard active, !saving else { return }
        let current = UUID()
        revision = current
        loading = true
        issue = nil
        defer { if revision == current { loading = false } }
        do {
            let next: VisitWallet = try await park.client.request(.myVisits, owner: owner)
            guard !Task.isCancelled, current == revision, active else { return }
            wallet = next
            schedule = nil
            if next.enabled && tab == 0 {
                let dates: VisitSchedule = try await park.client.request(.visitSlots, owner: owner)
                guard !Task.isCancelled, current == revision, active else { return }
                schedule = dates
            }
        } catch {
            guard !Task.isCancelled, current == revision, active else { return }
            schedule = nil
            issue = visitIssue(error, fallback: "loadFailed")
        }
    }

    private func cancel(_ ticket: VisitTicket) {
        guard canAct, ticket.can_cancel else { return }
        saving = true
        issue = nil
        Task {
            defer {
                saving = false
                if active && wallet == nil { boundary = UUID() }
            }
            do {
                let fresh = try await ticket.cancel(client: park.client, owner: owner)
                guard active, let index = wallet?.items.firstIndex(where: { $0.id == fresh.id }) else { return }
                wallet?.items[index] = fresh
                schedule = nil
            } catch {
                guard active else { return }
                issue = visitIssue(error, fallback: "cancelFailed")
            }
        }
    }
}

private struct VisitBookingForm: View {
    let owner: String
    let slot: VisitSlot
    let completed: (VisitTicket?) -> Void
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var attempt: VisitAttempt
    @State private var accepted = false
    @State private var saving = false
    @State private var prompt: PaymentPrompt?
    @State private var issue: String?

    init(owner: String, slot: VisitSlot, completed: @escaping (VisitTicket?) -> Void) {
        self.owner = owner
        self.slot = slot
        self.completed = completed
        _attempt = State(initialValue: VisitAttempt(owner: owner, slot: slot))
    }

    private var active: Bool {
        park.profile?.id == owner && park.profile?.guest == false && !park.offline && phase == .active
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VisitSummary(slot: slot)
                    LabeledContent(visitText("one"), value: slot.price_minor == 0 ? visitText("free") : storePrice(slot.price_minor))
                }
                Section {
                    Text(visitText("rules"))
                    Text(visitText("policy"))
                    Toggle(visitText("accept"), isOn: $accepted).disabled(saving)
                }
                if let issue {
                    Text(issue).foregroundStyle(.red)
                    Button(visitText("checkWallet")) { completed(nil) }.disabled(saving)
                }
                if !active { Text(visitText("offline")) }
                Section {
                    Button(slot.price_minor == 0 ? visitText("reserve") :
                        String(format: visitText("pay"), storePrice(slot.price_minor))) { submit() }
                        .disabled(!active || saving || !accepted)
                    if saving { ProgressView() }
                } footer: { Text(visitText("sandbox")) }
            }
            .navigationTitle(visitText("review"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(visitText("back")) { dismiss() }.disabled(saving)
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .nightConfirmation($prompt)
        .onChange(of: active) { _, valid in if !valid { prompt = nil } }
    }

    private func submit(confirmed: Bool = false) {
        guard active, accepted, !saving else { return }
        saving = true
        issue = nil
        Task {
            defer { saving = false }
            do {
                let ticket = try await attempt.book(client: park.client, confirmed: confirmed)
                guard active else { return }
                completed(ticket)
            } catch let error as APIError where error.error.code == "NIGHT_CONFIRMATION_REQUIRED" {
                guard active else { return }
                prompt = PaymentPrompt(intent: attempt.intent) { submit(confirmed: true) }
            } catch {
                guard active else { return }
                issue = visitIssue(error, fallback: "bookingFailed")
            }
        }
    }
}
