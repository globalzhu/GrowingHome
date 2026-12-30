import SwiftUI

extension PowerUnit {
  static func symbol(for outlet: Int) -> String {
    switch outlet {
    case 1: "thermometer.medium"
    case 2: "bubbles.and.sparkles"
    case 3: "lightbulb.fill"
    case 4: "sun.max.fill"
    default: "powerplug.fill"
    }
  }
}

/// The live player remains mounted while the panel opens, polls and closes.
struct UnitPowerPanel: View {
  let token, pet, channel: String
  let playing: Bool
  fileprivate typealias Feeder = PowerUnit.Feeder

  private struct FeederRequest {
    let id = UUID()
    let kind: Feeder.Action
  }
  @State private var showFeeder = false
  @State private var planKit: String?
  private struct RoomPlan: Identifiable { let id: String }
  @State private var showingPlan: RoomPlan?
  @State private var noSwitches = false
  @State private var feederTick = Date()
  @State private var lastStopTarget: Feeder.Target?
  @State private var feedConfirmation: Feeder.Portion?
  @State private var feederRequest: FeederRequest?
  @State private var feederMessage: String?
  @State private var awaitingFeederRead = false
  @Environment(\.scenePhase) private var scenePhase

  @State private var unit: PowerUnit?
  @State private var confirmation: PowerUnit.Outlet?
  @State private var pending: PowerUnit.PendingSwitch?
  @State private var feedback: String?
  @State private var readIssue: String?
  @State private var reload = 0
  @State private var reloadPlan = 0
  @State private var refreshing = false
  @Environment(\.verticalSizeClass) private var sizeClass

  private var compact: Bool { sizeClass == .compact }
  private var canPlan: Bool { planKit != nil && (unit == nil || unit?.kit == planKit) }
  private var twoRows: Bool { !compact && (unit?.outlets.count ?? 0) > 3 }
  private var rowHeight: CGFloat { compact ? 48 : twoRows ? 54 : 62 }
  private var busy: Bool { pending != nil || unit?.latest?.waiting == true }
  private var missing: [String] { unit?.outlets.filter { $0.on == nil }.map(\.label) ?? [] }

  // The local clock is only for display. Only a fresh server response can
  // supply a known state and release the unavailable switches.
  private func lastReport(_ milliseconds: Double?) -> String {
    guard let milliseconds, milliseconds.isFinite, milliseconds > 0 else {
      return "暂无近期上报，恢复后自动解锁"
    }
    let date = Date(timeIntervalSince1970: milliseconds / 1000)
    let calendar = Calendar(identifier: .gregorian)
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.calendar = calendar
    formatter.timeZone = calendar.timeZone
    formatter.dateFormat = calendar.isDateInToday(date) ? "'今天' HH:mm" : "MM/dd HH:mm"
    return "上次上报 \(formatter.string(from: date)) · 暂不可控"
  }

