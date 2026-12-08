import SwiftUI

private func inboxText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "MessageCenter", comment: "")
}

private extension Note {
    var icon: String {
        switch kind {
        case "ticket.updated": "text.bubble"
        case "diary.ready": "book"
        case "resident.appeared": "eye"
        case "meal.soon","meal.changed": "fork.knife"
        case "receipt.ready": "photo.on.rectangle"
        default: category == "transaction" ? "tray" : category == "activity" ? "calendar" : "heart"
        }
    }
    var opensDirectly: Bool {
        ["aquatic.changed","aquatic.ended"].contains(kind) || kind == "ticket.updated" || kind.hasPrefix("poll.") || kind.hasPrefix("anniversary.") ||
        ["adoption.released","resident.departed","diary.ready","meal.soon","meal.changed","resident.appeared"].contains(kind)
    }
    var opensDetail: Bool { opensDirectly || ["receipt.ready","aquatic.observed"].contains(kind) }

    func resident(in pets: [Resident]) -> Resident? {
        let residentID = pet ?? (["diary.ready","resident.appeared"].contains(kind) ? ref : nil)
        return pets.first { $0.id == residentID }
    }

    func title(for resident: Resident?) -> String {
        if let resident, kind == "diary.ready" {
            return String(format: String(localized: "diaryNotice", table: "Family"), resident.name)
        }
        if kind=="adoption.released" { return NSLocalizedString(kind,tableName:"Family",comment:"") }
        if kind.hasPrefix("poll.") { return NSLocalizedString(kind, tableName: "Polls", comment: "") }
        return NSLocalizedString(kind, value: inboxText("newMessage"), comment: "")
    }
}

struct MessageCenter: View {
    @Environment(Park.self) private var park

    var body: some View {
        Group {
            if let owner = park.profile?.id {
                // A replacement account must never inherit the previous list or its destination.
                Inbox(owner: owner).id(owner)
            } else {
                ContentUnavailableView("signInAgain", systemImage: "person.crop.circle")
            }
        }
        .navigationTitle("messages")
    }
}

private struct InboxPage: Decodable {
    let items: [Note]
    let next_cursor: String?
    let unread: Int
}

private struct InboxFilter: Equatable {
    var category = "all"
    var status = "all"

    func query(cursor: String?) -> [URLQueryItem] {
        var query: [URLQueryItem] = []
        if category != "all" { query.append(URLQueryItem(name: "category", value: category)) }
        if status != "all" { query.append(URLQueryItem(name: "seen", value: String(status == "read"))) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return query
    }
}

private struct Inbox: View {
    private struct RequestKey: Equatable {
        let filter: InboxFilter
        let active: Bool
    }

    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var items: [Note] = []
    @State private var filter = InboxFilter()
    @State private var loadedFilter: InboxFilter?
    @State private var nextCursor: String?
    @State private var unread = 0
    @State private var selection: Note?
    @State private var updating = false
    @State private var loading = true
    @State private var failure: String?
    @State private var revision = 0

