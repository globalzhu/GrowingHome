import SwiftUI

struct PetKeeper: View {
  let channel: PetChannel
  let token: String
  private var pet: String { channel.petIdentity }
  @Environment(\.dismiss) private var dismiss
  @State private var homeSnapshot: KeeperHome?
  @State private var entries: [KeeperHome.Entry] = []
  @State private var olderAvailable = false
  @State private var draft = ""
  @FocusState private var editingQuestion: Bool
  @State private var questionID = UUID()
  @State private var observing = false
  @State private var correcting: KeeperHome.Entry?
  @State private var busy = false
  @State private var notice = ""
  private let api = PetService.shared
  private var members: [String] { homeSnapshot?.members ?? [] }
  private static let labels = [
    "water_temp_1":"水温 1（°C）","water_temp_2":"水温 2（°C）","water_temperature_c":"水温（°C）",
    "air_temp":"气温（°C）","temperature_c":"探头温度（°C）","bask_temp":"晒台温度（°C）",
    "air_humidity":"相对湿度（%）","humidity_percent":"相对湿度（%）","uv_index":"紫外线指数",
    "cm":"实测体长（厘米）","trait":"个体特征","action":"操作","result":"结果",
    "grams":"实测体重（克）","meal":"进食观察","tds":"溶解性总固体","feeding":"投喂","health":"健康观察","mood":"心情推测","confidence":"可信度","basking":"晒背灯","seconds":"片长（秒）"
  ]
  private func date(_ ms: Double) -> String {
    KeeperClock.date(ms)
  }
  private func details(_ entry: KeeperHome.Entry) -> [String] {
    let hidden = ["member", "correctedBy", "corrects", "observedAt", "originalId"]
    return entry.detail.keys.sorted().filter { !hidden.contains($0) }.map { key in
      let label = Self.labels[key] ?? key
      return "\(label)　\(entry.detail[key]?.display ?? "")"
    }
  }
  private func canCorrect(_ entry: KeeperHome.Entry) -> Bool {
    guard entry.kind == "individual", entry.source == "认养人记录", KeeperObservation.kind(for: entry) != nil else { return false }
    let member = entry.detail["member"]?.display
    return members.isEmpty ? member == nil : members.contains(member ?? "")
  }
  var body: some View {
    NavigationStack {
      List {
        if let home = homeSnapshot {
          Section {
            NavigationLink {
              KeeperArchiveView(channel: channel, token: token, home: $homeSnapshot, refresh: read)
            } label: {
              HStack(spacing: 12) {
                PetPortrait(card: channel, primary: nil).frame(width: 60, height: 60).clipShape(Circle())
                VStack(alignment: .leading, spacing: 4) {
                  Text("爱宠档案").font(.caption.weight(.semibold)).foregroundStyle(PetPalette.accent)
                  Text(home.name).font(.title3.bold())
                  Text(KeeperArchiveView.summary(home, channel)).font(.subheadline).foregroundStyle(PetPalette.secondary)
                }
              }.padding(.vertical, 4)
            }.accessibilityIdentifier("keeper.archive")
            NavigationLink {
              KeeperPlanView(channel: channel, token: token)
            } label: {
              HStack(spacing: 12) {
                PetSymbol(name: "calendar.badge.clock")
                VStack(alignment: .leading, spacing: 4) {
                  Text("关爱计划").font(.headline)
                  Text("设备日程 · 健康与心情 · 执行记录").font(.footnote).foregroundStyle(PetPalette.secondary)
                }
              }
            }.accessibilityIdentifier("keeper.plan")
          }.listRowBackground(PetPalette.surface)
          KeeperFilms(reels: home.reels, refresh: read)
          if home.owner {
            chat(home)
            Section("个体观察") {
              DisclosureGroup(isExpanded: $observing) {
                KeeperObservation(pet: pet, token: token, members: members) {
                  observing = false
                  await read()
                }
              } label: { Text("记一次观察") }
                .accessibilityIdentifier("keeper.observation.form")
            }
            journal
          }
        } else if notice.isEmpty { ProgressView("正在读取照护记录") }
        if !notice.isEmpty { Section { Text(notice); Button("重新读取") { Task { await read() } } } }
      }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
        .foregroundStyle(PetPalette.text).tint(PetPalette.accent).scrollDismissesKeyboard(.interactively)
        .navigationTitle("小比兜").navigationBarTitleDisplayMode(.inline).toolbar { Button("关闭") { dismiss() } }
        .onChange(of: draft) { questionID = UUID() }
        .task { await read() }.refreshable { await read() }
        .sheet(item: $correcting) { entry in
          KeeperEntrySheet(pet: pet, token: token, members: members, correction: entry, refresh: read)
        }
    }
  }
  private func chat(_ home: KeeperHome) -> some View {
    Section("问问小比兜") {
      let hint = members.first.map { "例如，" + $0 + "最近多重？" } ?? "想了解它最近的什么情况？"
      TextField(hint, text: $draft, prompt: Text(hint).foregroundColor(PetPalette.secondary), axis: .vertical)
        .focused($editingQuestion)
        .accessibilityIdentifier("keeper.question")
      Button(busy ? "正在查记录…" : "发送问题") {
        editingQuestion = false
        Task { await ask() }
      }
        .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.count > 400)
      ForEach(home.dialogue) { turn in
        VStack(alignment: .leading, spacing: 6) {
          Text(turn.question).font(.headline)
          Text(turn.answer)
          Text(date(turn.at) + " · " + turn.model).font(.caption).foregroundStyle(PetPalette.secondary)
        }
      }
    }
  }
  private var journal: some View {
    Section("照护记录") {
      if entries.isEmpty { Text("正在等第一条现场记录。").foregroundStyle(PetPalette.secondary) }
      ForEach(entries) { entry in
        VStack(alignment: .leading, spacing: 4) {
          let subject = entry.detail["member"]?.display ?? (entry.kind == "individual" && !members.isEmpty ? "未标注成员" : nil)
          Text(entry.heading + (subject.map { " · " + $0 } ?? "")).font(.headline)
          ForEach(details(entry), id: \.self) { Text($0) }
          if case .number(let at) = entry.detail["observedAt"] {
            Text("原观察时间 " + date(at)).font(.caption)
          }
          if entry.detail["correctedBy"] != nil {
            Text("已由新记录更正").font(.caption).foregroundStyle(PetPalette.secondary)
          } else if canCorrect(entry) {
            Button(entry.detail["corrects"] == nil ? "更正观察" : "再次更正") { correcting = entry }
              .font(.subheadline).buttonStyle(.bordered)
              .accessibilityIdentifier("keeper.correct." + entry.id)
          }
          Text(date(entry.at) + " · " + entry.source).font(.caption).foregroundStyle(PetPalette.secondary)
        }
      }
      if olderAvailable { Button("查看更早记录") { Task { await older() } }.disabled(busy) }
    }
  }
  private func read() async {
    do {
      let fresh = try await api.keeper(pet: pet, token: token)
      try Task.checkCancellation()
      homeSnapshot = fresh; entries = fresh.memory; olderAvailable = fresh.count > entries.count; notice = ""
    } catch PetService.Issue.api(let code) where ["SIGN_IN", "NOT_FOUND", "FORBIDDEN"].contains(code) {
      guard !Task.isCancelled else { return }
      homeSnapshot = nil
      entries = []
      notice = code == "SIGN_IN" ? "登录已过期，请重新登录。" : "暂时无法查看这份爱宠档案。"
    } catch { if !Task.isCancelled { notice = "暂时无法读取，请稍后再试。" } }
  }
  private func older() async {
    guard let last = entries.last, !busy else { return }
    busy = true
    defer { busy = false }
    do {
      let page = try await api.keeper(pet: pet, token: token, before: String(Int64(last.at)) + "-" + last.id)
      if !page.owner { await read(); return }
      let existing = Set(entries.map(\.id))
      entries.append(contentsOf: page.memory.filter { !existing.contains($0.id) })
      olderAvailable = page.memory.count == 40 && page.count > entries.count
    } catch { notice = "更早的记录读取失败，请重试。" }
  }
  private func ask() async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      try await api.askKeeper(pet: pet, question: draft, token: token, request: questionID)
      draft = ""
      await read()
    } catch { notice = "问题未能确认送达，请刷新照护记录。" }
  }
}