  private var notice: String {
    if canPlan, noSwitches { return "可调整计划，设备操作需单独授权" }
    guard let unit else { return readIssue ?? "正在读取设备状态…" }
    if let pending {
      if unit.latest?.id == pending.request && unit.latest?.status == "sent" {
        return "已下发，等待排插回报…"
      }
      if pending.submitting { return "正在发送指令…" }
      return "正在核对排插状态…"
    }
    if unit.latest?.waiting == true { return "设备操作中，请稍候…" }
    if missing.count == unit.outlets.count { return lastReport(unit.observed) }
    if !playing { return "画面恢复后可操作设备" }
    if confirmation != nil { return "请核对设备和操作" }
    if let feedback { return feedback }
    if !missing.isEmpty { return missing.joined(separator: "、") + "暂无读数，暂不可控" }
    if let protected = unit.outlets.first(where: { !$0.available }) {
      return "\(protected.label)启动保护中"
    }
    return "点按插孔切换开关"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 4 : 8) {
      HStack(spacing: 6) {
        VStack(alignment: .leading, spacing: 3) {
          Text(unit?.name ?? "本缸设备").font(.subheadline.bold()).lineLimit(1)
            .minimumScaleFactor(0.85)
          status
        }
        Spacer(minLength: 0)
        if compact && (unit != nil || lastStopTarget != nil) { feederStatus.layoutPriority(1) }
        if canPlan {
          Button {
            confirmation = nil
            if let planKit { showingPlan = RoomPlan(id: planKit) }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "sparkles")
              Text(compact ? "计划" : "智能饲养计划")
            }.font(.caption.bold()).foregroundStyle(PetPalette.mediaShade)
              .padding(.horizontal, 9).frame(height: 30).background(PetPalette.sun, in: Capsule())
              .frame(minHeight: 44).contentShape(Rectangle())
          }.fixedSize().accessibilityLabel("智能饲养计划").accessibilityIdentifier("live.power.plan")
        }
        refresh
      }
      if let unit {
        // Keep both steps in the same space, including in landscape.
        if let confirmation {
          confirm(confirmation)
        } else {
          let columns = twoRows ? 2 : max(1, unit.outlets.count)
          LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 6) {
            ForEach(unit.outlets, id: \.outlet) { outlet in
              control(outlet)
            }
          }
        }
      }
      if !compact && (unit != nil || lastStopTarget != nil) { feederStatus }
    }
    .dynamicTypeSize(...DynamicTypeSize.xLarge)
    .buttonStyle(.plain).foregroundStyle(.white)
    .padding(.horizontal, 10).padding(.vertical, compact ? 6 : 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      // A tap on an unavailable outlet must not dismiss the panel via the video.
      RoundedRectangle(cornerRadius: 20).fill(.black.opacity(0.76))
        .contentShape(Rectangle()).onTapGesture {}.accessibilityHidden(true)
    }
    .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.14)).allowsHitTesting(false) }
    .task(id: reload) { await observe() }
    .task(id: reloadPlan) {
      // Device control and adoption are independent grants. A plan can be
      // editable even when this account has no switches in the live room.
      let plan = try? await PetService.shared.keeperPlan(pet: pet, token: token, channel: channel)
      guard !Task.isCancelled else { return }
      planKit = plan?.painted?.canEdit == true ? plan?.kit : nil
    }
    .onChange(of: playing) {
      if !playing {
        confirmation = nil
        cancelFeedConfirmation("直播中断，本次未发送。请在画面恢复后重新确认。")
      }
    }
    .onChange(of: scenePhase) {
      if scenePhase != .active { cancelFeedConfirmation("已离开画面，本次未发送。请重新确认。") }
    }
    .sheet(isPresented: $showFeeder, onDismiss: { feedConfirmation = nil }) {
      feederDetails
        .presentationDetents([.height(420), .large])
        .presentationDragIndicator(.visible)
    }
    .sheet(item: $showingPlan, onDismiss: { refreshPanel() }) { target in
      NavigationStack {
        KeeperPlanView(live: LiveVisit(token: token, pet: pet, channel: channel), kit: target.id)
          .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { showingPlan = nil } } }
      }.tint(PetPalette.accent)
    }
  }

  private var status: some View {
    HStack(spacing: 5) {
      if (busy && pending == nil) || (unit == nil && readIssue == nil) {
        ProgressView().controlSize(.mini).tint(PetPalette.sun).accessibilityHidden(true)
      } else if readIssue != nil || (!missing.isEmpty && confirmation == nil && feedback == nil) {
        Image(systemName: "lock.fill").foregroundStyle(PetPalette.sun).accessibilityHidden(true)
      }
      Text(notice).lineLimit(unit == nil ? 2 : 1).minimumScaleFactor(0.82)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("live.power.status")
    }.font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.88))
  }

  private func refreshPanel() {
    reload += 1
    reloadPlan += 1
  }

  private var refresh: some View {
    Button {
      confirmation = nil
      refreshing = true
      refreshPanel()
    } label: {
      HStack(spacing: 4) {
        if refreshing { ProgressView().controlSize(.mini).tint(PetPalette.sun) }
        else { Image(systemName: "arrow.clockwise") }
        if !canPlan { Text("刷新") }
      }.font(.caption.bold()).foregroundStyle(PetPalette.sun)
        .padding(.horizontal, 9).frame(height: 30)
        .background(PetPalette.sun.opacity(0.14), in: Capsule())
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }.fixedSize().disabled(refreshing || pending?.submitting == true || (unit == nil && readIssue == nil))
      .accessibilityLabel("刷新").accessibilityHint("重新读取设备状态")
      .accessibilityIdentifier("live.power.refresh")
  }

  private func confirm(_ outlet: PowerUnit.Outlet) -> some View {
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 3) {
        Text("要\(action(outlet))\(outlet.label)吗？").font(.subheadline.weight(.medium))
          .lineLimit(2).fixedSize(horizontal: false, vertical: true)
        if outlet.outlet == 4 && outlet.on == false {
          Text("请核对晒台温度和关灯安排").font(.caption).foregroundStyle(PetPalette.sun)
        }
      }
      Spacer(minLength: 0)
      Button { confirmation = nil } label: {
        Text("取消").frame(width: 52, height: 44).background(.white.opacity(0.13), in: Capsule())
      }
      Button { submit(outlet) } label: {
        Text("确认").frame(width: 64, height: 44)
          .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
      }.accessibilityIdentifier("live.power.confirm")
        .disabled(!playing || busy || refreshing || !outlet.available)
    }.font(.subheadline.bold()).frame(minHeight: twoRows ? rowHeight * 2 + 6 : rowHeight)
  }

  private func action(_ outlet: PowerUnit.Outlet) -> String { outlet.on == true ? "关闭" : "开启" }

  private func control(_ outlet: PowerUnit.Outlet) -> some View {
    let on = outlet.on == true
    let activity = pending?.outlet.outlet == outlet.outlet ? pending?.activity : nil
    let label = activity ?? outlet.stateLabel
    let enabled = playing && !busy && !refreshing && outlet.available
    return Button {
      if outlet.requiresConfirmation { confirmation = outlet }
      else { submit(outlet) }
    } label: {
      VStack(spacing: 4) {
        HStack(spacing: 4) {
          Image(systemName: PowerUnit.symbol(for: outlet.outlet)).font(.footnote.weight(.semibold))
          Text(outlet.label).font(.subheadline.bold())
        }
        HStack(spacing: 3) {
          if activity != nil {
            ProgressView().controlSize(.mini).tint(on ? PetPalette.mediaShade : PetPalette.sun)
              .accessibilityHidden(true)
          } else {
            Image(systemName: !outlet.available ? "lock.fill" : on ? "power.circle.fill" : "power.circle")
          }
          Text(label)
        }.font(.caption2.weight(.medium)).opacity(0.88)
      }
      .lineLimit(1).minimumScaleFactor(0.8).padding(.horizontal, 4)
      .frame(maxWidth: .infinity, minHeight: rowHeight)
      .foregroundStyle(on ? PetPalette.mediaShade : .white)
      .background(on ? PetPalette.sun : Color.white.opacity(outlet.available ? 0.16 : 0.09),
                  in: .rect(cornerRadius: 13))
      .overlay {
        if activity != nil {
          RoundedRectangle(cornerRadius: 13).strokeBorder(on ? .white : PetPalette.sun, lineWidth: 2)
        }
      }
      .contentShape(Rectangle())
    }.disabled(!enabled)
      .accessibilityLabel(outlet.label).accessibilityValue(label)
      .accessibilityHint(enabled ? "点按\(action(outlet))" : "")
      .accessibilityIdentifier("live.power.\(outlet.outlet)")
  }

  private func observe() async {
    let cycle = reload
    while !Task.isCancelled {
      do {
        let current = try await PetService.shared.powerUnit(pet: pet, channel: channel, token: token)
        try Task.checkCancellation()
        guard cycle == reload else { return }
        refreshing = false
        awaitingFeederRead = false
        if lastStopTarget?.kit != current?.feederTarget?.kit {
          clearFeeder()
        }
        lastStopTarget = current?.feederTarget
        if pending == nil && unit?.outlets != current?.outlets { feedback = nil }
        unit = current
        noSwitches = current == nil
        if let current {
          readIssue = nil
          if let confirmation, !current.outlets.contains(confirmation) || busy { self.confirmation = nil }
          if let result = pending?.result(in: current) {
            feedback = result
            pending = nil
          }
        } else {
          pending = nil
          confirmation = nil
          readIssue = "本缸暂无可操作的设备。认养后仍需管理员单独授权。"
          return
        }
      } catch {
        guard !Task.isCancelled, cycle == reload else { return }
        refreshing = false
        unit = nil
        noSwitches = false
        confirmation = nil
        cancelFeedConfirmation("设备状态读取失败，本次未发送。请重新确认。")
        // A transient read error must not remove the emergency stop. The server
        // still validates the current account, room and kit on every command.
        if case PetService.Issue.api(let code) = error,
           ["SIGN_IN", "ROOM_CHANGED", "FORBIDDEN"].contains(code) { clearFeeder() }
        if case PetService.Issue.api("SIGN_IN") = error { readIssue = "请重新登录后操作设备"; return }
        if case PetService.Issue.api("ROOM_CHANGED") = error { readIssue = "设备与直播间不匹配，请重新进入直播间"; return }
        readIssue = "设备状态读取失败，正在重试"
      }
      let expedited = busy || feederRequest != nil || unit?.feeder?.control?.pending == true
      let delay = readIssue == nil ? pending?.readDelay() : nil
      try? await Task.sleep(for: delay ?? .seconds(expedited ? 1 : 2))
    }
  }

  private func submit(_ outlet: PowerUnit.Outlet) {
    guard let unit, !busy, !refreshing, playing, outlet.available, let expected = outlet.on,
          unit.outlets.contains(outlet) else { return }
    confirmation = nil
    feedback = nil
    let operation = PowerUnit.PendingSwitch(kit: unit.kit, outlet: outlet)
    pending = operation
    Task {
      let rejection: String?
      do {
        _ = try await PetService.shared.switchOutlet(pet: pet, channel: channel, kit: unit.kit,
          outlet: outlet.outlet, expected: expected, request: operation.request, token: token)
        rejection = nil
      } catch PetService.Issue.api(let code) { rejection = code }
      catch { rejection = nil }
      // A poll can confirm this switch before the POST finishes. A late
      // response must not clear a newer request or override its feedback.
      guard pending?.request == operation.request else { return }
      pending?.submitting = false
      reload += 1
      switch rejection {
      case "POWER_STALE": feedback = "设备状态已变化，请核对再操作"
      case "POWER_BUSY": feedback = "已有操作正在执行，请稍后再试"
      case "HEATER_INTERLOCK": feedback = "加热保护中，暂时无法开启"
      case "FORBIDDEN", "SIGN_IN": self.unit = nil; clearFeeder(); readIssue = "设备授权已变化，请刷新"
      // An interrupted response is ambiguous. Poll for this receipt without resending.
      default: return
      }
      pending = nil
      refreshing = true
    }
  }
}

