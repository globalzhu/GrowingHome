import SwiftUI

func stayText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Stays", value: NSLocalizedString("unavailable", tableName: "Stays", comment: ""), comment: "")
}

func stayIssue(_ error: Error, fallback: String) -> String {
    guard let api = error as? APIError else { return stayText(fallback) }
    return NSLocalizedString(api.error.code, tableName: "Stays", value: stayText(fallback), comment: "")
}

func stayTime(_ ms: Int64) -> String {
    var style = Date.FormatStyle().year().month().day().hour().minute()
    style.timeZone = TimeZone(secondsFromGMT: 0)!
    return StayDates.date(ms).formatted(style) + " UTC"
}

struct StaysLink: View {
    let owner: String
    var petID: String?

    var body: some View {
        NavigationLink { StaysView(owner: owner, petID: petID).id(owner + "/" + (petID ?? "")) } label: {
            Label(stayText("title"), systemImage: "house.and.flag")
        }
    }
}

struct StayAmounts: View {
    let fees: StayFees
    var body: some View {
        LabeledContent(stayText("transport"), value: storePrice(fees.transport_minor))
        LabeledContent(stayText("insurance"), value: storePrice(fees.insurance_minor))
        LabeledContent(stayText("food"), value: storePrice(fees.food_minor))
        LabeledContent(stayText("deposit"), value: storePrice(fees.deposit_minor))
        LabeledContent(stayText("total"), value: storePrice(fees.total_minor)).font(.headline)
    }
}

private struct StaysView: View {
    let owner: String
    let petID: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var policy: StayStatus?
    @State private var records: [StayRecord] = []
    @State private var loading = false
    @State private var errorMessage: String?
    @State private var revision = UUID()

    private var member: Bool { park.profile?.id == owner && park.profile?.guest == false }
    private var active: Bool { member && !park.offline && phase == .active }

    var body: some View {
        Group {
            if !member { ContentUnavailableView("signInAgain", systemImage: "lock") }
            else if park.offline { ContentUnavailableView(stayText("offline"), systemImage: "wifi.slash") }
            else {
                List {
                    Text(stayText("demo")).font(.footnote).foregroundStyle(.secondary)
                    if loading { ProgressView() }
                    if let errorMessage {
                        Text(errorMessage).foregroundStyle(.red)
                        Button("retry") { Task { await load() } }
                    }
                    if !records.isEmpty {
                        Section(stayText("history")) {
                            ForEach(records) { record in
                                NavigationLink { StayDetail(owner: owner, id: record.id).id(record.id) } label: {
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(record.name).font(.headline)
                                        Text(stayText("state." + record.state))
                                        if let start = record.starts_ms { Text(stayTime(start)).font(.caption) }
                                        if record.overdue { Text(stayText("overdue")).foregroundStyle(.red) }
                                        else if record.can_checkin { Text(stayText("today")).foregroundStyle(.tint) }
                                    }
                                }
                            }
                        }
                    }
                    if let policy { eligibility(policy) }
                }.refreshable { await load() }
                .opacity(phase == .active ? 1 : 0)
            }
        }
        .navigationTitle(stayText("title"))
        .task(id: active) {
            if active { await load() }
            else {
                revision = UUID()
                loading = false
                if !member || park.offline { records = []; policy = nil }
            }
        }
    }

    @ViewBuilder private func eligibility(_ status: StayStatus) -> some View {
        Section(stayText("requirements")) {
            Text(stayText("who"))
            Text(stayText("which")).font(.footnote)
            if !status.enabled || !status.simulation { Text(stayText("FEATURE_CLOSED")).font(.headline) }
            LabeledContent(stayText("identity"), value: stayText(status.identity_checked ? "verified" : "pending"))
            if !status.identity_checked {
                Text(stayText("memberID")).font(.footnote)
                Text(verbatim: owner).textSelection(.enabled).font(.footnote.monospaced()).privacySensitive()
            }
        }
        let pets = status.items.filter { petID == nil || $0.pet == petID }
        if pets.isEmpty { Text(stayText("noAdoption")) }
        ForEach(pets) { candidate in
            Section(candidate.name) {
                Text(String(format: stayText("points"), candidate.points))
                if candidate.eligible_ms > status.as_of_ms {
                    Text(String(format: stayText("duration"), stayTime(candidate.eligible_ms)))
                }
                if candidate.monthly_limit > 0 {
                    Text(String(format: stayText("frequency"), candidate.monthly_limit)).font(.footnote)
                }
                if candidate.eligible && status.enabled && status.simulation {
                    NavigationLink(stayText("apply")) {
                        StayForm(owner: owner, candidate: candidate, policy: status)
                            .id(owner + "/" + candidate.pet)
                    }.disabled(loading)
                } else if let reason = candidate.reason, status.enabled { Text(stayText(reason)).foregroundStyle(.secondary) }
            }
        }
    }

    private func load() async {
        guard active else { return }
        let request = UUID()
        revision = request
        loading = true
        errorMessage = nil
        defer { if revision == request { loading = false } }
        do {
            let list: Items<StayRecord> = try await park.client.request(.myStays, owner: owner)
            guard !Task.isCancelled, revision == request, active else { return }
            records = list.items.filter { petID == nil || $0.pet == petID }
            let status: StayStatus = try await park.client.request(.stayStatus, owner: owner)
            guard !Task.isCancelled, revision == request, active else { return }
            policy = status
        } catch {
            guard !Task.isCancelled, revision == request, active else { return }
            policy = nil
            errorMessage = stayIssue(error, fallback: "unavailable")
        }
    }
}

