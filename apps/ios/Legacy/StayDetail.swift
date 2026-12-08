import SwiftUI

struct StayDetail: View {
    let owner: String
    let id: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var record: StayRecord?
    @State private var issue: String?
    @State private var revision = UUID()
    @State private var loading = false
    @State private var saving = false
    @State private var confirming = false
    @State private var prompt: PaymentPrompt?
    @State private var photo: StayCheckin?
    @State private var note = ""
    @State private var bytes: Data?
    @State private var submission = UUID().uuidString

    private var member: Bool { park.profile?.id == owner && park.profile?.guest == false }
    private var active: Bool { member && !park.offline && phase == .active }
    private var ready: Bool { active && !saving && !loading }

    var body: some View {
        Group {
            if !member { ContentUnavailableView("signInAgain", systemImage: "lock") }
            else if park.offline { ContentUnavailableView(stayText("offline"), systemImage: "wifi.slash") }
            else {
                Form {
                    if let issue {
                        Text(issue).foregroundStyle(.red)
                        Button("retry") { Task { await load() } }
                    }
                    if let record {
                        summary(record)
                        if record.state == "away" { away(record) }
                        if !record.legacy { accounting(record) }
                        if !record.checkins.isEmpty { history(record) }
                        if record.can_cancel {
                            Button(stayText("cancel"), role: .destructive) { confirming = true }
                        }
                        Text(stayText("demo")).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .disabled(!ready)
                .refreshable { await load() }
                .overlay { if loading || saving { ProgressView().padding().background(.regularMaterial, in: Capsule()) } }
                .opacity(phase == .active ? 1 : 0)
            }
        }
        .navigationTitle(stayText("progress"))
        .privacySensitive()
        .nightConfirmation($prompt)
        .confirmationDialog(stayText("cancelTitle"), isPresented: $confirming, titleVisibility: .visible) {
            Button(stayText("cancel"), role: .destructive) { perform(.cancel) }
            Button(stayText("keep"), role: .cancel) {}
        } message: { Text(stayText("refundPolicy")) }
        .sheet(item: $photo) { entry in StayImage(owner: owner, entry: entry) }
        .task(id: active) {
            if active { await load() }
            else {
                prompt = nil
                confirming = false
                revision = UUID()
                loading = false
                if !member || park.offline || phase == .background { record = nil; photo = nil }
                if !member { clearDraft() }
            }
        }
        .task(id: active && record?.state == "away") {
            // A stay can span three UTC dates even when it lasts two nights.
            // Re-read server eligibility at midnight if the screen stays open.
            while active && record?.state == "away" && !Task.isCancelled {
                let seconds = 86_400 - Date().timeIntervalSince1970.truncatingRemainder(dividingBy: 86_400)
                do { try await Task.sleep(for: .seconds(seconds + 0.5)) }
                catch { return }
                if ready { await load() }
            }
        }
        .onChange(of: member) { _, valid in
            if !valid { record = nil; photo = nil; prompt = nil; clearDraft() }
        }
        .onChange(of: note) { _, _ in submission = UUID().uuidString }
        .onChange(of: bytes) { _, _ in submission = UUID().uuidString }
    }

    private func summary(_ r: StayRecord) -> some View {
        Section(r.name) {
            Text(stayText("state." + r.state)).font(.headline)
            if let reason = r.reason, !reason.isEmpty {
                Text(NSLocalizedString(reason, tableName: "Stays", value: reason, comment: ""))
            }
            if r.legacy { Text(stayText("legacy")) }
            if let start = r.starts_ms { LabeledContent(stayText("depart"), value: stayTime(start)) }
            if let end = r.ends_ms { LabeledContent(stayText("return"), value: stayTime(end)) }
            LabeledContent(stayText("created"), value: stayTime(r.created_ms))
            if let reviewed = r.reviewed_ms { LabeledContent(stayText("reviewed"), value: stayTime(reviewed)) }
            if let out = r.departure_ms { LabeledContent(stayText("out"), value: stayTime(out)) }
            if let back = r.returned_ms { LabeledContent(stayText("back"), value: stayTime(back)) }
            if r.state == "ready" { Text(stayText("handoff")).font(.footnote) }
            if r.state == "approved" && !r.can_pay { Text(stayText("STAY_NOT_READY")).font(.footnote) }
        }
    }

    @ViewBuilder private func accounting(_ r: StayRecord) -> some View {
        Section(stayText("fees")) {
            StayAmounts(fees: r.fees)
            if r.paid_minor > 0 { LabeledContent(stayText("paid"), value: storePrice(r.paid_minor)) }
            if r.refunded_minor > 0 { LabeledContent(stayText("refunded"), value: storePrice(r.refunded_minor)) }
            if r.can_pay {
                Text(stayText("refundPolicy")).font(.footnote)
                Button(String(format: stayText("pay"), storePrice(r.fees.total_minor))) { perform(.pay(false)) }
            }
        }
        Section(stayText("review")) {
            check("homeVisit", r.household)
            check("video", r.video)
            check("accident", r.accident)
            check("liability", r.liability)
            if let accepted = r.accepted_ms {
                DisclosureGroup(stayText("terms")) {
                    Text(r.agreement_version)
                    Text(stayTime(accepted))
                    Text(stayText("agreement"))
                    Text(stayText("refundPolicy"))
                }
            }
            if let answers = r.questionnaire {
                DisclosureGroup(stayText("answers")) {
                    LabeledContent(stayText("home"), value: stayText(answers.home))
                    LabeledContent(stayText("otherPets"), value: stayText(answers.other_pets ? "yes" : "no"))
                    LabeledContent(stayText("children"), value: stayText(answers.children ? "yes" : "no"))
                    check("secure", answers.secure)
                    check("separate", answers.separate)
                    check("supervision", answers.supervision)
                }
            }
        }
    }

    private func check(_ key: String, _ complete: Bool) -> some View {
        LabeledContent(stayText(key), value: stayText(complete ? "verified" : "pending"))
    }

    @ViewBuilder private func away(_ r: StayRecord) -> some View {
        Section(stayText("safety")) {
            if r.overdue { Text(stayText("overdue")).foregroundStyle(.red) }
            LabeledContent(stayText("collar"), value: stayText("collar." + r.collar))
            if let at = r.collar_ms { LabeledContent(stayText("checked"), value: stayTime(at)) }
            if let hotline = r.hotline {
                Text(stayText("hotline")).font(.headline)
                Text(verbatim: hotline).font(.body.monospaced())
            }
            Text(stayText("hotlineHint")).font(.footnote).foregroundStyle(.secondary)
        }
        Section(stayText("today")) {
            if r.can_checkin {
                if r.missing_checkin { Text(stayText("missed")).foregroundStyle(.orange) }
                if let due = r.checkin_due_ms { LabeledContent(stayText("due"), value: stayTime(due)) }
                StayPhotoPicker(owner: owner, bytes: $bytes)
                TextField(stayText("observations"), text: $note, axis: .vertical).lineLimit(2...5)
                Text(String(format: stayText("length"), note.utf16.count)).font(.caption)
                Button(stayText("send")) { perform(.checkin) }
                    .disabled(bytes == nil || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || note.utf16.count > 600)
            } else { Text(stayText("checkedIn")) }
        }
    }

    private func history(_ r: StayRecord) -> some View {
        Section(stayText("checkins")) {
            ForEach(r.checkins) { entry in
                VStack(alignment: .leading, spacing: 6) {
                    Text(stayTime(entry.created_ms)).font(.caption)
                    Text(entry.body)
                    if entry.has_photo {
                        Button(stayText("showPhoto")) { photo = entry }.buttonStyle(.borderless)
                    }
                }
            }
        }
    }

    private func clearDraft() {
        note = ""
        bytes = nil
        submission = UUID().uuidString
    }

    private func update(_ next: StayRecord) {
        record = next
        if !next.can_checkin { clearDraft() }
    }

    private func load() async {
        guard active, !saving else { return }
        let request = UUID()
        revision = request
        loading = true
        defer { if request == revision { loading = false } }
        do {
            let next = try await StayRecord.load(client: park.client, owner: owner, id: id)
            guard !Task.isCancelled, active, request == revision else { return }
            update(next)
            issue = nil
        } catch {
            guard !Task.isCancelled, active, request == revision else { return }
            issue = stayIssue(error, fallback: "unavailable")
        }
    }

    private enum Action { case cancel, pay(Bool), checkin }

    private func perform(_ action: Action) {
        guard ready, let current = record else { return }
        saving = true
        issue = nil
        let checkinPhoto = bytes, checkinNote = note, key = submission
        Task {
            defer { saving = false }
            do {
                let next: StayRecord
                switch action {
                case .cancel:
                    guard current.can_cancel else { return }
                    next = try await current.cancel(client: park.client, owner: owner)
                case .pay(let confirmed):
                    guard current.can_pay else { return }
                    next = try await current.pay(client: park.client, owner: owner, confirmed: confirmed)
                case .checkin:
                    guard current.can_checkin, let checkinPhoto else { return }
                    next = try await current.checkin(client: park.client, owner: owner, body: checkinNote,
                        photo: checkinPhoto, requestID: key)
                }
                guard member else { return }
                update(next)
            } catch {
                guard member else { return }
                if case .pay = action, active, (error as? APIError)?.error.code == "NIGHT_CONFIRMATION_REQUIRED" {
                    prompt = PaymentPrompt(intent: current.intent(owner: owner)) { perform(.pay(true)) }
                } else { issue = stayIssue(error, fallback: "recheck") }
            }
        }
    }
}

private struct StayImage: View {
    let owner: String
    let entry: StayCheckin
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var image: CGImage?
    @State private var failed = false
    private var active: Bool {
        park.profile?.id == owner && park.profile?.guest == false && !park.offline && phase == .active
    }

    var body: some View {
        NavigationStack {
            Group {
                if !active { Color.clear }
                else if let image { Image(decorative: image, scale: 1).resizable().scaledToFit().privacySensitive() }
                else if failed { Text(stayText("photoFailed")) }
                else { ProgressView() }
            }
            .navigationTitle(entry.day)
            .toolbar { Button(stayText("close")) { dismiss() } }
        }
        .task(id: active) {
            image = nil
            failed = false
            guard active else { return }
            do {
                let data = try await entry.photo(client: park.client, owner: owner)
                guard !Task.isCancelled, active else { return }
                image = StayPhoto.preview(data)
                failed = image == nil
            } catch { if active && !Task.isCancelled { failed = true } }
        }
    }
}
