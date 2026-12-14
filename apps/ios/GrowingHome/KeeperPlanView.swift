import SwiftUI

struct KeeperPlanView: View {
  let pet, token: String
  @State private var plan: KeeperPlan?
  @State private var loading = true
  @State private var saving = false
  @State private var editing = false
  @State private var unavailable: String?
  @State private var notice: String?
  @State private var confirmation: KeeperPlan.Edit?
  @State private var showingHistory = false
  @Environment(\.scenePhase) private var phase

  var body: some View {
    ScrollViewReader { reader in
      List {
        if let plan {
          overview(plan).id("overview")
          timeline(plan)
          if !plan.suggestions.isEmpty { suggestions(plan) }
          history(plan)
          guide(plan)
        } else if loading {
          ProgressView("正在读取饲养计划")
        } else {
          Section {
            Label("暂无可查看的计划", systemImage: "calendar.badge.exclamationmark").font(.headline)
            Text(unavailable ?? "爱宠绑定饲养单元后，认养人和获授权的照护者可在这里查看共享计划。")
              .font(.subheadline).foregroundStyle(PetPalette.secondary)
            Button("重新读取") { Task { await refresh() } }
          }.listRowBackground(PetPalette.surface)
        }
      }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
        .foregroundStyle(PetPalette.text).tint(PetPalette.accent)
        .navigationTitle("小比兜饲养计划").navigationBarTitleDisplayMode(.inline)
        .onChange(of: notice) { if notice != nil { reader.scrollTo("overview", anchor: .top) } }
        .refreshable { guard !loading, !saving, !editing, confirmation == nil else { return }; await refresh() }
        .task { await refresh() }
        .onChange(of: phase) {
          if phase == .active, !loading, !saving, !editing {
            confirmation = nil
            Task { await refresh() }
          }
        }
        .sheet(isPresented: $editing) {
          if let plan {
            KeeperPlanEditor(pet: pet, token: token, plan: plan, submit: { edit in
              await change(edit, for: plan)
            }, stale: { await reloadChanged("计划或权限已变化，请按最新安排重新调整。") })
          }
        }
        .confirmationDialog(confirmationTitle, isPresented: Binding(
          get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), titleVisibility: .visible, presenting: confirmation) { edit in
          Button(confirmButton(edit)) {
            if let plan { Task { await change(edit, for: plan) } }
          }
          Button("取消", role: .cancel) {}
        } message: { edit in
          Text(confirmationMessage(edit))
        }
    }
  }