private extension UnitPowerPanel {
  func clearFeeder() {
    showFeeder = false
    feedConfirmation = nil
    lastStopTarget = nil
    feederRequest = nil
    feederMessage = nil
    awaitingFeederRead = false
  }

  var feederStatus: some View {
    TimelineView(.periodic(from: .now, by: 1)) { tick in
      let power = unit?.feeder?.power(at: tick.date)
      if lastStopTarget != nil {
        let control = unit?.feeder?.control
        let paused = control?.plan?.remote == false
        let scheduled = control?.plan?.automatic == true
        HStack(spacing: 12) {
          Button {
            confirmation = nil
            showFeeder = true
          } label: {
            HStack(spacing: 6) {
              Image(systemName: scheduled ? "clock.fill" : paused ? "pause.circle.fill" : "fork.knife.circle.fill")
                .font(.title3).foregroundStyle(PetPalette.sun)
              VStack(alignment: .leading, spacing: 2) {
                Text(power == true ? "喂食器已通电" : power == nil ? "喂食器暂无读数" :
                     scheduled ? "自动喂食已开启" : paused ? "喂食已暂停" : "自动喂食已关闭")
                  .font(.caption.bold())
                Text(power == true ? "请及时关停" : "投喂详情").font(.caption2)
              }.foregroundStyle(power == true ? PetPalette.sun : .white)
              Image(systemName: "chevron.right").font(.caption2)
            }.frame(minHeight: 44).contentShape(Rectangle())
          }.accessibilityIdentifier("live.power.feeder")
          if !compact { Spacer(minLength: 0) }
          // Keep a direct emergency action when delivery is possible or the state is uncertain.
          if power != false || control?.pending == true || control?.review == true ||
              feederRequest != nil || awaitingFeederRead {
            stopButton(inDetails: false)
          }
        }.lineLimit(1).minimumScaleFactor(0.8)
          .allowsHitTesting(!showFeeder).accessibilityHidden(showFeeder)
      } else {
        // A monitor-only server advertises no control capability.
        Text(unit?.feeder == nil ? "喂食器未配置" :
              power == true ? "喂食器已通电 · 请及时关停" :
              power == false ? "喂食器已关 · 仅监测" : "喂食器暂无读数 · 请现场核对")
          .font(.caption.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
          .foregroundStyle(power == true ? PetPalette.sun : .white.opacity(0.88))
          .accessibilityIdentifier("live.power.feeder")
      }
    }
  }

  func stopButton(inDetails: Bool) -> some View {
    Button {
      guard inDetails == showFeeder, let target = lastStopTarget, feederRequest?.kind != .stop else { return }
      showFeeder = true
      submitFeeder(.stop, target: target)
    } label: {
      VStack(spacing: 1) {
        Text(feederRequest?.kind == .stop ? "提交中" : "急停").font(.subheadline.bold())
        Text("暂停全部喂食").font(.caption2)
      }.frame(minWidth: 78, minHeight: 44).foregroundStyle(.white)
        .background(Color(red: 0.70, green: 0.14, blue: 0.17), in: .rect(cornerRadius: 13))
        .contentShape(Rectangle())
    }.buttonStyle(.plain)
      .disabled(lastStopTarget == nil || feederRequest?.kind == .stop)
      .accessibilityLabel("立即关停喂食器并暂停所有喂食")
      .accessibilityIdentifier(inDetails ? "live.feeder.stop" : "live.power.stop")
  }

  func availability(at date: Date) -> Feeder.Availability {
    guard let unit else { return .blocked(readIssue ?? "正在读取喂食器状态…") }
    guard feederRequest == nil, !awaitingFeederRead, !refreshing else {
      return .blocked("正在核对设备状态，请稍候")
    }
    guard scenePhase == .active else { return .blocked("请返回直播画面后再操作") }
    return unit.feeding(playing: playing, at: date)
  }

  func cancelFeedConfirmation(_ reason: String) {
    guard feedConfirmation != nil else { return }
    feedConfirmation = nil
    feederMessage = reason
  }

  func prepareFeed() {
    guard feederRequest == nil, feedConfirmation == nil, showFeeder else { return }
    guard let choice = availability(at: .now).portion else {
      feederMessage = "状态已变化，本次未发送。请核对后再试。"
      return
    }
    feederMessage = nil
    feedConfirmation = choice
  }

  func confirmFeed(_ choice: Feeder.Portion) {
    guard showFeeder, feedConfirmation == choice else { return }
    guard availability(at: .now).portion == choice else {
      cancelFeedConfirmation("时长、状态或次数已变化，本次未发送。请重新确认。")
      return
    }
    submitFeeder(.feed, target: choice.target)
  }

  var feederDetails: some View {
    let date = max(feederTick, .now)
    let power = unit?.feeder?.power(at: date)
    let state = availability(at: date)
    return VStack(spacing: 12) {
      HStack(spacing: 14) {
        stopButton(inDetails: true)
        VStack(alignment: .leading, spacing: 2) {
          Text("喂食器").font(.headline)
          Text(power == true ? "已通电，请及时关停" : power == false ? "电机已关停" : "开关状态待核实")
            .font(.caption.bold()).foregroundStyle(power == false ? PetPalette.positive : PetPalette.danger)
        }
        Spacer(minLength: 0)
        Button("收起") { showFeeder = false }.frame(minWidth: 44, minHeight: 44)
      }
      ScrollView {
        if let control = unit?.feeder?.control, let plan = control.plan {
          feederPlan(control, plan, at: date)
        }
      }
      .scrollBounceBehavior(.basedOnSize)
      feederFeedback(state)
      feederActions(state)
    }
    .padding(.horizontal, 18).padding(.top, 20).padding(.bottom, 10)
    .background(PetPalette.canvas).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
    .dynamicTypeSize(...DynamicTypeSize.xLarge)
    .task {
      // Only the displayed values change on a tick. Keep the controls in a stable view hierarchy.
      while !Task.isCancelled {
        feederTick = .now
        try? await Task.sleep(for: .seconds(1))
      }
    }
    .onChange(of: state.portion) {
      if feedConfirmation != state.portion {
        cancelFeedConfirmation("时长、状态或次数已变化，本次未发送。请重新确认。")
      }
    }
  }

  func feederPlan(_ control: Feeder.Control, _ plan: Feeder.Plan, at date: Date) -> some View {
    let issue = unit?.automaticIssue(at: date)
    let target = unit?.feederTarget
    let updating = feederRequest?.kind.isSchedule == true
    let waiting = feederRequest != nil || awaitingFeederRead || refreshing
    return VStack(alignment: .leading, spacing: 8) {
      Toggle(isOn: Binding(get: { plan.automatic }, set: { enabled in
        guard enabled != plan.automatic, let target, unit?.feederTarget == target,
              unit?.automaticIssue(at: .now) == nil, scenePhase == .active, showFeeder,
              feederRequest == nil, !awaitingFeederRead, !refreshing, feedConfirmation == nil else { return }
        submitFeeder(enabled ? .autoOn : .autoOff, target: target)
      })) {
        Label("自动喂食", systemImage: "clock").font(.headline)
      }
      .tint(PetPalette.positive)
      .disabled(issue != nil || waiting || feedConfirmation != nil || scenePhase != .active)
      .accessibilityIdentifier("live.feeder.automatic")
      if !plan.times.isEmpty {
        Text("\(days(plan.weekdays)) \(plan.times.joined(separator: "、"))（北京时间）")
          .monospacedDigit().fixedSize(horizontal: false, vertical: true)
      }
      if updating {
        Text("正在更新定时…")
      } else if let issue, !control.pending, !control.review, issue != control.reason {
        Text(issue).foregroundStyle(PetPalette.warning)
      } else if issue == nil {
        Text(plan.automatic ? "按时自动投喂，错过不补喂" : "时间已保留，打开后从下一餐开始")
          .foregroundStyle(PetPalette.secondary)
      }
      Divider()
      if let used = control.manualUsed, control.manualIndependent == true {
        HStack {
          Text("今日手动 \(used) 次").font(.subheadline.bold())
          Spacer(minLength: 4)
          Text("自动 \(max(0, control.usedCount - used)) 次")
        }.monospacedDigit()
      }
      Text("每次目标 \(plan.durationLabel)" + (plan.seconds == 0.5 ? " · 设备 1 秒自动关停保护" : ""))
    }
    .font(.footnote).frame(maxWidth: .infinity, alignment: .leading).petPanel()
  }

  func feederFeedback(_ state: Feeder.Availability) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if let choice = feedConfirmation, state.portion == choice {
        Text("确认给本缸喂食 \(choice.plan.durationLabel)？").font(.headline)
        Text(choice.plan.automatic ? "手动喂食不会取消定时餐，请核对实际出粮量。" : "本次只喂一次，自动喂食仍然关闭。")
      } else {
        if let message = feederMessage ?? (awaitingFeederRead ? "请求已接收，正在核对设备回执。" : nil) {
          Text(message).accessibilityIdentifier("live.feeder.feedback")
        }
        // A tank-wide receipt could also belong to a scheduled meal. Keep it distinct from local errors.
        if feederRequest == nil, !awaitingFeederRead, let latest = unit?.feeder?.control?.latest {
          Text("最近回执 · " + latest)
            .accessibilityIdentifier(feederMessage == nil ? "live.feeder.feedback" : "live.feeder.latest")
        }
        if let reason = state.reason, feederRequest == nil, !awaitingFeederRead || unit == nil {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "lock.fill").accessibilityHidden(true)
            Text(reason).accessibilityIdentifier("live.feeder.reason")
          }.foregroundStyle(PetPalette.warning)
        } else if state.portion != nil && feederMessage == nil {
          Text(unit?.feeder?.control?.manualIndependent == true ? "手动喂食不限次数，每次需确认。" : "点按后需再次确认。").foregroundStyle(PetPalette.secondary)
        }
      }
    }
    .font(.footnote.weight(.medium)).fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder func feederActions(_ state: Feeder.Availability) -> some View {
    if let choice = feedConfirmation {
      HStack(spacing: 14) {
        Button {
          feedConfirmation = nil
        } label: {
          Text("取消").frame(width: 78, height: 50).contentShape(Rectangle())
        }.accessibilityIdentifier("live.feeder.cancel")
        Button { confirmFeed(choice) } label: {
          Text("确认喂食 \(choice.plan.durationLabel)").frame(maxWidth: .infinity, minHeight: 50).contentShape(Rectangle())
        }.buttonStyle(PetActionStyle()).disabled(state.portion != choice)
          .accessibilityIdentifier("live.feeder.confirm")
      }
    } else {
      Button { prepareFeed() } label: {
        Group {
          if feederRequest != nil || awaitingFeederRead || unit?.feeder?.control?.pending == true {
            HStack { ProgressView().controlSize(.small); Text(feederRequest?.kind.isSchedule == true ? "正在更新定时" : "正在核对状态") }
          } else if case .paused = state {
            Label("远程喂食已暂停", systemImage: "pause.circle")
          } else if let choice = state.portion {
            Label("手动喂食 \(choice.plan.durationLabel)", systemImage: "fork.knife")
          } else {
            Label("暂不可喂食", systemImage: "lock.fill")
          }
        }
        .frame(maxWidth: .infinity, minHeight: 50).contentShape(Rectangle())
      }.buttonStyle(PetActionStyle()).disabled(state.portion == nil)
        .accessibilityHint(state.reason ?? "点按后需再次确认")
        .accessibilityIdentifier("live.feeder.feed")
    }
  }

  func days(_ weekdays: [Int]) -> String {
    if Set(weekdays) == Set(1...7) { return "每天" }
    let names = ["一", "二", "三", "四", "五", "六", "日"]
    return "周" + weekdays.sorted().compactMap { (1...7).contains($0) ? names[$0 - 1] : nil }.joined(separator: "、")
  }

  func submitFeeder(_ kind: Feeder.Action, target: Feeder.Target) {
    let request = FeederRequest(kind: kind)
    feederRequest = request
    feedConfirmation = nil
    confirmation = nil
    feederMessage = kind.isSchedule ? nil : kind == .stop ? "正在提交急停请求…" : "正在提交喂食请求…"
    Task {
      let message: String?
      do {
        try await PetService.shared.requestFeeder(kind, target: target, request: request.id,
                                                  pet: pet, channel: channel, token: token)
        message = nil
      } catch where kind.isSchedule {
        message = "定时更改未确认，请核对刷新后的开关状态。"
      } catch PetService.Issue.api(let code) where kind == .feed &&
          ["FEEDER_STALE", "FEEDER_BLOCKED", "FORBIDDEN", "SIGN_IN", "ROOM_CHANGED"].contains(code) {
        message = ["FORBIDDEN", "SIGN_IN", "ROOM_CHANGED"].contains(code)
          ? "本次未获授权，请重新进入直播间核对权限。"
          : "喂食条件已变化，后台未接受本次投喂。"
      } catch {
        message = kind == .stop ? "急停未确认，请立即现场关停。" : "请求未确认，请现场核实，勿重复投喂。"
      }
      // An emergency stop supersedes even an in-flight feed. Never retry a command.
      guard feederRequest?.id == request.id else { return }
      feederMessage = message
      feederRequest = nil
      awaitingFeederRead = true
      reload += 1
    }
  }
}