private struct StayForm: View {
    let owner: String
    let candidate: StayCandidate
    let policy: StayStatus
    let choices: [Int64]
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var draft: StayDraft
    @State private var requestID = UUID().uuidString
    @State private var issued: String?
    @State private var busy = false
    @State private var issue: String?

    init(owner: String, candidate: StayCandidate, policy: StayStatus) {
        self.owner = owner
        self.candidate = candidate
        self.policy = policy
        let available = StayDates.options(now: policy.as_of_ms)
        choices = available
        _draft = State(initialValue: StayDraft(start: available.first ?? 0))
    }

    private var member: Bool { park.profile?.id == owner && park.profile?.guest == false }
    private var active: Bool { member && phase == .active && !park.offline }

    var body: some View {
        Group {
            if !member { ContentUnavailableView("signInAgain", systemImage: "lock") }
            else if let issued { StayDetail(owner: owner, id: issued).id(issued) }
            else if phase == .active {
                Form {
                    Text(stayText("demo")).font(.footnote)
                    Section(candidate.name) {
                        Picker(stayText("depart"), selection: $draft.start) {
                            ForEach(choices, id: \.self) { start in Text(stayTime(start)).tag(start) }
                        }
                        Picker(stayText("nights"), selection: $draft.nights) {
                            Text(stayText("oneNight")).tag(1)
                            Text(stayText("twoNights")).tag(2)
                        }.pickerStyle(.segmented)
                        LabeledContent(stayText("return"), value: stayTime(draft.start + Int64(draft.nights) * StayDates.day))
                        Text(stayText("schedule")).font(.footnote).foregroundStyle(.secondary)
                    }
                    questions
                    Section(stayText("fees")) { StayAmounts(fees: policy.price(nights: draft.nights)) }
                    Section(stayText("terms")) {
                        Text(policy.agreement_version).font(.caption)
                        Text(stayText("agreement"))
                        Text(stayText("refundPolicy"))
                        Toggle(stayText("sign"), isOn: $draft.agreement)
                    }
                    if let issue { Text(issue).foregroundStyle(.red) }
                    if park.offline { Text(stayText("offline")) }
                    Button(stayText("submit")) { submit() }.disabled(!active || !draft.complete || choices.isEmpty)
                    if busy { ProgressView() }
                }
                .disabled(busy)
                .navigationTitle(stayText("apply"))
                .onChange(of: draft) { _, _ in
                    requestID = UUID().uuidString
                    issue = nil
                }
                .onChange(of: draft.start) { _, _ in draft.agreement = false }
                .onChange(of: draft.nights) { _, _ in draft.agreement = false }
            }
        }
        .onChange(of: member) { _, valid in
            if !valid { draft = StayDraft(start: 0); issued = nil; issue = nil }
        }
    }

    @ViewBuilder private var questions: some View {
        Section(stayText("homeVisit")) {
            Picker(stayText("home"), selection: $draft.household.home) {
                Text(stayText("select")).tag("")
                ForEach(["house", "apartment", "other"], id: \.self) { kind in Text(stayText(kind)).tag(kind) }
            }
            Toggle(stayText("otherPets"), isOn: $draft.household.other_pets)
            Toggle(stayText("children"), isOn: $draft.household.children)
            Toggle(stayText("secure"), isOn: $draft.household.secure)
            Toggle(stayText("separate"), isOn: $draft.household.separate)
            Toggle(stayText("supervision"), isOn: $draft.household.supervision)
        }
        Section(stayText("contact")) {
            Text(stayText("testData")).font(.footnote).foregroundStyle(.secondary)
            TextField(stayText("address"), text: $draft.address).privacySensitive()
            TextField(stayText("phone"), text: $draft.phone).privacySensitive()
        }
    }

    private func submit() {
        guard active, !busy, draft.complete else { return }
        let sent = draft, key = requestID
        busy = true
        issue = nil
        Task {
            defer { busy = false }
            do {
                let result = try await sent.apply(client: park.client, owner: owner, pet: candidate.pet, policy: policy, requestID: key)
                guard member, requestID == key else { return }
                issued = result.id
                draft = StayDraft(start: 0)
            } catch {
                if member { issue = stayIssue(error, fallback: "submitFailed") }
            }
        }
    }
}