    var body: some View {
        List {
            Section {
                Picker(inboxText("category"), selection: $filter.category) {
                    ForEach(["all", "transaction", "relationship", "activity"], id: \.self) {
                        Text(inboxText($0)).tag($0)
                    }
                }.pickerStyle(.segmented)
                HStack {
                    Picker(inboxText("status"), selection: $filter.status) {
                        ForEach(["all", "unread", "read"], id: \.self) {
                            Text(inboxText($0)).tag($0)
                        }
                    }.fixedSize()
                    Spacer()
                    Button(inboxText("markAll")) {
                        Task { await mark(nil) }
                    }.buttonStyle(.borderless).disabled(unread == 0 || updating || loading)
                }
            } footer: {
                if loadedFilter != nil { Text(String(format: inboxText("summary"), unread)) }
            }

            if let failure {
                Section {
                    Text(failure).foregroundStyle(.secondary)
                    Button("retry") { Task { await refresh() } }
                }
            }
            if filter != loadedFilter && failure == nil || loading && items.isEmpty {
                ProgressView().frame(maxWidth: .infinity)
            } else if items.isEmpty && failure == nil && nextCursor == nil {
                ContentUnavailableView {
                    Label(filter == InboxFilter() ? String(localized: "noMessages") : inboxText("noMatches"),
                          systemImage: "tray")
                } actions: {
                    if filter != InboxFilter() {
                        Button(inboxText("reset")) { filter = InboxFilter() }
                    }
                }
            } else {
                ForEach(items) { note in
                    Button {
                        Task {
                            if !note.seen, !(await mark(note.id)) { return }
                            guard await current(), note.opensDetail else { return }
                            selection = note
                        }
                    } label: {
                        InboxRow(note: note, pet: note.resident(in: park.pets))
                    }
                    .buttonStyle(.plain)
                    .disabled(updating || loading || (note.seen && !note.opensDetail))
                }
                if let cursor = nextCursor {
                    if loading {
                        ProgressView().frame(maxWidth: .infinity)
                    } else {
                        Button(inboxText("more")) { Task { await refresh(cursor: cursor) } }
                            .disabled(updating)
                    }
                }
            }
        }
        .toolbar {
            if park.profile?.guest == false {
                NavigationLink {
                    if park.profile?.id == owner { NotificationSettings().id(owner) }
                } label: {
                    Label("notificationPreferences", systemImage: "slider.horizontal.3")
                }
            }
        }
        .navigationDestination(item: $selection) { note in
            if park.profile?.id == owner {
                InboxDestination(owner: owner, note: note)
            }
        }
        .task(id: RequestKey(filter: filter, active: phase == .active)) {
            guard phase == .active else { return }
            await refresh()
        }
        .refreshable { if !updating { await refresh() } }
    }

    private func current() async -> Bool {
        let id = await park.client.userID
        return !Task.isCancelled && id == owner && park.profile?.id == owner
    }

    private func refresh(cursor: String? = nil) async {
        let scope = filter
        if let cursor, cursor != nextCursor || scope != loadedFilter { return }
        if scope != loadedFilter {
            items = []
            nextCursor = nil
            failure = nil
        }
        revision += 1
        let request = revision
        loading = true
        defer { if request == revision { loading = false } }
        guard await current() else { return }
        do {
            let page: InboxPage = try await park.client.request(.notices, query: scope.query(cursor: cursor))
            guard await current(), request == revision, scope == filter else { return }
            if cursor == nil {
                items = page.items.filter { companionNotice($0.kind) }
            } else {
                let known = Set(items.map(\.id))
                items += page.items.filter { companionNotice($0.kind) && !known.contains($0.id) }
            }
            nextCursor = page.next_cursor
            unread = page.unread
            loadedFilter = scope
            failure = nil
        } catch {
            guard await current(), request == revision, scope == filter else { return }
            await report(error)
        }
    }

    @discardableResult
    private func mark(_ id: String?) async -> Bool {
        guard !updating else { return false }
        updating = true
        defer { updating = false }
        guard await current() else { return false }
        do {
            if let id {
                let _: Empty = try await park.client.request(.noticesRead, body: payload(["ids": [id]]))
            } else {
                let _: Empty = try await park.client.request(.noticesReadAll, body: payload())
            }
            guard await current() else { return false }
            let fetching = loading
            // Ignore a concurrent GET that started before this acknowledgement.
            revision += 1
            loading = false
            if let id {
                if let i = items.firstIndex(where: { $0.id == id && !$0.seen }) {
                    items[i].seen = true
                    unread = max(0, unread - 1)
                }
            } else {
                for i in items.indices { items[i].seen = true }
                unread = 0
            }
            if filter.status == "unread" { items.removeAll(where: \.seen) }
            failure = nil
            if id == nil || fetching || filter != loadedFilter || (items.isEmpty && nextCursor != nil) {
                await refresh()
            }
            return true
        } catch {
            guard await current() else { return false }
            await report(error)
            return false
        }
    }

