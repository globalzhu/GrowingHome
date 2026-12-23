import SwiftUI

struct KeeperPlanView: View {
  private let channel: PetChannel?
  private let pet, token: String
  private let room, expectedKit: String?
  init(channel: PetChannel, token: String, focusHealth: Bool = false) {
    self.channel = channel; self.pet = channel.petIdentity; self.token = token
    self.room = nil; self.expectedKit = nil; self.focusHealth = focusHealth
  }
  init(live: LiveVisit, kit: String) {
    self.channel = nil; self.pet = live.pet; self.token = live.token
    self.room = live.channel; self.expectedKit = kit
  }
  @State private var plan: KeeperPlan?
  @State private var loading = true
  @State private var saving = false
  @State private var assessing = false
  private enum Editor: Identifiable {
    case regular, smart
    var id: Self { self }
  }
  @State private var editor: Editor?
  @State private var unavailable: String?
  @State private var notice: String?
  @State private var analysisError: String?
  @State private var confirmation: Decision?
  @State private var request = UUID()
  var focusHealth = false
  @Environment(\.scenePhase) private var phase

  // Confirm exactly the version and proposal the person saw, never a refreshed one.
  private struct Decision {
    let source: KeeperPlan
    let edit: KeeperPlan.Edit
  }
  private var busy: Bool { saving || assessing || loading }

