import SwiftUI

struct PetAdoption: View {
  let pet: PetChannel
  let timeline: PetTimeline
  let token: String
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    NavigationStack {
      List {
        Section(pet.displayName) {
          Text(pet.adoption ?? "暂不开放")
          if let owner = pet.owner {
            NavigationLink {
              PublicCompanion(person: owner, timeline: timeline, token: token)
            } label: {
              Label(owner.nickname, systemImage: "person.crop.circle")
            }
            .accessibilityIdentifier("adoption.owner")
          } else {
            Text(pet.adoption == "可认养" ? "由管理员确认并登记认养人。" : "目前没有公开的认养人。")
          }
        }
      }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas).navigationTitle("认养信息").toolbar {
        ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() } }
      }
    }
  }
}
struct PublicCompanion: View {
  let person: TrialPerson
  let timeline: PetTimeline
  let token: String
  var body: some View {
    List {
      Section {
        Label(person.nickname, systemImage: "person.crop.circle.fill").font(.title2.bold())
        Text("公开 ID " + person.id).font(.footnote).foregroundStyle(PetPalette.secondary).textSelection(.enabled)
      }
      Section("认养的爱宠") {
        if timeline.nextCursor != nil { ProgressView("正在加载完整目录") }
        ForEach(timeline.groups.filter { $0.petId == nil && $0.owner?.id == person.id }) {
          Text($0.displayName + " · " + $0.species)
        }
      }
      if timeline.me?.id != person.id {
        NavigationLink("发私信") { PetConversation(person: person, token: token) }
          .accessibilityIdentifier("profile.message")
      }
    }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas).navigationTitle("公开主页")
  }
}
struct PetConversation: View {
  let person: TrialPerson
  let token: String
  @State private var lines: [TrialLine] = []
  @State private var draft = ""
  @State private var lastRequest: (String, String)?
  @State private var error: String?
  @State private var sending = false
  @State private var generation = 0
  @FocusState private var composing: Bool
  @Environment(\.scenePhase) private var phase
  var body: some View {
    VStack {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 10) {
            if lines.isEmpty { Text("暂无私信").foregroundStyle(PetPalette.secondary) }
            ForEach(lines) { line in
              HStack {
                if line.mine { Spacer(minLength: 36) }
                Text(line.body).foregroundStyle(PetPalette.text).padding(12).background(
                  line.mine ? PetPalette.bar : PetPalette.surface,
                  in: .rect(cornerRadius: 14))
                if !line.mine { Spacer(minLength: 36) }
              }.id(line.id)
            }
          }.padding()
        }.onChange(of: lines.last?.id) {
          if let id = lines.last?.id { proxy.scrollTo(id, anchor: .bottom) }
        }
      }
      if let error { Text(error).font(.footnote).foregroundStyle(PetPalette.danger) }
      HStack {
        TextField("写私信", text: $draft, prompt: Text("写私信").foregroundColor(PetPalette.secondary), axis: .vertical).textFieldStyle(.roundedBorder).focused(
          $composing
        ).accessibilityIdentifier("dm.text")
        Button {
          Task { await request(send: true) }
        } label: {
          Text("发送").frame(minWidth: 44, minHeight: 44)
        }.buttonStyle(PetActionStyle()).disabled(
          sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || draft.count > 1000
        ).accessibilityIdentifier("dm.send")
      }.padding(.horizontal).padding(.vertical, 8).background(PetPalette.surface)
    }.background(PetPalette.canvas).navigationTitle(person.nickname).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItemGroup(placement: .keyboard) {
          Spacer()
          Button("完成") { composing = false }
        }
      }
      .task(id: phase) {
        guard phase == .active else { return }
        while !Task.isCancelled {
          await request(send: false)
          do { try await Task.sleep(for: .seconds(5)) } catch { return }
        }
      }
  }
  private func request(send: Bool) async {
    guard !sending else { return }
    generation += 1
    let started = generation
    if send { sending = true }
    defer { if send { sending = false } }
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    if send && lastRequest?.0 != text { lastRequest = (text, UUID().uuidString) }
    do {
      let result = try await PetService.shared.chat(
        peer: person.id, token: token, text: send ? text : nil, request: send ? lastRequest?.1 : nil
      )
      if Task.isCancelled || started != generation { return }
      lines = result.items
      error = nil
      if send {
        if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
        lastRequest = nil
        composing = false
      }
    } catch {
      if !Task.isCancelled && started == generation { self.error = "暂时无法同步私信，请重试。" }
    }
  }
}
