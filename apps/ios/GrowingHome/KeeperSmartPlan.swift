import SwiftUI

extension KeeperPlan {
  // Reviewers see the same device consequences as the author, including
  // whether an existing schedule will be replaced or left independent.
  func smartImpact(_ settings: Smart, start: Bool) -> String {
    let feeder = painted?.feeder
    if !start {
      let total = settings.feed ? feeder.map { $0.dailyTarget(settings.portions) + "。\n" } ?? "" : ""
      return total + "生效后暂停设备联动，灯具保持当前状态，请核对关灯安排。"
        + (feeder?.linked == true ? "关联投喂也会暂停。" : "独立喂食计划不变。")
    }
    let lamps = "启用前请核对 S3 照明、S4 晒背及本地过热关断保护。加热棒不参与。"
    guard settings.feed else {
      return lamps + (feeder?.linked == true ? "关联投喂将暂停。" : "独立喂食计划不变。")
    }
    let old = feeder?.automatic == true ? "将替换原定时安排（\(feeder?.schedule ?? "")）。" : ""
    let total = feeder?.dailyTarget(settings.portions) ?? "投喂时长待核实"
    return lamps + "\n" + old + total + "。全缸分食，关闭远程手喂。"
  }
}

struct KeeperSmartOverview: View {
  let plan: KeeperPlan
  let painted: KeeperPlan.Painted
  let edit: () -> Void
  let pause: () -> Void
  private var draft: KeeperPlan.Draft { plan.smart == nil ? painted.recommended.draft(note: plan.note) : plan.draft }
  private var settings: KeeperPlan.Smart { plan.smart ?? painted.recommended.smart }
  private var running: Bool { plan.smart != nil && plan.enabled }
  private var status: String {
    if plan.smart == nil { return "推荐作息" }
    if !running { return "已暂停" }
    if !plan.ready || !painted.baskReady { return "等待设备" }
    if settings.feed && (painted.hold || painted.feeder?.active != true) { return "投喂未联动" }
    return "已启用"
  }

  private func line(_ symbol: String, _ name: String, _ value: String, _ reason: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol).font(.subheadline.bold()).foregroundStyle(PetPalette.accent)
        .frame(width: 34, height: 34).background(PetPalette.bar, in: Circle()).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 5) {
        CareRow {
          Text(name).font(.subheadline.bold())
          Text(value).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(PetPalette.leafInk)
        }
        Text(reason).font(.footnote).foregroundStyle(PetPalette.secondary)
      }
    }.fixedSize(horizontal: false, vertical: true).accessibilityElement(children: .combine)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          VStack(alignment: .leading, spacing: 4) {
            Text(plan.unit).font(.title3.bold())
            Text("\(plan.species) · \(plan.age) · 北京时间").font(.footnote).foregroundStyle(PetPalette.secondary)
          }
          Spacer(minLength: 2)
          CareBadge(title: status, color: running ? PetPalette.positive : PetPalette.accent)
        }
        CareDaylight(draft: draft)
        if plan.smart == nil {
          Text(plan.enabled ? "以下是东锦推荐作息。确认变更前，原计划继续执行。" : "按东锦的日间活动习性拟定，尚未启用。")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        } else if !plan.ready || !painted.baskReady {
          Text("请核对插排与晒背灯的安装和读数。").font(.footnote).foregroundStyle(PetPalette.warning)
        }
        if painted.canEdit && plan.pending == nil {
          Button(action: edit) {
            Label(plan.smart == nil ? "调整并采用推荐计划" : plan.enabled ? "调整计划" : "调整或启用计划",
                  systemImage: "slider.horizontal.3").frame(maxWidth: .infinity)
          }.buttonStyle(PetActionStyle()).accessibilityIdentifier("keeper.smart.edit")
        }
        if running && plan.canEnable {
          Button(action: pause) {
            Label("暂停自动执行", systemImage: "pause.fill").font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 44)
          }.buttonStyle(.bordered).accessibilityIdentifier("keeper.plan.pause")
        }
      }.padding(16).background(LinearGradient(colors: [PetPalette.profileGlow, PetPalette.surface],
          startPoint: .topLeading, endPoint: .bottomTrailing), in: .rect(cornerRadius: 20))

      VStack(alignment: .leading, spacing: 12) {
        CareHeading("为什么这样安排", "sparkles")
        line("lightbulb.fill", "照明灯", "\(draft.lightOn)–\(draft.lightOff)", painted.lightReason)
        Divider()
        line("sun.max.fill", "晒背灯", "\(settings.baskOn)–\(settings.baskOff)", painted.baskReason)
        Divider()
        line("bubbles.and.sparkles", "氧气泵", "\(draft.oxygenAt) 检查并按需开启", painted.oxygenReason)
        Divider()
        line("fork.knife", "喂食器", settings.mealLabel(draft), painted.feedReason)
        if let feeder = painted.feeder {
          if settings.feed { Text(feeder.dailyTarget(settings.portions)).font(.footnote.bold()) }
          Text((feeder.linked ? "关联投喂" : "独立喂食器") + " · " + feeder.schedule).font(.footnote.bold())
          Text(feeder.reason).font(.footnote).foregroundStyle(feeder.ready ? PetPalette.secondary : PetPalette.warning)
        } else {
          Text("喂食器尚未配置，请联系管理员。").font(.footnote).foregroundStyle(PetPalette.warning)
        }
        Label("加热棒不参与计划，氧气泵不自动关闭。", systemImage: "shield.checkered")
          .font(.footnote.weight(.medium)).foregroundStyle(PetPalette.leafInk)
      }.frame(maxWidth: .infinity, alignment: .leading).petPanel()
    }
  }
}

