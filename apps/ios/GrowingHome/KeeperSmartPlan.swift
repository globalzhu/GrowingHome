import SwiftUI

extension KeeperPlan {
  func smartReceipt(start: Bool) -> String {
    if pending != nil { return "变更已提交，等待认养人同意。当前安排不变。" }
    if !enabled {
      if start && smart?.automatic == false { return "已保存为全手动，设备定时已停止。" }
      return "计划已保存，未启用自动执行。"
    }
    guard ready, online, smart?.devices.bask != true || painted?.baskReady == true else {
      return "计划已保存，正在等待设备就绪。"
    }
    if smart?.feed == true && (painted?.hold == true || painted?.feeder?.active != true || painted?.feeder?.ready != true) {
      return "计划已保存，自动投喂暂不可用。请核对喂食器状态。"
    }
    return "计划已保存并已启用，从下一个计划时间开始执行。"
  }

  var manualFeedImpact: String {
    let allowed = painted?.feeder?.remote
    let grant = allowed == true ? "手喂沿用原授权。" :
      allowed == false ? "当前未授权远程手喂。" : "手喂仍需原有授权。"
    return "应用后停止喂食器定时，包括独立定时。" + grant
  }

  // Approvals must describe the actual proposal. Older plans did not
  // take over an independent schedule when the feeder was left unselected.
  func smartImpact(_ settings: Smart, start: Bool, legacy: Bool = false) -> String {
    let feeder = painted?.feeder
    let total = feeder?.dailyTarget(settings.portions) ?? "投喂时长待核实"
    if !start {
      let stopped = feeder?.linked == true ? "关联投喂会暂停。" : "独立定时喂食不变。"
      let text = (enabled ? "保存后暂停自动执行。" : "只保存设置，暂不启用。") + "灯和泵保持当前状态。" + stopped
      return settings.feed ? total + "。\n" + text : text
    }
    var lines = ["仅自动项目按时执行，灯和泵不会立即切换。加热棒保持原状。"]
    if settings.devices.bask { lines.append("启用晒背灯前请确认本地过热关断保护。") }
    if settings.feed {
      if let feeder, feeder.automatic { lines.append("将替换原定时安排（" + feeder.schedule + "）。") }
      lines.append(total + "。全缸分食，手动喂食权限不变。")
    } else if legacy {
      lines.append(feeder?.linked == true ? "关联投喂将暂停。" : "独立喂食计划不变。")
    } else {
      lines.append(manualFeedImpact)
    }
    return lines.joined(separator: "\n")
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
  private var independent: Bool { painted.feeder?.automatic == true && painted.feeder?.linked == false }
  private var waitingForStrip: Bool {
    plan.enabled && (!plan.ready || (plan.smart?.devices.bask == true && !painted.baskReady))
  }
  private var waitingForFeeder: Bool {
    running && settings.feed && (painted.hold || painted.feeder?.active != true || painted.feeder?.ready != true)
  }
  private var canResume: Bool { plan.smart != nil && settings.automatic && !plan.enabled && plan.canEnable }
  private var status: String {
    if waitingForStrip { return "等待设备" }
    if plan.smart == nil { return plan.enabled ? "原计划已启用" : "推荐 · 未应用" }
    if !settings.automatic && !independent { return "全手动" }
    if !running { return "已保存 · 未启用" }
    if waitingForFeeder { return "投喂暂不可用" }
    return "已启用"
  }

  private func line(_ symbol: String, _ name: String, _ automatic: Bool, _ value: String, _ reason: String,
                    available: Bool = true) -> some View {
    let mode = plan.smart == nil ? "建议自动" : !running ? "待启用" : available ? "自动" : "暂不可用"
    return HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol).font(.subheadline.bold()).foregroundStyle(PetPalette.accent)
        .frame(width: 34, height: 34).background(PetPalette.bar, in: Circle()).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 5) {
        CareRow {
          Text(name).font(.subheadline.bold())
          CareBadge(title: automatic ? mode : "手动",
                    color: automatic && running && available ? PetPalette.positive : PetPalette.secondary)
          if automatic { Text(value).font(.subheadline.weight(.semibold)).monospacedDigit() }
        }
        if automatic && plan.smart == nil {
          Text(reason).font(.footnote).foregroundStyle(PetPalette.secondary)
        }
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
          CareBadge(title: status, color: plan.enabled && !waitingForStrip && !waitingForFeeder
                    ? PetPalette.positive : PetPalette.accent)
            .accessibilityIdentifier("keeper.smart.status")
        }
        if plan.pending != nil {
          Text("新安排待确认，当前安排不变。")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        } else if plan.smart == nil && plan.enabled {
          Text("原计划继续执行，下方推荐方案尚未应用。")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        if waitingForStrip {
          Text(plan.reason).font(.footnote).foregroundStyle(PetPalette.warning)
        }
        if independent, let feeder = painted.feeder {
          Text((feeder.ready ? "独立定时喂食已启用 · " : "独立定时喂食待核实 · ") + feeder.schedule)
            .font(.subheadline.bold()).monospacedDigit()
            .foregroundStyle(feeder.ready ? PetPalette.leafInk : PetPalette.warning)
            .accessibilityIdentifier("keeper.smart.independent")
          if !feeder.ready {
            Text(feeder.reason).font(.footnote).foregroundStyle(PetPalette.warning)
          }
        }
        if painted.canEdit && plan.pending == nil {
          Button(action: edit) {
            Label(canResume ? "调整或启用计划" : "设置自动与手动",
                  systemImage: "slider.horizontal.3").frame(maxWidth: .infinity)
          }.buttonStyle(PetActionStyle()).accessibilityIdentifier("keeper.smart.edit")
        }
        if plan.enabled && plan.canEnable {
          Button(action: pause) {
            Label("暂停自动执行", systemImage: "pause.fill").font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 44)
          }.buttonStyle(.bordered).accessibilityIdentifier("keeper.plan.pause")
        }
      }.padding(16).background(LinearGradient(colors: [PetPalette.profileGlow, PetPalette.surface],
          startPoint: .topLeading, endPoint: .bottomTrailing), in: .rect(cornerRadius: 20))

      VStack(alignment: .leading, spacing: 12) {
        CareHeading(plan.smart == nil ? "推荐方案与理由" : running ? "当前计划" : "已保存的设备模式", "sparkles")
        if settings.devices.light { CareDaylight(draft: draft) }
        line("fork.knife", "喂食器", settings.feed, settings.mealLabel(draft), painted.feedReason,
             available: !waitingForFeeder)
        if settings.feed {
          if let feeder = painted.feeder {
            Text(feeder.dailyTarget(settings.portions)).font(.footnote.bold()).foregroundStyle(PetPalette.leafInk)
            if !feeder.ready && !independent {
              Text(feeder.reason).font(.footnote).foregroundStyle(PetPalette.warning)
            } else if waitingForFeeder && !independent {
              Text("喂食器尚未与本计划联动。").font(.footnote).foregroundStyle(PetPalette.warning)
            }
          } else {
            Text("喂食器尚未配置，请联系管理员。").font(.footnote).foregroundStyle(PetPalette.warning)
          }
        }
        Divider()
        line("lightbulb.fill", "照明灯", settings.devices.light, "\(draft.lightOn)–\(draft.lightOff)", painted.lightReason,
             available: plan.ready)
        Divider()
        line("sun.max.fill", "晒背灯", settings.devices.bask, "\(settings.baskOn)–\(settings.baskOff)", painted.baskReason,
             available: painted.baskReady)
        Divider()
        line("bubbles.and.sparkles", "氧气泵", settings.devices.oxygen, "\(draft.oxygenAt) 按需开启", painted.oxygenReason,
             available: plan.ready)
        Label("加热棒不参与计划。手动项目不生成任务。", systemImage: "shield.checkered")
          .font(.footnote.weight(.medium)).foregroundStyle(PetPalette.leafInk)
      }.frame(maxWidth: .infinity, alignment: .leading).petPanel()
    }
  }
}