  var body: some View {
    ScrollViewReader { reader in
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if let plan {
            if let notice {
              Text(notice).font(.subheadline.weight(.medium)).foregroundStyle(PetPalette.accent)
                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                .background(PetPalette.bar, in: .rect(cornerRadius: 14)).id("notice")
                .accessibilityIdentifier("keeper.plan.notice")
            }
            content(plan)
          } else if loading {
            ProgressView("正在读取关爱计划").frame(maxWidth: .infinity).padding(.top, 60)
          } else {
            ContentUnavailableView {
              Label("暂无可查看的关爱计划", systemImage: "calendar.badge.exclamationmark")
            } description: {
              Text(unavailable ?? "爱宠绑定饲养单元后，认养人和获授权的照护者可在这里查看共享计划。")
            } actions: {
              Button("重新读取") { Task { await refresh() } }
            }
          }
        }.padding(.horizontal, 16).padding(.vertical, 12)
      }
      .background(PetPalette.canvas).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
      .navigationTitle(room == nil ? "关爱计划" : "智能饲养计划").navigationBarTitleDisplayMode(.inline)
      .onChange(of: plan?.kit) { old, new in
        if focusHealth, old == nil, new != nil { reader.scrollTo("health", anchor: .top) }
      }
      .onChange(of: notice) { if notice != nil { reader.scrollTo("notice", anchor: .top) } }
      .refreshable { guard !busy, editor == nil, confirmation == nil else { return }; await refresh() }
      .task(id: phase) {
        guard phase == .active else { return }
        if !saving, !assessing, editor == nil, confirmation == nil { await refresh() }
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(10)) } catch { break }
          if plan != nil, !busy, editor == nil, confirmation == nil { await refresh(quiet: true) }
        }
      }
      .sheet(item: $editor) { kind in
        if kind == .smart, let plan, let painted = plan.painted {
          KeeperSmartEditor(plan: plan, painted: painted, check: {
            await recheckSmart(plan)
          }) { edit in
            await saveSmart(edit, for: plan)
          }
        } else if let plan {
          KeeperPlanEditor(pet: pet, token: token, plan: plan, submit: { edit in
            await change(edit, for: plan)
          }, stale: { await reloadChanged("计划或权限已变化，请按最新安排重新调整。") })
        }
      }
      .confirmationDialog(confirmation.map { title($0.edit) } ?? "", isPresented: Binding(
        get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
      ), titleVisibility: .visible, presenting: confirmation) { decision in
        Button(title(decision.edit)) { Task { await change(decision.edit, for: decision.source) } }
        Button("取消", role: .cancel) {}
      } message: { decision in
        Text(decision.source.unit + " · 北京时间\n" + message(decision))
      }
    }
  }

  @ViewBuilder private func content(_ plan: KeeperPlan) -> some View {
    if saving { ProgressView("正在确认变更") }
    if let pending = plan.pending {
      CareReview(plan: plan, pending: pending) { confirm($0, plan) }.disabled(busy)
    }
    if let painted = plan.painted, room != nil || plan.smart != nil {
      KeeperSmartOverview(plan: plan, painted: painted, edit: {
        openEditor(smart: true)
      }, pause: { confirm(.pause, plan) }).disabled(busy)
    } else if let channel {
      overview(plan, channel: channel).disabled(busy)
    }
    if room == nil {
      KeeperDevices(plan: plan, refreshing: loading, refresh: {
        Task { await refresh() }
      }, toggle: { confirm(plan.enabled ? .pause : .enable, plan) }).disabled(busy)
      KeeperObservationCard(plan: plan, assessing: assessing, problem: analysisError, assess: {
        confirm(.assess, plan)
      }, adopt: { confirm(.adopt($0), plan) }).disabled(busy).id("health")
      if !plan.suggestions.isEmpty { suggestions(plan).disabled(busy) }
    }
    CareAgenda(plan: plan)
    history(plan)
  }

  private func openEditor(smart: Bool) {
    request = UUID(); editor = smart ? .smart : .regular
  }

  private func overview(_ plan: KeeperPlan, channel: PetChannel) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 12) {
        PetPortrait(card: channel, primary: nil).frame(width: 54, height: 54).clipShape(Circle())
          .overlay { Circle().strokeBorder(PetPalette.surface, lineWidth: 2) }
        VStack(alignment: .leading, spacing: 4) {
          Text(plan.unit).font(.title3.bold())
          Text([plan.species, plan.age].filter { !$0.isEmpty }.joined(separator: " · "))
            .font(.subheadline).foregroundStyle(PetPalette.secondary)
        }
      }
      if plan.smart?.devices.light != false { CareDaylight(draft: plan.draft) }
      HStack {
        Text(plan.smart?.devices.light == false ? "手动照明" : "每日光照 · 北京时间").font(.caption).foregroundStyle(PetPalette.secondary)
        Spacer(minLength: 4)
        if plan.smart == nil && plan.pending == nil && (plan.canEdit || plan.canSuggest) {
          Button {
            openEditor(smart: false)
          } label: {
            Label(plan.canEdit ? "调整计划" : "提建议", systemImage: "slider.horizontal.3")
              .font(.footnote.bold()).frame(minHeight: 44).padding(.horizontal, 12)
              .foregroundStyle(PetPalette.surface).background(PetPalette.accent, in: Capsule())
          }.buttonStyle(.plain).accessibilityIdentifier("keeper.plan.edit")
        }
      }
      if plan.painted?.canEdit == true && plan.pending == nil {
        Button { openEditor(smart: true) } label: {
          Label("智能饲养计划", systemImage: "sparkles").frame(maxWidth: .infinity, minHeight: 36)
        }.buttonStyle(.bordered).accessibilityIdentifier("keeper.smart.edit")
      }
      DisclosureGroup {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(plan.basis.indices, id: \.self) { index in Text(plan.basis[index]) }
          if plan.smart == nil && plan.canEdit && plan.pending == nil {
            Button("恢复推荐计划") { confirm(.reset, plan) }.frame(minHeight: 44)
          }
        }.font(.footnote).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
      } label: {
        Label("为什么这样安排", systemImage: "lightbulb").font(.subheadline.weight(.medium))
      }
    }.padding(16)
      .background(LinearGradient(colors: [PetPalette.profileGlow, PetPalette.surface],
                                 startPoint: .topLeading, endPoint: .bottomTrailing), in: .rect(cornerRadius: 20))
  }

  private func suggestions(_ plan: KeeperPlan) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      CareHeading(plan.canEdit ? "认养人的调整建议" : "我提交的待处理建议", "text.bubble")
      ForEach(plan.suggestions) { suggestion in
        Divider()
        Text(suggestion.note).textSelection(.enabled)
        Text(KeeperClock.date(suggestion.at)).font(.caption).foregroundStyle(PetPalette.secondary)
        if plan.canEdit {
          Button("标记为已处理") { confirm(.resolve(suggestion.id), plan) }.buttonStyle(.bordered)
        }
      }
    }.frame(maxWidth: .infinity, alignment: .leading).petPanel()
  }

  private func history(_ plan: KeeperPlan) -> some View {
    DisclosureGroup {
      VStack(alignment: .leading, spacing: 8) {
        if plan.history.isEmpty { Text("还没有执行记录。").font(.footnote).foregroundStyle(PetPalette.secondary) }
        ForEach(plan.history) { item in
          Divider()
          Text(item.title + " · " + item.result).font(.subheadline.bold())
          Text(item.detail).font(.footnote)
          Text(KeeperClock.date(item.at)).font(.caption).foregroundStyle(PetPalette.secondary)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
    } label: {
      CareHeading("执行记录（\(plan.history.count)）", "clock.arrow.circlepath")
    }.petPanel().accessibilityIdentifier("keeper.plan.history")
  }

  private func confirm(_ edit: KeeperPlan.Edit, _ plan: KeeperPlan) {
    request = UUID()
    confirmation = Decision(source: plan, edit: edit)
  }
  private func title(_ edit: KeeperPlan.Edit) -> String {
    switch edit {
    case .enable: "启用自动执行"
    case .pause: "暂停自动执行"
    case .reset: "恢复推荐计划"
    case .resolve: "标记为已处理"
    case .assess: "请小比兜观察"
    case .adopt: "采用建议"
    case .approve: "同意变更"
    case .reject: "不同意变更"
    case .withdraw: "撤回变更"
    default: "确认"
    }
  }
  private func message(_ decision: Decision) -> String {
    let plan = decision.source
    switch decision.edit {
    case .enable:
      return "请核对插孔 1 加温器、2 打氧泵、3 照明灯。\n" + plan.draft.summary(pump: plan.hasPump)
        + (plan.baskingNotice.map { "\n" + $0 } ?? "")
        + "\n加温和喂食需人工完成，不自动停氧。"
        + (plan.requiresConsent ? "需同意的安排会先等待认养人确认。" : "")
    case .pause:
      return "将停止后续自动执行，当前设备开关状态保持不变。"
        + (plan.smart == nil ? "" : "请核对关灯安排。关联投喂会暂停，独立喂食计划不变。")
        + (plan.pending == nil ? "" : "待确认的变更也会失效。")
    case .reset: return "将用推荐安排替换当前计划，清除共享备注。\n" + plan.saveImpact
    case .resolve: return "只标记处理进度。如需采纳建议，请另行调整并保存关爱计划。"
    case .assess: return "将发送近期最多 3 帧已授权画面、环境读数和脱敏档案给后台选中的模型。结果与照护者共享，不会更改计划或操作设备。"
    case .adopt(let assessment): return assessment.recommendation.suggestion(pump: plan.hasPump) + "\n" + plan.saveImpact
    case .approve(let pending):
      if let smart = pending.smart {
        let impact = plan.smartImpact(smart, start: pending.automatic, legacy: !smart.explicitModes)
        return [smart.summary(pending.draft), pending.impact, impact].joined(separator: "\n")
      }
      return pending.draft.suggestion(pump: plan.hasPump) + "\n" + pending.impact
    case .reject, .withdraw: return "将结束本次申请，原有计划保持不变。"
    default: return ""
    }
  }

  private func refresh(quiet: Bool = false) async {
    let id = UUID()
    request = id
    if !quiet { loading = true; notice = nil; analysisError = nil }
    defer { if !quiet && request == id { loading = false } }
    do {
      let fresh = try await PetService.shared.keeperPlan(pet: pet, token: token, channel: room)
      guard request == id, !Task.isCancelled else { return }
      if let expectedKit, fresh?.kit != expectedKit || fresh?.painted?.canEdit != true {
        plan = nil; unavailable = "直播间或认养权限已变化，请重新进入设备面板。"; return
      }
      if quiet, fresh?.revision != plan?.revision || fresh?.pending?.id != plan?.pending?.id {
        notice = nil
      }
      plan = fresh; unavailable = nil
    } catch {
      guard request == id, !Task.isCancelled else { return }
      plan = nil
      if case PetService.Issue.api("SIGN_IN") = error { unavailable = "登录已过期，请重新登录。" }
      else { unavailable = "暂时无法读取本单元的关爱计划，请稍后再试。" }
    }
  }
  private func reloadChanged(_ message: String) async {
    editor = nil
    await refresh()
    notice = message
  }

  // Keep the form open for recoverable errors. Never apply a draft against
  // different devices, a different revision or someone else's pending edit.
  private func recheckSmart(_ source: KeeperPlan, submitted: KeeperPlan.Edit? = nil) async -> String? {
    do {
      guard let fresh = try await PetService.shared.keeperPlan(pet: pet, token: token, channel: room),
            fresh.kit == source.kit, fresh.painted?.canEdit == true else {
        editor = nil; plan = nil; unavailable = "单元或授权已变化，请重新进入计划。"
        return nil
      }
      plan = fresh
      if fresh.pending != nil || fresh.revision != source.revision ||
         fresh.painted?.token != source.painted?.token || fresh.approvalToken != source.approvalToken ||
         fresh.canEnable != source.canEnable {
        editor = nil
        if fresh.pending != nil {
          notice = "变更待认养人确认，当前安排不变。"
        } else if case .smart(let draft, let settings, let start) = submitted,
                  fresh.revision == source.revision + 1, fresh.draft == draft, fresh.smart == settings,
                  fresh.enabled == (start && settings.automatic) {
          notice = fresh.smartReceipt(start: start)
        } else {
          notice = "云端计划或设备已变化，请核对当前安排后再调整。"
        }
        return nil
      }
      return submitted == nil ? nil : "尚未查到这次变更，编辑内容已保留。请重新核对后再提交。"
    } catch PetService.Issue.api("FORBIDDEN"), PetService.Issue.api("SIGN_IN") {
      await reloadChanged("登录或授权已变化，请重新进入计划。")
      return nil
    } catch {
      return "暂时无法核对云端状态。编辑内容已保留，请联网后重新核对。"
    }
  }

  private func saveSmart(_ edit: KeeperPlan.Edit, for source: KeeperPlan) async -> String? {
    guard case .smart(_, _, let start) = edit, !busy, plan?.kit == source.kit,
          plan?.revision == source.revision else { return "计划状态已变化，请重新核对。" }
    request = UUID(); notice = nil; saving = true
    defer { saving = false }
    do {
      guard let updated = try await PetService.shared.changePlan(
        pet: pet, token: token, plan: source, edit: edit, channel: room
      ), updated.kit == source.kit else {
        return await recheckSmart(source, submitted: edit)
      }
      editor = nil
      plan = updated
      notice = updated.smartReceipt(start: start)
      return nil
    } catch {
      switch error {
      case PetService.Issue.api("INPUT"), PetService.Issue.api("FEEDER_GAP"), PetService.Issue.api("FEEDER_PLAN"):
        return "未保存。请核对投喂份数、时间间隔和共享备注。"
      case PetService.Issue.api("POWER_STALE"), PetService.Issue.api("FEEDER_UNSAFE"), PetService.Issue.api("FEEDER_STALE"):
        return "未启用。请重新核对设备读数和喂食设置，编辑内容已保留。"
      case PetService.Issue.api("SLOW_DOWN"): return "提交过于频繁，请稍后重新核对。"
      case PetService.Issue.api("FORBIDDEN"), PetService.Issue.api("SIGN_IN"):
        await reloadChanged("登录或授权已变化，请重新进入计划。")
        return nil
      default:
        // A timed-out POST may already have committed. Read back, never replay.
        return await recheckSmart(source, submitted: edit)
      }
    }
  }
  private func observe(_ plan: KeeperPlan) async {
    assessing = true; analysisError = nil
    defer { assessing = false }
    do {
      let fresh = try await PetService.shared.assessPlan(pet: pet, token: token, plan: plan)
      guard let fresh, fresh.kit == plan.kit else {
        await reloadChanged("单元或授权已变动，请核对最新安排。"); return
      }
      self.plan = fresh
    } catch {
      switch error {
      case PetService.Issue.api("FORBIDDEN"), PetService.Issue.api("CONFLICT"), PetService.Issue.api("SIGN_IN"):
        await reloadChanged("计划或权限已变化，请重新核对。")
      case PetService.Issue.api("SLOW_DOWN"): analysisError = "每个单元每分钟可观察一次，请稍后再试。"
      case PetService.Issue.api("MODEL_UNAVAILABLE"): analysisError = "后台模型暂不可用，原有安排不受影响。"
      default: analysisError = "未能获取观察结果，请稍后再试。"
      }
    }
  }
  private func change(_ edit: KeeperPlan.Edit, for source: KeeperPlan) async {
    guard !busy, source.kit == plan?.kit, source.revision == plan?.revision else { return }
    request = UUID(); notice = nil
    if case .assess = edit { await observe(source); return }
    saving = true
    defer { saving = false }
    do {
      let updated = try await PetService.shared.changePlan(pet: pet, token: token, plan: source, edit: edit, channel: room)
      editor = nil
      guard let updated, updated.kit == source.kit else {
        await reloadChanged("饲养单元已有变化，请核对最新安排。"); return
      }
      plan = updated
      switch edit {
      case .approve(let pending) where pending.smart != nil:
        notice = updated.smartReceipt(start: pending.automatic)
      case .smart(_, _, let start):
        notice = updated.smartReceipt(start: start)
      case .save, .adopt, .reset, .approve:
        notice = updated.pending != nil ? "等待其他认养人同意，原计划继续有效。" :
          updated.enabled ? "计划已更新，自动执行已开启。" : "计划已保存，自动执行已暂停。"
      case .withdraw: notice = "变更已撤回，原计划继续有效。"
      case .reject: notice = "已拒绝变更，原计划继续有效。"
      case .suggest: notice = "建议已提交，等待照护者处理。"
      case .resolve: notice = "建议已标记为已处理。"
      case .enable: notice = updated.pending != nil ? "启用申请已提交，等待认养人同意。" :
          updated.enabled ? "已启用自动执行。" : "暂未启用，请核对设备状态。"
      case .pause: notice = "已暂停后续自动执行。"
      case .assess: break
      }
    } catch {
      let message: String
      switch error {
      case PetService.Issue.api("CONFLICT"): message = "计划、设备或成员信息有变，请核对最新安排。"
      case PetService.Issue.api("POWER_STALE"): message = "设备状态未满足执行条件，请核对设备联动。"
      case PetService.Issue.api("FEEDER_UNSAFE"), PetService.Issue.api("FEEDER_STALE"):
        message = "喂食设置或状态已变动，请核对喂食器和进食记录。"
      case PetService.Issue.api("FORBIDDEN"): message = "操作权限已变化，请核对当前授权。"
      case PetService.Issue.api("INPUT"): message = "请检查时间范围和备注后重试。"
      case PetService.Issue.api("SLOW_DOWN"): message = "提交过于频繁，请稍后再试。"
      default: message = "未能确认操作结果，请先核对最新计划和执行记录。"
      }
      await reloadChanged(message)
    }
  }
}
