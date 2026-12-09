import SwiftUI

private func anniversaryText(_ key: String, _ arguments: CVarArg...) -> String {
    let template = NSLocalizedString(key, tableName: "Anniversaries", comment: "")
    return arguments.isEmpty ? template : String(format: template, locale: .current, arguments: arguments)
}

private struct FamilyAnniversary: Decodable, Identifiable {
    enum Kind: String, Decodable { case adoption, birthday, arrival }
    let id, pet, name, day: String
    let kind: Kind
    let years: Int?

    var heading: String { anniversaryText(kind.rawValue) }
    var message: String {
        switch kind {
        case .adoption: return anniversaryText("hundred", name)
        case .birthday:
            guard let years, years > 0 else { return name }
            return anniversaryText("birthdayMessage", name, years)
        case .arrival:
            guard let years, years > 0 else { return name }
            return years == 1 ? anniversaryText("firstYear", name) : anniversaryText("arrivalMessage", name, years)
        }
    }
    var icon: String {
        switch kind {
        case .adoption: "heart.fill"
        case .birthday: "birthday.cake.fill"
        case .arrival: "house.fill"
        }
    }
    var color: Color {
        switch kind {
        case .adoption: Color(red: 0.96, green: 0.57, blue: 0.48)
        case .birthday: Color(red: 1, green: 0.78, blue: 0.21)
        case .arrival: Color(red: 0.36, green: 0.72, blue: 0.58)
        }
    }
    var dateLabel: String {
        // The API supplies a calendar day, never a local-midnight instant.
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyy-MM-dd"
        guard let value = formatter.date(from: day) else { return day }
        formatter.locale = .current
        formatter.setLocalizedDateFormatFromTemplate("yyyyMMMMd")
        return formatter.string(from: value)
    }
}

struct AnniversaryCards: View {
    let pet: Resident
    @Environment(Park.self) private var park

    var body: some View {
        Group {
            if let user = park.profile, !user.guest {
                AnniversaryPage(owner: user.id, pet: pet.id, card: nil).id([user.id, pet.id])
            } else {
                ContentUnavailableView("signInAgain", systemImage: "lock")
            }
        }.navigationTitle(anniversaryText("anniversaries"))
    }
}

struct AnniversaryDetail: View {
    let id: String
    @Environment(Park.self) private var park

    var body: some View {
        Group {
            if let user = park.profile, !user.guest {
                AnniversaryPage(owner: user.id, pet: nil, card: id).id([user.id, id])
            } else {
                ContentUnavailableView("signInAgain", systemImage: "lock")
            }
        }.navigationTitle(anniversaryText("detail"))
    }
}

private struct AnniversaryPage: View {
    let owner: String
    let pet, card: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var cards: [FamilyAnniversary] = []
    @State private var loading = true
    @State private var failure: String?
    @State private var requestNumber = 0

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 24) {
                if loading && cards.isEmpty {
                    ProgressView()
                } else if let failure {
                    ContentUnavailableView {
                        Label(anniversaryText("unavailable"), systemImage: "envelope.open")
                    } description: {
                        Text(failure)
                    } actions: {
                        Button("retry") { Task { await load() } }
                    }
                } else if cards.isEmpty {
                    ContentUnavailableView {
                        Label(anniversaryText("empty"), systemImage: "calendar.badge.clock")
                    } description: {
                        Text(anniversaryText("emptyHelp"))
                    }
                } else {
                    ForEach(cards) { item in
                        AnniversaryKeepsake(item: item)
                    }
                }
            }.padding()
        }
        .task(id: phase) { if phase == .active { await load() } }
        .refreshable { await load() }
    }

    private func load() async {
        requestNumber += 1
        let version = requestNumber
        loading = true
        defer { if version == requestNumber { loading = false } }
        guard await park.client.userID == owner, park.profile?.id == owner else { return }
        do {
            let rows: [FamilyAnniversary]
            if let card {
                let value: FamilyAnniversary = try await park.client.request(.anniversaryCard, id: card)
                guard value.id == card else { throw URLError(.cannotParseResponse) }
                rows = [value]
            } else if let pet {
                let result: Items<FamilyAnniversary> = try await park.client.request(.anniversaries, id: pet)
                rows = result.items.filter { $0.pet == pet }
            } else { return }
            guard !Task.isCancelled, await park.client.userID == owner,
                  park.profile?.id == owner, version == requestNumber else { return }
            cards = rows
            failure = nil
        } catch {
            guard !Task.isCancelled, await park.client.userID == owner,
                  park.profile?.id == owner, version == requestNumber else { return }
            cards = []
            if (error as? APIError)?.error.code == "SESSION_EXPIRED" {
                failure = String(localized: "signInAgain")
                await park.load()
            } else {
                failure = anniversaryText("loadError")
            }
        }
    }
}

private struct AnniversaryKeepsake: View {
    let item: FamilyAnniversary
    @State private var exported: Image?

    var body: some View {
        VStack(spacing: 12) {
            paper
            if let exported {
                ShareLink(item: exported, preview: SharePreview(item.heading, image: exported)) {
                    Label(anniversaryText("share"), systemImage: "square.and.arrow.up")
                        .frame(minHeight: 44)
                }
                .accessibilityHint(anniversaryText("privacy"))
            }
        }
        .task(id: item.id) {
            let renderer = ImageRenderer(content: paper.environment(\.dynamicTypeSize, .large)
                .frame(width: 380).padding(18).background(.white))
            renderer.scale = 3
            if let cg = renderer.cgImage { exported = Image(decorative: cg, scale: 1) }
        }
    }

    private var paper: some View {
        VStack(spacing: 20) {
            HStack {
                Label(String(localized: "brand.name"), systemImage: "leaf.fill").font(.headline)
                Spacer()
                Image(systemName: "pawprint.fill").accessibilityHidden(true)
            }
            ZStack {
                Circle().fill(item.color.opacity(0.35))
                Circle().strokeBorder(.white, style: StrokeStyle(lineWidth: 2, dash: [4, 5])).padding(8)
                Image(systemName: item.icon).font(.system(size: 48))
            }.frame(width: 116, height: 116).accessibilityHidden(true)
            Text(item.heading).font(.headline)
            Text(item.message).font(.title.bold()).multilineTextAlignment(.center)
            Text(item.dateLabel).font(.subheadline)
        }
        .padding(24).frame(maxWidth: 440)
        .foregroundStyle(Color(red: 0.10, green: 0.22, blue: 0.19))
        .background {
            RoundedRectangle(cornerRadius: 28)
                .fill(.white)
                .overlay(RoundedRectangle(cornerRadius: 28).fill(item.color.opacity(0.17)))
        }
        .accessibilityElement(children: .combine)
    }
}
