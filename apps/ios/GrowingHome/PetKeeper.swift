import AVKit
import SwiftUI

struct PetKeeper: View {
  let pet, token: String
  @Environment(\.dismiss) private var dismiss
  @State private var home: KeeperHome?
  @State private var entries: [KeeperHome.Entry] = []
  @State private var olderAvailable = false
  @State private var draft = ""
  @FocusState private var editingQuestion: Bool
  @State private var questionID = UUID()
  @State private var observationID = UUID()
  @State private var observing = false
  @State private var member = ""
  @State private var kind = "meal"
  @State private var meal = "观察到进食"
  @State private var grams = ""
  @State private var busy = false
  @State private var notice = ""
  @State private var reelPlayer: AVPlayer?
  @State private var selectedFilm: String?
  private let api = PetService.shared
  private var members: [String] { home?.members ?? [] }
  private static let labels = [
    "water_temp_1":"水温 1（°C）","water_temp_2":"水温 2（°C）","water_temperature_c":"水温（°C）",
    "air_temp":"气温（°C）","temperature_c":"探头温度（°C）","bask_temp":"晒台温度（°C）",
    "air_humidity":"相对湿度（%）","humidity_percent":"相对湿度（%）","uv_index":"紫外线指数",
    "grams":"实测体重（克）","meal":"进食观察","tds":"溶解性总固体","feeding":"投喂","health":"健康观察","basking":"晒背灯","seconds":"片长（秒）"
  ]
  private func date(_ ms: Double) -> String {
    Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .shortened)
  }
  var body: some View {
    NavigationStack {
      List {
        if let home {
          Section {
            HStack(spacing: 12) { PetSymbol(name: "sun.max.fill"); Text("我在照看" + home.name).font(.title3.bold()) }
            if !members.isEmpty { Text("同缸成员  " + members.joined(separator: "、")) }
            if home.owner, let since = home.since {
              Text(verbatim: "从\(date(since))起，已留下 \(home.count) 条照护记录。")
            }
          }
          films(home)
          if home.owner {
            chat(home)
            observationForm
            journal
          }
        } else if notice.isEmpty { ProgressView("正在读取照护记录") }
        if !notice.isEmpty { Section { Text(notice); Button("重新读取") { Task { await read() } } } }
      }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
        .foregroundStyle(PetPalette.text).tint(PetPalette.accent).scrollDismissesKeyboard(.interactively)
        .navigationTitle("小比兜").toolbar { Button("关闭") { dismiss() } }
        .onChange(of: draft) { questionID = UUID() }
        .onChange(of: [member, kind, meal, grams]) { observationID = UUID() }
        .task { await read() }.refreshable { await read() }.onDisappear { reelPlayer?.pause(); reelPlayer = nil }
    }
  }
  private func films(_ home: KeeperHome) -> some View {
    Section("同缸影像日记") {
      if home.reels.isEmpty { Text("收到连续的摄像头画面后，这里会出现第一段日记。").foregroundStyle(PetPalette.secondary) }
      ForEach(home.reels) { film in
        Button {
          guard let url = URL(string: PetService.apiBase + "/app/v1/" + film.path) else { return }
          reelPlayer?.pause()
          selectedFilm = film.id
          reelPlayer = AVPlayer(url: url)
          reelPlayer?.play()
        } label: {
          Label(date(film.at) + " · " + String(Int(film.seconds.rounded())) + " 秒", systemImage: "play.circle")
        }.accessibilityIdentifier("keeper.film." + film.id)
        if selectedFilm == film.id, let reelPlayer {
          VideoPlayer(player: reelPlayer).aspectRatio(16/9, contentMode: .fit).accessibilityLabel("影像日记播放")
        }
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
  private var canRecord: Bool {
    if busy || (!members.isEmpty && !members.contains(member)) { return false }
    if kind == "meal" { return true }
    guard let g = Double(grams) else { return false }
    return g > 0 && g <= 1_000_000
  }
  private var observationForm: some View {
    Section("个体观察") {
      DisclosureGroup(isExpanded: $observing) {
        if !members.isEmpty {
          Picker("观察对象", selection: $member) {
            Text("请选择").tag("")
            ForEach(members, id: \.self) { Text($0).tag($0) }
          }.accessibilityIdentifier("keeper.observation.member")
        }
        Picker("记录项目", selection: $kind) { Text("进食").tag("meal"); Text("体重").tag("mass") }
        if kind == "meal" {
          Picker("实际看到的情况", selection: $meal) {
            Text("观察到进食").tag("观察到进食")
            Text("观察到拒食").tag("观察到拒食")
            Text("未看清是否进食").tag("未看清是否进食")
          }
        } else {
          TextField("体重（克）",text:$grams, prompt: Text("体重（克）").foregroundColor(PetPalette.secondary)).keyboardType(.decimalPad)
        }
        Button("保存观察") { Task { await observe() } }
          .disabled(!canRecord)
      } label: { Text("记一次观察") }
      .accessibilityIdentifier("keeper.observation.form")
    }
  }
  private var journal: some View {
    Section("照护记录") {
      if entries.isEmpty { Text("正在等第一条现场记录。").foregroundStyle(PetPalette.secondary) }
      ForEach(entries) { entry in
        VStack(alignment: .leading, spacing: 4) {
          let subject = entry.detail["member"]?.display ?? (entry.kind == "individual" && !members.isEmpty ? "未标注成员" : nil)
          Text(entry.heading + (subject.map { " · " + $0 } ?? "")).font(.headline)
          ForEach(entry.detail.keys.filter { $0 != "member" }.sorted(), id: \.self) { k in
            Text((Self.labels[k] ?? k) + "　" + (entry.detail[k]?.display ?? ""))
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
      home = fresh; entries = fresh.memory; olderAvailable = fresh.count > entries.count; notice = ""
    }
    catch { if !Task.isCancelled { notice = "暂时无法读取，请稍后再试。" } }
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
  private func observe() async {
    guard canRecord else { return }
    busy = true
    defer { busy = false }
    do {
      try await api.recordKeeper(pet: pet, member: members.isEmpty ? nil : member, kind: kind,
                                 value: kind == "meal" ? meal : grams, request: observationID, token: token)
      observing = false; grams = ""; member = ""; observationID = UUID()
      await read()
    } catch PetService.Issue.api("MEMBER_REQUIRED") {
      member = ""
      notice = "同缸成员已变化，请重新读取并选择观察对象。"
    } catch { notice = "观察未能确认保存，请刷新后重试。" }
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