struct KeeperSmartEditor: View {
  let plan: KeeperPlan
  let painted: KeeperPlan.Painted
  let check: () async -> String?
  let submit: (KeeperPlan.Edit) async -> String?
  @State private var draft: KeeperPlan.Draft
  @State private var settings: KeeperPlan.Smart
  @State private var lampChecked = false
  @State private var mealChecked = false
  @State private var start = false
  @State private var confirming = false
  @State private var sending = false
  @State private var checking = false
  @State private var problem: String?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var type

  init(plan: KeeperPlan, painted: KeeperPlan.Painted, check: @escaping () async -> String?,
       submit: @escaping (KeeperPlan.Edit) async -> String?) {
    self.plan = plan; self.painted = painted; self.check = check; self.submit = submit
    _settings = State(initialValue: plan.smart ?? painted.recommended.smart)
    _draft = State(initialValue: plan.smart == nil ? painted.recommended.draft(note: plan.note) : plan.draft)
  }
  private var issue: String? {
    if draft.note.utf16.count > 180 { return "共享备注最多 180 字。" }
    return settings.issue(draft, feeder: painted.feeder)
  }
  private var unchecked: Int {
    (settings.devices.bask && !lampChecked ? 1 : 0) + (settings.feed && !mealChecked ? 1 : 0)
  }
  private var mayStart: Bool { issue == nil && plan.startIssue(settings) == nil && unchecked == 0 }
  private var saveLabel: String { plan.enabled ? "仅保存并暂停自动执行" : "仅保存，暂不启用" }
  private var startLabel: String { settings.automatic ? "保存并启用" : "全部改为手动" }
  private var saveImpact: String {
    let feeder = painted.feeder
    if let feeder, feeder.automatic && !feeder.linked {
      return "仅保存不会改变独立喂食定时（\(feeder.schedule)）。"
    }
    return feeder?.linked == true ? "仅保存会暂停关联投喂，灯和泵保持当前状态。" : "仅保存不会执行新定时，灯和泵保持当前状态。"
  }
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
          modes
          if settings.feed { feeding }
          if settings.devices.light || settings.devices.bask || settings.devices.oxygen { timing }
          actions
        }.padding(16).disabled(sending)
      }
      .background(PetPalette.canvas).scrollDismissesKeyboard(.interactively)
      .navigationTitle("调整智能饲养计划").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(sending) } }
      .confirmationDialog(start ? startLabel : saveLabel, isPresented: $confirming, titleVisibility: .visible) {
        Button(start ? (settings.automatic ? "确认启用" : "确认全部手动") : "确认保存") { commit() }
        Button("再看看", role: .cancel) {}
      } message: {
        Text(confirmMessage)
      }
    }.interactiveDismissDisabled(sending).tint(PetPalette.accent).foregroundStyle(PetPalette.text)
  }

  private func mode(_ title: String, _ icon: String, _ value: Binding<Bool>, _ id: String) -> some View {
    Toggle(isOn: value) {
      HStack(spacing: 10) {
        Image(systemName: icon).frame(width: 22).foregroundStyle(PetPalette.accent).accessibilityHidden(true)
        Text(title).font(.body.weight(.medium))
        Spacer(minLength: 0)
        Text(value.wrappedValue ? "自动" : "手动").font(.subheadline.bold())
          .foregroundStyle(value.wrappedValue ? PetPalette.positive : PetPalette.secondary)
      }
    }.frame(minHeight: 44).tint(PetPalette.positive).accessibilityIdentifier("keeper.smart." + id)
  }

  private var modes: some View {
    VStack(alignment: .leading, spacing: 6) {
      CareHeading("设备模式", "switch.2")
      mode("喂食器", "fork.knife", $settings.feed, "feed")
        .onChange(of: settings.feed) {
          mealChecked = false
          if !settings.feed && settings.weekdays.isEmpty { settings.weekdays = painted.recommended.smart.weekdays }
        }
      Divider()
      mode("照明灯", "lightbulb.fill", $settings.devices.light, "light")
      Divider()
      mode("晒背灯", "sun.max.fill", $settings.devices.bask, "bask")
        .onChange(of: settings.devices.bask) { lampChecked = false }
      Divider()
      mode("氧气泵", "bubbles.and.sparkles", $settings.devices.oxygen, "oxygen")
      Text("自动项目按时执行，手动项目不生成任务。加热棒保持原状。").font(.footnote).foregroundStyle(PetPalette.secondary)
      if !settings.feed { Text(plan.manualFeedImpact).font(.footnote).foregroundStyle(PetPalette.warning) }
    }.petPanel()
  }

  private var timing: some View {
    VStack(alignment: .leading, spacing: 10) {
      CareHeading("灯泵定时", "clock")
      if settings.devices.light {
        CareDaylight(draft: draft)
        careTime("打开照明灯", $draft.lightOn, icon: "lightbulb.fill", id: "on")
        careTime("关闭照明灯", $draft.lightOff, icon: "moon.fill", id: "off")
        Text("每天照明 10–12 小时。").font(.footnote).foregroundStyle(PetPalette.secondary)
      }
      if settings.devices.bask {
        if settings.devices.light { Divider() }
        careTime("打开晒背灯", $settings.baskOn, icon: "sunrise.fill", id: "baskOn")
        careTime("关闭晒背灯", $settings.baskOff, icon: "sunset.fill", id: "baskOff")
        Text(settings.devices.light ? "在照明时段内安排至少 1 小时晒背。" : "每天至少安排 1 小时晒背。")
          .font(.footnote).foregroundStyle(PetPalette.secondary)
      }
      if settings.devices.oxygen {
        if settings.devices.light || settings.devices.bask { Divider() }
        careTime("自动开启氧气泵", $draft.oxygenAt, icon: "bubbles.and.sparkles", id: "oxygen")
        Text("已关闭时才会开启，夜间不自动停氧。").font(.footnote).foregroundStyle(PetPalette.secondary)
      }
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
      CareHeading("自动喂食", "fork.knife")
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
      Text("保存并启用后，将改用上方定时，手动喂食权限不变。")
        .font(.footnote).foregroundStyle(PetPalette.warning)
    }.petPanel()
  }

  private var actions: some View {
    VStack(alignment: .leading, spacing: 12) {
      TextField("共享备注（选填）", text: $draft.note, axis: .vertical).lineLimit(1...5).petPanel()
      if let issue { Text(issue).font(.footnote.bold()).foregroundStyle(PetPalette.danger) }
      if let problem {
        Label(problem, systemImage: "exclamationmark.circle").font(.subheadline).foregroundStyle(PetPalette.warning)
          .accessibilityIdentifier("keeper.smart.problem")
      } else if let reason = plan.startIssue(settings) {
        Label(reason, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(PetPalette.warning)
      }
      if problem != nil || (plan.canEnable && plan.startIssue(settings) != nil) {
        Button(action: recheck) {
          Label("重新核对云端计划和设备", systemImage: "arrow.clockwise")
            .font(.subheadline.bold()).frame(minHeight: 44)
        }.accessibilityIdentifier("keeper.smart.recheck")
      }
      if plan.startIssue(settings) == nil && (settings.devices.bask || settings.feed) {
        VStack(alignment: .leading, spacing: 12) {
          HStack {
            Text("启用前确认").font(.headline)
            Spacer()
            CareBadge(title: unchecked == 0 ? "已确认" : "还差 \(unchecked) 项",
                      color: unchecked == 0 ? PetPalette.positive : PetPalette.warning)
              .accessibilityIdentifier("keeper.smart.remaining")
          }
          if settings.devices.bask {
            Toggle("已核对晒台温度、灯具位置和本地过热关断保护", isOn: $lampChecked)
              .accessibilityIdentifier("keeper.smart.lampCheck")
          }
          if settings.feed, let duration = painted.feeder?.duration {
            Toggle("已称量每次 \(duration)、每个投喂日 \(settings.portions) 份的总量，适合本缸", isOn: $mealChecked)
              .accessibilityIdentifier("keeper.smart.mealCheck")
          }
        }.font(.subheadline).tint(PetPalette.positive).petPanel()
      }
      if plan.canEnable {
        Button { start = true; confirming = true } label: {
          Text(startLabel).frame(maxWidth: .infinity)
        }.buttonStyle(PetActionStyle()).disabled(!mayStart || problem != nil).accessibilityIdentifier("keeper.smart.start")
      }
      Button { start = false; confirming = true } label: {
        Text(saveLabel).frame(maxWidth: .infinity, minHeight: 36)
      }.buttonStyle(.bordered).disabled(issue != nil || problem != nil).accessibilityIdentifier("keeper.smart.save")
      Text(saveImpact).font(.footnote).foregroundStyle(PetPalette.secondary)
      if sending { ProgressView(checking ? "正在核对…" : "正在提交…") }
    }
  }

  private func recheck() {
    guard !sending else { return }
    sending = true; checking = true
    Task { problem = await check(); checking = false; sending = false }
  }

  private func commit() {
    guard !sending, problem == nil, issue == nil, !start || mayStart else { return }
    sending = true
    let edit = KeeperPlan.Edit.smart(draft, settings, start: start)
    Task { problem = await submit(edit); sending = false }
  }
}
