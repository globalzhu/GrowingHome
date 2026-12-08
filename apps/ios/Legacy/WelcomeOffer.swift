import SwiftUI
import Security

private func welcomeText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "WelcomeOffer", comment: "")
}

// This installation key is independent of the signed-in account. Never clear
// it with session credentials or replace it when the keychain is unavailable.
private actor WelcomeInstallation {
    static let shared = WelcomeInstallation()
    private enum StorageError: Error { case unavailable }

    func key() throws -> String {
        let match: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "growinghome.welcome",
            kSecAttrAccount as String: "installation-v1",
            kSecAttrSynchronizable as String: false
        ]
        var query = match
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        let data: Data
        if status == errSecSuccess, let existing = result as? Data, existing.count == 32 {
            data = existing
        } else if status == errSecItemNotFound {
            var bytes = [UInt8](repeating: 0, count: 32)
            guard SecRandomCopyBytes(kSecRandomDefault, 32, &bytes) == errSecSuccess else {
                throw StorageError.unavailable
            }
            data = Data(bytes)
            var insert = match
            insert[kSecValueData as String] = data
            insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else { throw StorageError.unavailable }
        } else {
            throw StorageError.unavailable
        }
        return data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

struct WelcomeOffer: View {
    let pet: Resident
    let onOrdered: (Order) -> Void
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var scene
    @State private var offer: Offer?
    @State private var token = ""
    @State private var answer = ""
    @State private var issue: String?
    @State private var busy = false
    @State private var revision = 0

    private struct Credential: Decodable { let device_token: String }
    private struct Offer: Decodable {
        let state: String
        let slot_id, day, challenge_id, order_id, order_state: String?
        let left, right: Int?
        let tomorrow: Bool?
    }
    private var parsed: Int? {
        guard !answer.isEmpty, answer.utf16.count <= 2, answer.allSatisfy({ $0.isNumber }),
              let value = Int(answer), (0...99).contains(value) else { return nil }
        return value
    }

    private func load() async {
        guard !busy else { return }
        revision += 1
        let current = revision
        guard !park.offline, let owner = park.profile?.id, scene == .active else { return }
        issue = nil
        do {
            let installation = try await WelcomeInstallation.shared.key()
            guard !Task.isCancelled, park.profile?.id == owner, current == revision else { return }
            let credential: Credential = try await park.client.request(
                .welcomeDevice, body: payload(["installation": installation]))
            guard !Task.isCancelled, park.profile?.id == owner, current == revision else { return }
            let fresh: Offer = try await park.client.request(
                .welcomeOffer, id: pet.id, body: payload(["device_token": credential.device_token]))
            guard !Task.isCancelled, park.profile?.id == owner, current == revision else { return }
            if fresh.challenge_id != offer?.challenge_id { answer = "" }
            offer = fresh
            token = credential.device_token
        } catch {
            guard !Task.isCancelled, park.profile?.id == owner, current == revision else { return }
            offer = nil
            issue = message(error)
        }
    }

    private func message(_ error: Error) -> String {
        switch (error as? APIError)?.error.code {
        case "WELCOME_CHALLENGE_LOCKED", "WELCOME_RATE_LIMIT": welcomeText("slow")
        case "WELCOME_ANSWER_INVALID": welcomeText("answerAgain")
        case "WELCOME_CHALLENGE_EXPIRED": welcomeText("expired")
        case "SPONSOR_ALREADY_USED": welcomeText("used")
        case "MEAL_SLOT_FULL", "SLOT_CLOSED", "SPONSOR_DAILY_LIMIT": welcomeText("changed")
        case "PET_UNAVAILABLE", "WELCOME_UNAVAILABLE": welcomeText("unavailable")
        default: welcomeText("retryInfo")
        }
    }

    private func reserve(_ item: Offer) async {
        guard !busy, !park.offline, let owner = park.profile?.id else { return }
        busy = true
        defer { busy = false }
        revision += 1
        issue = nil
        do {
            let order: Order
            if let id = item.order_id {
                order = try await park.client.request(.order, id: id)
            } else {
                guard let slot = item.slot_id, let challenge = item.challenge_id,
                      let parsed, !token.isEmpty else { return }
                let proof: [String: Any] = ["device_token": token, "challenge_id": challenge, "answer": parsed]
                order = try await park.client.request(.createOrder,
                    body: payload(["slot_id": slot, "sponsored": true, "welcome": proof]), key: "welcome-" + challenge)
            }
            guard park.profile?.id == owner, !Task.isCancelled else { return }
            if ["paid", "served"].contains(order.state) {
                onOrdered(order)
                busy = false
                await load()
            } else {
                offer = nil
                issue = welcomeText("notServed")
            }
        } catch {
            guard !Task.isCancelled, park.profile?.id == owner else { return }
            issue = message(error)
            answer = ""
            if (error as? APIError)?.error.code != "WELCOME_ANSWER_INVALID" { offer = nil }
        }
    }

    @ViewBuilder private func content(_ item: Offer) -> some View {
        switch item.state {
        case "available":
            if let left = item.left, let right = item.right, let date = item.day {
                Text(String(format: welcomeText(item.tomorrow == true ? "tomorrow" : "today"), pet.name))
                    .font(.headline)
                if item.tomorrow == true {
                    Text(String(format: welcomeText("scheduled"), date)).font(.subheadline)
                }
                Text(welcomeText("limits")).font(.footnote).foregroundStyle(.secondary)
                Text(welcomeText("challenge")).font(.caption)
                HStack {
                    Text("\(left) + \(right) =").font(.title3.monospacedDigit())
                    TextField(welcomeText("answer"), text: $answer)
                        #if os(iOS)
                        .keyboardType(.numberPad)
                        #endif
                        .textFieldStyle(.roundedBorder).frame(maxWidth: 90)
                        .accessibilityLabel(welcomeText("answer"))
                }
                Button(welcomeText(item.tomorrow == true ? "reserve" : "send")) {
                    Task { await reserve(item) }
                }.buttonStyle(.borderedProminent).disabled(busy || parsed == nil)
            }
        case "used":
            if item.order_id != nil, let state = item.order_state, ["paid", "served"].contains(state) {
                if let date = item.day {
                    Text(String(format: welcomeText("claimed"), date)).font(.subheadline)
                }
                Button(welcomeText("check")) { Task { await reserve(item) } }.buttonStyle(.bordered)
            } else { Text(welcomeText("used")).font(.subheadline).foregroundStyle(.secondary) }
        default:
            Text(welcomeText(item.state == "full" ? "full" : "unavailable"))
            Button(welcomeText("refresh")) { Task { await load() } }.buttonStyle(.bordered)
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(welcomeText("title"), systemImage: "gift.fill").font(.subheadline.bold()).foregroundStyle(.green)
            if park.offline { Text(welcomeText("offline")) }
            else if let offer { content(offer) }
            else if issue == nil { ProgressView() }
            if let issue {
                Text(issue).font(.footnote).foregroundStyle(.secondary)
                if offer == nil {
                    Button(welcomeText("refresh")) { Task { await load() } }.buttonStyle(.bordered)
                }
            }
            if busy { ProgressView() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16).background(.green.opacity(0.07), in: .rect(cornerRadius: 18))
        .disabled(busy || park.offline)
        .task(id: "\(park.profile?.id ?? "")/\(pet.id)/\(park.offline)/\(scene == .active)") { await load() }
        .onChange(of: park.profile?.id) { _,_ in token = ""; offer = nil; issue = nil; answer = "" }
    }
}