struct KeeperSmartEditor: View {
  let plan: KeeperPlan
  let painted: KeeperPlan.Painted
  let submit: (KeeperPlan.Edit) async -> Void
  @State private var draft: KeeperPlan.Draft
  @State private var settings: KeeperPlan.Smart
  @State private var lampChecked = false
  @State private var mealChecked = false
  @State private var start = false
  @State private var confirming = false
  @State private var sending = false
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var type

  init(plan: KeeperPlan, painted: KeeperPlan.Painted, submit: @escaping (KeeperPlan.Edit) async -> Void) {
    self.plan = plan; self.painted = painted; self.submit = submit
    _settings = State(initialValue: plan.smart ?? painted.recommended.smart)
    _draft = State(initialValue: plan.smart == nil ? painted.recommended.draft(note: plan.note) : plan.draft)
  }
  private var issue: String? {
    if draft.note.utf16.count > 180 { return "共享备注最多 180 字。" }
    return settings.issue(draft, feeder: painted.feeder)
  }
  private var mayStart: Bool {
    issue == nil && plan.startIssue(settings) == nil && lampChecked && (!settings.feed || mealChecked)
  }
  private var saveLabel: String { plan.enabled ? "保存并暂停执行" : "仅保存计划" }
  private var startLabel: String { plan.enabled && plan.smart != nil ? "保存并继续执行" : "保存并启用" }
  private var confirmMessage: String {
    var lines = [plan.unit + " · 北京时间", settings.summary(draft), plan.smartImpact(settings, start: start)]
    if plan.requiresConsent { lines.append("需所有认养人同意后生效。") }
    return lines.joined(separator: "\n")
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(plan.unit).font(.headline)
              Text("同缸共享 · 北京时间").font(.footnote).foregroundStyle(PetPalette.secondary)
            }
            Spacer(minLength: 2)
            Button("填入推荐") {
              draft = painted.recommended.draft(note: draft.note)
              settings = painted.recommended.smart
              lampChecked = false; mealChecked = false
            }.buttonStyle(.bordered).accessibilityIdentifier("keeper.smart.reset")
          }
          timing
          feeding
          actions
        }.padding(16).disabled(sending)
      }
      .background(PetPalette.canvas).scrollDismissesKeyboard(.interactively)
      .navigationTitle("调整智能饲养计划").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(sending) } }
      .confirmationDialog(start ? startLabel : saveLabel, isPresented: $confirming, titleVisibility: .visible) {
        Button(start ? "确认启用" : "确认保存") { commit() }
        Button("再看看", role: .cancel) {}
      } message: {
        Text(confirmMessage)
      }
    }.interactiveDismissDisabled(sending).tint(PetPalette.accent).foregroundStyle(PetPalette.text)
  }

  private var timing: some View {
    VStack(alignment: .leading, spacing: 10) {
      CareHeading("照明与晒背", "sun.max.fill")
      CareDaylight(draft: draft)
      careTime("打开照明灯", $draft.lightOn, icon: "lightbulb.fill", id: "on")
      careTime("关闭照明灯", $draft.lightOff, icon: "moon.fill", id: "off")
      Text("每天照明 10–12 小时，晒背时段应在照明时段内。").font(.footnote).foregroundStyle(PetPalette.secondary)
      Divider()
      careTime("打开晒背灯", $settings.baskOn, icon: "sunrise.fill", id: "baskOn")
      careTime("关闭晒背灯", $settings.baskOff, icon: "sunset.fill", id: "baskOff")
      Divider()
      careTime("检查氧气泵", $draft.oxygenAt, icon: "bubbles.and.sparkles", id: "oxygen")
      Text("已关闭时才会开启，夜间不自动停氧。加热棒保持原状。").font(.footnote).foregroundStyle(PetPalette.secondary)
    }.petPanel()
  }

  private var gap: Int { max(60, painted.feeder?.minGapMinutes ?? 60) }
  private var limit: Int { painted.feeder?.portionLimit ?? 4 }
  private func addPortion() {
    guard settings.portions < limit else { return }
    let prev = KeeperPlan.Draft.minutes(settings.extraTimes.last ?? draft.mealAt) ?? 600
    let minute = min(1320, prev + max(120, gap))
    settings.extraTimes.append(String(format: "%02d:%02d", minute / 60, minute % 60))
  }
  private func extraTime(_ index: Int) -> Binding<String> {
    Binding(get: {
      settings.extraTimes.indices.contains(index) ? settings.extraTimes[index] : draft.mealAt
    }, set: { value in
      if settings.extraTimes.indices.contains(index) { settings.extraTimes[index] = value }
    })
  }
  private var portions: some View {
    VStack(alignment: .leading, spacing: 6) {
      careTime("第 1 份", $draft.mealAt, icon: "fork.knife", id: "meal")
      ForEach(settings.extraTimes.indices, id: \.self) { i in
        HStack(spacing: 4) {
          careTime("第 \(i + 2) 份", extraTime(i), icon: "fork.knife", id: "meal\(i + 2)")
          Button {
            if settings.extraTimes.indices.contains(i) { settings.extraTimes.remove(at: i) }
          } label: {
            Image(systemName: "minus.circle").frame(width: 44, height: 44)
          }.accessibilityLabel("删除第 \(i + 2) 份").accessibilityIdentifier("keeper.smart.remove.\(i + 2)")
        }
      }
      if settings.portions < limit {
        Button(action: addPortion) {
          Label("添加一份", systemImage: "plus.circle").frame(minHeight: 44)
        }.accessibilityIdentifier("keeper.smart.add")
      }
      if let feeder = painted.feeder {
        Text(feeder.dailyTarget(settings.portions)).font(.subheadline.bold()).foregroundStyle(PetPalette.leafInk)
      }
      Text("每个投喂日最多 \(limit) 份，间隔至少 \(gap) 分钟。请称量全缸合计出粮量，逐只观察摄食。")
        .font(.footnote).foregroundStyle(PetPalette.secondary)
    }.onChange(of: settings.portions) { mealChecked = false }
  }

  private var feeding: some View {
    VStack(alignment: .leading, spacing: 10) {
      Toggle("联动喂食器", isOn: $settings.feed).font(.headline).accessibilityIdentifier("keeper.smart.feed")
        .onChange(of: settings.feed) {
          mealChecked = false
          if !settings.feed && settings.weekdays.isEmpty { settings.weekdays = painted.recommended.smart.weekdays }
        }
      if settings.feed {
        portions
        Text("投喂日").font(.subheadline.bold())
        LazyVGrid(columns: Array(repeating: .init(.flexible(), spacing: 3), count: type.isAccessibilitySize ? 3 : 7), spacing: 4) {
          ForEach(1...7, id: \.self) { day in
            let selected = settings.weekdays.contains(day)
            let label = KeeperPlan.Smart.days[day - 1]
            Button {
              if selected { settings.weekdays.removeAll { $0 == day } }
              else { settings.weekdays.append(day); settings.weekdays.sort() }
            } label: {
              Text(label).font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(selected ? PetPalette.surface : PetPalette.secondary)
                .background(selected ? PetPalette.accent : PetPalette.canvas, in: .rect(cornerRadius: 10))
            }.buttonStyle(.plain).accessibilityLabel("周" + label)
              .accessibilityAddTraits(selected ? .isSelected : []).accessibilityIdentifier("keeper.smart.day.\(day)")
          }
        }
        Text(painted.feedReason).font(.footnote).foregroundStyle(PetPalette.secondary)
        if let feeder = painted.feeder {
          Text("当前 · " + feeder.schedule + (feeder.duration.map { " · 目标 " + $0 } ?? "")).font(.footnote.bold())
        }
        Text("启用后将替换原投喂安排，关闭远程手喂。请勿额外加餐。")
          .font(.footnote).foregroundStyle(PetPalette.warning)
      } else {
        careTime("观察进食", $draft.mealAt, icon: "fork.knife", id: "meal")
        Text(painted.feeder?.linked == true ? "本计划生效后，关联投喂会暂停。" : "只提醒观察进食。已有独立喂食计划不变。")
          .font(.footnote).foregroundStyle(PetPalette.secondary)
      }
    }.petPanel()
  }

  private var actions: some View {
    VStack(alignment: .leading, spacing: 12) {
      TextField("共享备注（选填）", text: $draft.note, axis: .vertical).lineLimit(1...5).petPanel()
      if let issue { Text(issue).font(.footnote.bold()).foregroundStyle(PetPalette.danger) }
      if let reason = plan.startIssue(settings) {
        Label(reason, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(PetPalette.warning)
      } else {
        VStack(alignment: .leading, spacing: 12) {
          Toggle("已核对晒台温度、灯具位置和本地过热关断保护", isOn: $lampChecked)
            .accessibilityIdentifier("keeper.smart.lampCheck")
          if settings.feed, let duration = painted.feeder?.duration {
            Toggle("已称量每次 \(duration)、每天 \(settings.portions) 份的总量，适合本缸", isOn: $mealChecked)
              .accessibilityIdentifier("keeper.smart.mealCheck")
          }
        }.font(.subheadline).petPanel()
      }
      if plan.canEnable {
        Button { start = true; confirming = true } label: {
          Text(startLabel).frame(maxWidth: .infinity)
        }.buttonStyle(PetActionStyle()).disabled(!mayStart).accessibilityIdentifier("keeper.smart.start")
      }
      Button { start = false; confirming = true } label: {
        Text(saveLabel).frame(maxWidth: .infinity, minHeight: 36)
      }.buttonStyle(.bordered).disabled(issue != nil).accessibilityIdentifier("keeper.smart.save")
      Text("暂停不会立即关灯。请现场确认关灯安排。").font(.footnote).foregroundStyle(PetPalette.secondary)
      if sending { ProgressView("正在提交…") }
    }
  }

  private func commit() {
    guard !sending, issue == nil, !start || mayStart else { return }
    sending = true
    let edit = KeeperPlan.Edit.smart(draft, settings, start: start)
    Task { await submit(edit); sending = false }
  }
}