    private func report(_ error: Error) async {
        if (error as? APIError)?.error.code == "SESSION_EXPIRED" {
            revision += 1
            items = []
            nextCursor = nil
            unread = 0
            loadedFilter = nil
            loading = false
            selection = nil
            failure = String(localized: "signInAgain")
            await park.load()
        } else {
            failure = error.localizedDescription
        }
    }
}

private struct InboxRow: View {
    let note: Note
    let pet: Resident?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: note.icon).frame(width: 28).foregroundStyle(.tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(note.title(for: pet)).fontWeight(note.seen ? .regular : .semibold)
                if let pet, note.kind != "diary.ready" { Text(pet.name).font(.subheadline) }
                HStack {
                    Text(inboxText(note.category))
                    Text(note.date, format: .dateTime.year().month().day().hour().minute())
                }.font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if !note.seen { Circle().fill(.tint).frame(width: 8, height: 8) }
            if note.opensDetail { Image(systemName: "chevron.right").foregroundStyle(.secondary).font(.caption) }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(inboxText(note.seen ? "read" : "unread"))
    }
}

private struct InboxDestination: View {
    let owner: String
    let note: Note
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var receipt: Receipt?
    @State private var failure: String?
    @State private var loading = true

    var body: some View {
        Group {
            if park.profile?.id != owner {
                ContentUnavailableView("signInAgain", systemImage: "lock")
            } else if ["aquatic.changed","aquatic.ended"].contains(note.kind) {
                AquaticFollows(owner:owner)
            } else if note.kind == "ticket.updated" {
                TicketThread(owner:owner, ticketID:note.ref)
            } else if note.kind=="adoption.released" {
                AdoptionReleaseView(certificate: note.ref)
            } else if note.kind=="resident.departed" {
                ScrollView { ResidentMemorial(petID:note.ref).padding() }
            } else if note.kind.hasPrefix("anniversary.") {
                AnniversaryDetail(id:note.ref)
            } else if note.kind.hasPrefix("poll.") {
                PollDetail(pollID: note.ref)
            } else if ["diary.ready","meal.soon","meal.changed","resident.appeared"].contains(note.kind) {
                if let pet = note.resident(in: park.pets) {
                    if note.kind == "diary.ready" { DiaryView(pet: pet) }
                    else if pet.aquatic != nil { AquaticFollows(owner:owner) }
                    else { Room(pet: pet) }
                } else { missing }
            } else if let receipt {
                ReceiptView(receipt: receipt)
            } else if loading {
                ProgressView()
            } else { missing }
        }
        .task(id: phase) {
            guard phase == .active, !note.opensDirectly else { return }
            await load()
        }
    }

    private var missing: some View {
        ContentUnavailableView {
            Label(inboxText("unavailable"), systemImage: "tray")
        } description: {
            if let failure { Text(failure) }
        } actions: {
            if failure != nil { Button("retry") { Task { await load() } } }
        }
    }

    private func load() async {
        loading = true
        failure = nil
        defer { loading = false }
        guard await park.client.userID == owner, park.profile?.id == owner else { return }
        do {
            if ["receipt.ready","aquatic.observed"].contains(note.kind) {
                let result: Items<Receipt> = try await park.client.request(.receipts)
                guard !Task.isCancelled, await park.client.userID == owner, park.profile?.id == owner else { return }
                receipt = result.items.first { $0.id == note.ref }
            }
        } catch {
            guard !Task.isCancelled, park.profile?.id == owner, await park.client.userID == owner else { return }
            receipt = nil
            if (error as? APIError)?.error.code == "SESSION_EXPIRED" {
                failure = String(localized: "signInAgain")
                await park.load()
            } else {
                failure = error.localizedDescription
            }
        }
    }
}
