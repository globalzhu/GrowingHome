import AVFoundation
import SwiftUI

struct KeeperPlanEditor: View {
  let pet, token: String
  let plan: KeeperPlan
  let submit: (KeeperPlan.Edit) async -> Void
  let stale: () async -> Void
  @State private var draft: KeeperPlan.Draft
  @State private var prompt = ""
  @State private var rounds: [Round] = []
  @State private var generating = false
  @State private var sending = false
  @State private var confirming = false
  @State private var problem: String?
  @State private var request: Task<Void, Never>?
  @StateObject private var speech = KeeperDictation()
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var phase
  @FocusState private var typing: Bool

  private struct Round: Identifiable {
    let id = UUID()
    let text: String
    let preview: KeeperPlan.Preview
  }
  init(pet: String, token: String, plan: KeeperPlan, submit: @escaping (KeeperPlan.Edit) async -> Void,
       stale: @escaping () async -> Void) {
    self.pet = pet; self.token = token; self.plan = plan; self.submit = submit; self.stale = stale
    _draft = State(initialValue: plan.draft)
  }

  private var message: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var locked: Bool { generating || sending || speech.active }
  private var noteLimit: Int { plan.canEdit ? 180 : 180 - draft.summary(pump: plan.hasPump).utf16.count - 1 }
  private var valid: Bool { draft.validTimes && draft.note.utf16.count <= noteLimit }
  private var saveTitle: String { plan.canEdit ? (plan.requiresConsent ? "确认变更" : "保存计划") : "提交调整建议" }
  private var saveMessage: String {
    "\(plan.unit) · 北京时间\n\(draft.suggestion(pump: plan.hasPump))\n\(plan.saveImpact)"
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { reader in
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            timing
            assistant
            if let latest = rounds.last {
              VStack(alignment: .leading, spacing: 12) {
                CareHeading("小比兜的草案 · 第 \(rounds.count) 轮", "sparkles")
                reply(latest)
                if rounds.count > 1 {
                  DisclosureGroup("前面的调整") {
                    ForEach(rounds.dropLast().reversed()) { round in reply(round) }
                  }
                }
              }.petPanel().id("latest")
            }
            footer
          }.padding(.horizontal, 16).padding(.vertical, 12)
        }
        .onChange(of: rounds.count) {
          if rounds.last != nil { withAnimation { reader.scrollTo("latest", anchor: .top) } }
        }
        .scrollDismissesKeyboard(.interactively).background(PetPalette.canvas)
      }
      .navigationTitle(plan.canEdit ? "调整关爱计划" : "提出调整建议")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(sending) }
        ToolbarItemGroup(placement: .keyboard) { Spacer(); Button("收起") { typing = false } }
      }
      .confirmationDialog(saveTitle, isPresented: $confirming, titleVisibility: .visible) {
        Button(saveTitle) { commit() }
        Button("再看看", role: .cancel) {}
      } message: {
        Text(saveMessage)
      }
    }.interactiveDismissDisabled(sending).tint(PetPalette.accent).foregroundStyle(PetPalette.text)
      .onDisappear { request?.cancel(); speech.cancel() }
      .onChange(of: phase) {
        if phase == .background || (phase == .inactive && speech.phase == .listening) { speech.cancel() }
      }
      .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
        if let type = event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
           type == AVAudioSession.InterruptionType.began.rawValue { speech.cancel() }
      }
  }

  private var timing: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(plan.unit).font(.headline)
        Spacer()
        Text("每日 · 北京时间").font(.footnote).foregroundStyle(PetPalette.secondary)
      }
      VStack(alignment: .leading, spacing: 8) {
        CareDaylight(draft: draft).padding(.bottom, 8)
        time("开灯", $draft.lightOn, icon: "sun.max.fill", id: "on")
        Divider()
        time("关灯", $draft.lightOff, icon: "moon.fill", id: "off")
        if let notice = plan.baskingNotice {
          Text(notice).font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        if plan.hasPump {
          Divider()
          time("开启打氧泵", $draft.oxygenAt, icon: "bubbles.and.sparkles.fill", id: "oxygen")
          Text("到点检查并按需开启，夜间不停氧。").font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        Divider()
        time("喂养观察", $draft.mealAt, icon: "fork.knife", id: "meal")
        Text("可选 06:00–22:00，光照 8–12 小时。喂养需人工完成。")
          .font(.footnote).foregroundStyle(draft.validTimes ? PetPalette.secondary : PetPalette.danger)
        Divider().padding(.vertical, 2)
        TextField("共享备注（选填）", text: $draft.note, axis: .vertical)
          .lineLimit(1...5).focused($typing).accessibilityIdentifier("keeper.plan.note")
        Text("\(draft.note.utf16.count) / \(noteLimit)").font(.caption)
          .foregroundStyle(draft.note.utf16.count > noteLimit ? PetPalette.danger : PetPalette.secondary)
          .frame(maxWidth: .infinity, alignment: .trailing)
      }.petPanel().disabled(locked)
    }
  }

  private func time(_ title: String, _ text: Binding<String>, icon: String, id: String) -> some View {
    // Fixed day in Beijing. Neither travel nor DST on the phone shifts a unit's day.
    let day = Date(timeIntervalSinceReferenceDate: -8 * 3600)
    let selection = Binding<Date>(get: {
      day.addingTimeInterval(Double((KeeperPlan.Draft.minutes(text.wrappedValue) ?? 480) * 60))
    }, set: { date in
      let minute = Int((date.timeIntervalSince(day) / 60).rounded())
      text.wrappedValue = String(format: "%02d:%02d", minute / 60, minute % 60)
    })
    return DatePicker(selection: selection, in: day.addingTimeInterval(6 * 3600)...day.addingTimeInterval(22 * 3600),
                      displayedComponents: .hourAndMinute) {
      HStack(spacing: 8) {
        Image(systemName: icon).foregroundStyle(PetPalette.accent).frame(width: 24).accessibilityHidden(true)
        Text(title).font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
      }
    }
    .environment(\.timeZone, KeeperClock.zone).environment(\.locale, Locale(identifier: "zh_CN"))
    .datePickerStyle(.compact).frame(minHeight: 44).accessibilityIdentifier("keeper.plan.time." + id)
  }

  private var assistant: some View {
    VStack(alignment: .leading, spacing: 12) {
      CareHeading("和小比兜一起调整", "sparkles")
      TextField(rounds.isEmpty ? "例如，晚一小时开灯，保持光照时长" : "接着调整这一版，例如，喂养观察也推迟半小时",
                text: $prompt, axis: .vertical)
        .lineLimit(2...6).padding(12).background(PetPalette.canvas, in: .rect(cornerRadius: 12)).focused($typing).disabled(locked).accessibilityIdentifier("keeper.plan.prompt")
      HStack(spacing: 8) {
        Button {
          typing = false
          if speech.phase == .listening { speech.stop() }
          else {
            let original = message
            Task { await speech.start { prompt = original.isEmpty ? $0 : original + "，" + $0 } }
          }
        } label: {
          Label(speech.label, systemImage: speech.phase == .listening ? "stop.circle.fill" : "mic.fill")
            .frame(minHeight: 32)
        }.disabled(generating || sending || speech.phase == .requesting || speech.phase == .finishing)
          .accessibilityIdentifier("keeper.plan.voice")
        Spacer(minLength: 0)
        Text("\(message.utf16.count) / 400").font(.caption).foregroundStyle(
          message.utf16.count > 400 ? PetPalette.danger : PetPalette.secondary)
      }.buttonStyle(.bordered)
      if let issue = speech.issue { Text(issue).font(.footnote).foregroundStyle(PetPalette.warning) }
      if let problem { Text(problem).font(.footnote).foregroundStyle(PetPalette.danger) }
      Button { generate() } label: {
        HStack {
          if generating { ProgressView() } else { Image(systemName: "sparkles") }
          Text(generating ? "小比兜正在调整…" : rounds.isEmpty ? "生成草案" : "继续调整草案")
        }.frame(maxWidth: .infinity, minHeight: 34)
      }.buttonStyle(.bordered).disabled(locked || message.isEmpty || message.utf16.count > 400 ||
                                      !draft.validTimes || draft.note.utf16.count > 180)
        .accessibilityIdentifier("keeper.plan.preview")
      Text("中文语音最长 30 秒，优先在本机识别，必要时由 Apple 转写。仅在生成草案时向后台发送文字和草稿。")
        .font(.caption).foregroundStyle(PetPalette.secondary)
    }.petPanel()
  }

  private func reply(_ round: Round) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("我说  " + round.text).font(.footnote).foregroundStyle(PetPalette.secondary)
      Text(round.preview.draft.summary(pump: plan.hasPump)).font(.headline).monospacedDigit()
      if !round.preview.note.isEmpty { Text(round.preview.note).font(.subheadline) }
      Text(round.preview.explanation).font(.subheadline)
      Text("模型 · " + round.preview.model).font(.caption).foregroundStyle(PetPalette.secondary)
      if round.id == rounds.last?.id {
        Text(draft == round.preview.draft ? "已填入草稿，可继续对话或手动修改。尚未提交。" : "你已手动修改，确认时请核对最新时间和备注。")
          .font(.footnote.bold()).foregroundStyle(PetPalette.leafInk)
      }
    }.padding(.vertical, 5)
  }

  private var footer: some View {
    VStack(spacing: 8) {
      if !draft.validTimes {
        Text("请将连续光照时长调至 8–12 小时。").font(.footnote).foregroundStyle(PetPalette.danger)
      } else if draft.note.utf16.count > noteLimit {
        Text("请将备注缩短到 \(noteLimit) 字以内。").font(.footnote).foregroundStyle(PetPalette.danger)
      } else if !message.isEmpty {
        Text("请先生成草案，或清空未提交的要求。").font(.footnote).foregroundStyle(PetPalette.secondary)
      } else if draft != plan.draft {
        Text(plan.saveImpact).font(.footnote).foregroundStyle(PetPalette.secondary).frame(maxWidth: .infinity, alignment: .leading)
      }
      Button { confirming = true } label: {
        Text(sending ? "正在提交…" : saveTitle).frame(maxWidth: .infinity)
      }.buttonStyle(PetActionStyle())
        .disabled(!valid || locked || !message.isEmpty || draft == plan.draft)
        .accessibilityIdentifier("keeper.plan.save")
    }.padding(.bottom, 12)
  }

  private func generate() {
    guard !locked, !message.isEmpty else { return }
    typing = false; problem = nil; generating = true
    let text = message
    request = Task {
      defer { generating = false }
      do {
        let preview = try await PetService.shared.previewPlan(pet: pet, token: token, plan: plan, draft: draft, text: text)
        try Task.checkCancellation()
        rounds.append(Round(text: text, preview: preview))
        draft = preview.draft; prompt = ""
      } catch {
        guard !Task.isCancelled else { return }
        switch error {
        case PetService.Issue.api("CONFLICT"), PetService.Issue.api("FORBIDDEN"): await stale()
        case PetService.Issue.api("SLOW_DOWN"): problem = "调整太频繁，请稍后重试或手动修改。"
        case PetService.Issue.api("MODEL_UNAVAILABLE"): problem = "后台模型暂不可用。可稍后重试，或清空要求后手动修改。"
        case PetService.Issue.api("INVALID_PROPOSAL"), PetService.Issue.api("INVALID_DRAFT"):
          problem = "这次草案未通过校验，已保留原安排。请换种说法或手动修改。"
        case PetService.Issue.api("INPUT"): problem = "请检查时间范围、备注和输入内容。"
        case PetService.Issue.api("SIGN_IN"): problem = "登录已过期，请重新登录。"
        default: problem = "小比兜暂时无法生成有效草案。已保留当前安排，可重试或清空要求后手动修改。"
        }
      }
    }
  }

  private func commit() {
    guard !locked, valid, message.isEmpty, draft != plan.draft, plan.canEdit || plan.canSuggest else { return }
    sending = true
    let edit: KeeperPlan.Edit = plan.canEdit ? .save(draft) : .suggest(draft.suggestion(pump: plan.hasPump))
    Task { await submit(edit); sending = false }
  }
}