  private func overview(_ plan: KeeperPlan) -> some View {
    Section {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 10) {
          PetSymbol(name: "sun.max.fill")
          VStack(alignment: .leading, spacing: 4) {
            Text(plan.unit).font(.title3.bold())
            Text([plan.species, plan.age].filter { !$0.isEmpty }.joined(separator: " · "))
              .font(.subheadline).foregroundStyle(PetPalette.secondary)
          }
        }
        Text("整个饲养单元共用这份计划，所有时间均为北京时间。")
          .font(.footnote).foregroundStyle(PetPalette.secondary)
        if let notice {
          Text(notice).font(.subheadline.bold()).foregroundStyle(PetPalette.accent)
            .accessibilityIdentifier("keeper.plan.notice")
        }
        if plan.canEdit || plan.canSuggest {
          Button {
            editing = true
          } label: {
            Label(plan.canEdit ? "调整饲养计划" : "提出调整建议", systemImage: "slider.horizontal.3")
              .frame(maxWidth: .infinity)
          }.buttonStyle(PetActionStyle()).disabled(loading || saving).accessibilityIdentifier("keeper.plan.edit")
          if !plan.canEdit {
            Text("可手动修改或请小比兜生成草案，提交后由有权限的照护者审核。")
              .font(.footnote).foregroundStyle(PetPalette.secondary)
          }
        }
      }.padding(.vertical, 4)
      VStack(alignment: .leading, spacing: 9) {
        Label(plan.enabled ? "已授权自动执行" : "自动执行已暂停",
              systemImage: plan.enabled ? "checkmark.circle.fill" : "pause.circle")
          .font(.headline).foregroundStyle(plan.enabled ? PetPalette.positive : PetPalette.text)
          .accessibilityIdentifier("keeper.plan.status")
        Text("自动操作仅限按时开关灯和按需开启供氧，不会关闭供氧。没有自动投喂器，喂食和观察需人工完成。加温设备只能通断电，计划不操作加温，也不调温。")
          .font(.footnote).fixedSize(horizontal: false, vertical: true)
        if !plan.reason.isEmpty {
          Text(plan.reason).font(.footnote).foregroundStyle(PetPalette.warning)
        }
        if plan.canEnable {
          if !plan.online {
            Label("设备暂无实时读数，恢复后才能开启自动执行。", systemImage: "wifi.slash")
              .font(.footnote).foregroundStyle(PetPalette.warning)
          } else if !plan.enabled && !plan.mayStart {
            Text("暂时无法核验设备和成员，请下拉刷新后再授权。")
              .font(.footnote).foregroundStyle(PetPalette.warning)
          }
          Button {
            confirmation = plan.enabled ? .pause : .enable
          } label: {
            Label(plan.enabled ? "暂停自动执行" : "授权自动执行",
                  systemImage: plan.enabled ? "pause.fill" : "play.fill").frame(maxWidth: .infinity, minHeight: 32)
          }.buttonStyle(.bordered).disabled(loading || saving || (!plan.enabled && !plan.mayStart))
            .accessibilityIdentifier(plan.enabled ? "keeper.plan.pause" : "keeper.plan.enable")
        } else {
          Label("认养不会授予设备权限。启停自动执行需另行授权。", systemImage: "lock")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        if saving { ProgressView("正在确认操作") }
      }.padding(.vertical, 4)
    }.listRowBackground(PetPalette.surface)
  }

  private func timeline(_ plan: KeeperPlan) -> some View {
    Section("每日时间线 · 北京时间") {
      ForEach(plan.tasks.indices, id: \.self) { index in
        let item = plan.tasks[index]
        HStack(alignment: .top, spacing: 10) {
          Text(item.time).font(.subheadline.bold()).monospacedDigit().fixedSize().foregroundStyle(PetPalette.accent)
          VStack(spacing: 0) {
            Circle().fill(PetPalette.accent).frame(width: 8, height: 8).padding(.top, 5)
            if index != plan.tasks.count - 1 {
              Rectangle().fill(PetPalette.line).frame(width: 1).padding(.bottom, -28)
            }
          }.accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 5) {
            Text(item.title).font(.headline)
            Text(item.mode).font(.caption.weight(.medium)).foregroundStyle(PetPalette.leafInk)
              .padding(.horizontal, 8).padding(.vertical, 3).background(PetPalette.leafWash, in: Capsule())
            if !item.detail.isEmpty { Text(item.detail).font(.footnote).foregroundStyle(PetPalette.secondary) }
          }
        }.padding(.vertical, 4).listRowSeparator(.hidden)
          .accessibilityElement(children: .combine)
      }
      if !plan.note.isEmpty {
        Label(plan.note, systemImage: "note.text").font(.subheadline)
      }
    }.listRowBackground(PetPalette.surface)
  }

  private func suggestions(_ plan: KeeperPlan) -> some View {
    Section(plan.canEdit ? "认养人的调整建议" : "我提交的待处理建议") {
      ForEach(plan.suggestions) { suggestion in
        VStack(alignment: .leading, spacing: 7) {
          Text(suggestion.note).textSelection(.enabled)
          Text(KeeperClock.date(suggestion.at)).font(.caption).foregroundStyle(PetPalette.secondary)
          if plan.canEdit {
            Button("标记为已处理") { confirmation = .resolve(suggestion.id) }
              .buttonStyle(.bordered).font(.subheadline).disabled(loading || saving)
          }
        }.padding(.vertical, 4)
      }
    }.listRowBackground(PetPalette.surface)
  }

  private func history(_ plan: KeeperPlan) -> some View {
    Section {
      DisclosureGroup(isExpanded: $showingHistory) {
        if plan.history.isEmpty {
          Text("还没有执行记录。请以设备回执为准。").font(.subheadline).foregroundStyle(PetPalette.secondary)
        }
        ForEach(plan.history) { item in
          VStack(alignment: .leading, spacing: 5) {
            Text(item.title + " · " + item.result).font(.subheadline.bold())
            Text(item.detail).font(.footnote)
            Text(KeeperClock.date(item.at)).font(.caption).foregroundStyle(PetPalette.secondary)
          }.padding(.vertical, 4)
        }
      } label: {
        Label("执行记录（\(plan.history.count)）", systemImage: "clock.arrow.circlepath")
      }.accessibilityIdentifier("keeper.plan.history")
    }.listRowBackground(PetPalette.surface)
  }

  private func guide(_ plan: KeeperPlan) -> some View {
    Section("计划依据") {
      ForEach(plan.basis.indices, id: \.self) { index in Text(plan.basis[index]).font(.subheadline) }
      if plan.canEdit {
        Button("恢复推荐计划") { confirmation = .reset }.disabled(loading || saving)
      }
    }.listRowBackground(PetPalette.surface)
  }

  private var confirmationTitle: String {
    guard let confirmation else { return "" }
    return (plan?.unit ?? "") + " · " + confirmButton(confirmation) + "？"
  }
  private func confirmButton(_ edit: KeeperPlan.Edit) -> String {
    switch edit {
    case .enable: "授权自动执行"
    case .pause: "暂停自动执行"
    case .reset: "恢复推荐计划"
    case .resolve: "标记为已处理"
    default: "确认"
    }
  }
  private func confirmationMessage(_ edit: KeeperPlan.Edit) -> String {
    switch edit {
    case .enable:
      return "请先核对插孔 1 加温器、2 氧气泵、3 照明灯。北京时间 \(plan?.lightOn ?? "") 开灯，\(plan?.lightOff ?? "") 关灯。供氧只按计划开启。喂食和加温需人工照看。"
    case .pause: return "将停止后续自动执行，当前设备开关状态保持不变。"
    case .reset: return "将替换本单元的安排并暂停自动执行，恢复自动执行需重新授权。"
    case .resolve: return "只标记处理进度。如需采纳建议，请另行调整并保存饲养计划。"
    default: return ""
    }
  }

  private func refresh() async {
    loading = true; notice = nil
    defer { loading = false }
    do {
      let fresh = try await PetService.shared.keeperPlan(pet: pet, token: token)
      try Task.checkCancellation()
      plan = fresh; unavailable = nil
    } catch {
      guard !Task.isCancelled else { return }
      plan = nil
      if case PetService.Issue.api("SIGN_IN") = error { unavailable = "登录已过期，请重新登录。" }
      else { unavailable = "暂时无法读取本单元的饲养计划，请稍后再试。" }
    }
  }
  private func reloadChanged(_ message: String) async {
    editing = false
    await refresh()
    notice = message
  }
  private func change(_ edit: KeeperPlan.Edit, for source: KeeperPlan) async {
    guard !saving, !loading, source.kit == plan?.kit, source.revision == plan?.revision else { return }
    saving = true; notice = nil
    defer { saving = false }
    do {
      let updated = try await PetService.shared.changePlan(pet: pet, token: token, plan: source, edit: edit)
      editing = false
      guard let updated, updated.kit == source.kit else {
        await reloadChanged("饲养单元已有变化，请核对最新安排。"); return
      }
      plan = updated
      switch edit {
      case .save, .reset: notice = "共享计划已更新。自动执行已暂停，需重新授权。"
      case .suggest: notice = "建议已提交，等待照护者处理。"
      case .resolve: notice = "建议已标记为已处理。"
      case .enable, .pause: notice = updated.enabled ? "已授权按计划自动执行。" : "已暂停后续自动执行。"
      }
    } catch {
      let message: String
      switch error {
      case PetService.Issue.api("CONFLICT"): message = "计划、设备或成员信息有变，请刷新并重新核对。"
      case PetService.Issue.api("POWER_STALE"): message = "设备读数已过期，请等待新读数后再试。"
      case PetService.Issue.api("FORBIDDEN"): message = "操作权限已变化，请核对当前授权。"
      case PetService.Issue.api("INPUT"): message = "请检查时间范围和备注后重试。"
      case PetService.Issue.api("SLOW_DOWN"): message = "建议已达当前时段上限，请稍后再试。"
      default: message = "未能确认操作结果，请先核对最新计划和执行记录。"
      }
      await reloadChanged(message)
    }
  }
}
