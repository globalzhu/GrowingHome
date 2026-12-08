import SwiftUI

private func butlerText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Butler", comment: "")
}

private struct ButlerAnswer: Decodable {
    struct Source: Decodable {
        let kind, detail: String
        let at_ms: Double
    }
    let pet, language, topic, status, answer: String
    let as_of_ms: Double
    let sources: [Source]
}

struct ButlerLink: View {
    let pet: Resident
    var body: some View {
        NavigationLink { AskButler(pet: pet) } label: {
            Label(butlerText("title"), systemImage: "tortoise.fill")
        }
    }
}

private struct AskButler: View {
    let pet: Resident
    @Environment(Park.self) private var park
    var body: some View {
        ButlerConversation(pet: pet).id(park.profile?.id)
    }
}

private struct ButlerConversation: View {
    let pet: Resident
    @Environment(Park.self) private var park
    @State private var question = ""
    @State private var submitted = ""
    @State private var language = ""
    @State private var response: ButlerAnswer?
    @State private var busy = false
    @State private var errorText = ""
    @State private var request: Task<Void, Never>?
    @FocusState private var writing: Bool
    private var input: String { question.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var prompts: [String] {
        var result = ["food", "health", "activity", "diary"]
        if park.profile?.guest == false { result += ["adoption", "weight"] }
        return result
    }
    private func stamp(_ ms: Double) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.setLocalizedDateFormatFromTemplate("yMMMdHm")
        return f.string(from: Date(timeIntervalSince1970: ms / 1000)) + " UTC"
    }
    private func ask(_ text: String) {
        guard !busy, !park.offline, !text.isEmpty, text.utf16.count <= 300, let owner = park.profile?.id else { return }
        writing = false
        busy = true
        errorText = ""
        let answerLanguage = language
        submitted = text
        response = nil
        request = Task {
            defer { if !Task.isCancelled { busy = false } }
            do {
                var fields = ["question": text]
                if !answerLanguage.isEmpty { fields["language"] = answerLanguage }
                let value: ButlerAnswer = try await park.client.request(.ask, id: pet.id, body: payload(fields))
                guard !Task.isCancelled, owner == park.profile?.id, value.pet == pet.id else { return }
                response = value
                if input == text { question = "" }
            } catch {
                guard !Task.isCancelled, owner == park.profile?.id else { return }
                if let api = error as? APIError, api.error.code == "RATE_LIMITED" {
                    errorText = butlerText("rateLimit")
                } else { errorText = butlerText("error") }
            }
        }
    }
    private var editor: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField(butlerText("placeholder"), text: $question, axis: .vertical)
                .lineLimit(1...5).textFieldStyle(.roundedBorder).focused($writing)
            HStack {
                Text("\(input.utf16.count)/300").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button { ask(input) } label: { Label(butlerText("send"), systemImage: "arrow.up.circle.fill") }
                    .disabled(busy || park.offline || input.isEmpty || input.utf16.count > 300 || park.profile == nil)
            }
        }.padding().background(.regularMaterial)
    }
    @ViewBuilder private func evidence(_ result: ButlerAnswer) -> some View {
        if !result.sources.isEmpty {
            Section(butlerText("evidence")) {
                ForEach(Array(result.sources.enumerated()), id: \.offset) { _, source in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            Text(butlerText("source." + source.kind)).font(.subheadline.bold())
                            Spacer()
                            Text(stamp(source.at_ms)).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(verbatim: source.detail).font(.callout)
                    }.padding(.vertical, 3)
                }
                if result.sources.contains(where: { $0.kind == "diary" }) {
                    NavigationLink { DiaryView(pet: pet) } label: { Label(butlerText("readDiary"), systemImage: "book") }
                }
                if result.sources.contains(where: { $0.kind == "activity" }) {
                    NavigationLink { HighlightsView(pet: pet.id) } label: { Label(butlerText("viewClips"), systemImage: "play.rectangle") }
                }
                if park.profile?.guest == false && result.sources.contains(where: { ["weigh_in", "adoption"].contains($0.kind) }) {
                    NavigationLink { ResidentHistory(pet: pet) } label: { Label(butlerText("history"), systemImage: "calendar") }
                }
            }
        }
    }
    var body: some View {
        List {
            Section {
                Label(String(format: butlerText("intro"), pet.name), systemImage: "tortoise.fill").font(.headline)
                Text(butlerText("scope")).foregroundStyle(.secondary).font(.callout)
                Picker(butlerText("language"), selection: $language) {
                    Text(butlerText("auto")).tag("")
                    Text("简体中文", tableName: "Butler").tag("zh-Hans")
                    Text("English", tableName: "Butler").tag("en")
                }.disabled(busy)
            }
            if !submitted.isEmpty {
                Section {
                    Text(verbatim: submitted).font(.headline)
                    if busy { ProgressView(butlerText("checking")) }
                    else if let response {
                        Text(verbatim: response.answer).fixedSize(horizontal: false, vertical: true)
                        Text(butlerText("status." + response.status) + " · " + stamp(response.as_of_ms))
                            .font(.caption).foregroundStyle(.secondary)
                    } else if !errorText.isEmpty {
                        Text(errorText)
                        Button(butlerText("retry")) { ask(submitted) }.disabled(park.offline)
                    }
                }
                if let response { evidence(response) }
            }
            Section(butlerText("suggestions")) {
                ForEach(prompts, id: \.self) { key in
                    let example = butlerText("prompt." + key)
                    Button(example) { ask(example) }
                        .disabled(busy || park.offline || park.profile == nil)
                }
            }
        }
        .safeAreaInset(edge: .bottom) { editor }
        .navigationTitle(butlerText("title"))
        .onDisappear {
            request?.cancel()
            if busy { busy = false; errorText = butlerText("error") }
        }
    }
}
