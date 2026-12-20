import SwiftUI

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
  @State private var lastStopTarget: Feeder.Target?
  @State private var feedConfirmation: Feeder.Portion?
  @State private var feederRequest: FeederRequest?
  @State private var feederMessage: String?
  @State private var awaitingFeederRead = false

  private struct Pending {
    let request = UUID()
    let outlet: PowerUnit.Outlet
    let started = Date()
  }
  @State private var unit: PowerUnit?
  @State private var confirmation: PowerUnit.Outlet?
  @State private var pending: Pending?
  @State private var sending = false
  @State private var feedback: String?
  @State private var readIssue: String?
  @State private var reload = 0
  @State private var refreshing = false
  @Environment(\.verticalSizeClass) private var sizeClass

  private var compact: Bool { sizeClass == .compact }
  private var busy: Bool { sending || pending != nil || unit?.latest?.waiting == true }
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
    guard let unit else { return readIssue ?? "正在读取设备状态…" }
    if let pending {
      if sending { return "正在提交\(pending.outlet.label)操作…" }
      if unit.latest?.id == pending.request && unit.latest?.status == "sent" {
        return "已发送，等待\(pending.outlet.label)回执…"
      }
      return "正在确认\(pending.outlet.label)状态…"
    }
    if unit.latest?.waiting == true { return "设备操作中，请稍候…" }
    if missing.count == unit.outlets.count { return lastReport(unit.observed) }
    if !missing.isEmpty { return missing.joined(separator: "、") + "暂无读数，暂不可控" }
    if !playing { return "画面恢复后可操作设备" }
    if confirmation != nil { return "请核对设备和操作" }
    if let feedback { return feedback }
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
        refresh
      }
      if let unit {
        // Keep both steps in the same space, including in landscape.
        if let confirmation {
          confirm(confirmation)
        } else {
          HStack(spacing: 6) {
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
    .onChange(of: playing) { if !playing { confirmation = nil; feedConfirmation = nil } }
    .sheet(isPresented: $showFeeder, onDismiss: { feedConfirmation = nil }) {
      feederDetails
        .presentationDetents([.height(355), .large])
        .presentationDragIndicator(.visible)
    }
  }

  private var status: some View {
    HStack(spacing: 5) {
      if busy || (unit == nil && readIssue == nil) {
        ProgressView().controlSize(.mini).tint(PetPalette.sun).accessibilityHidden(true)
      } else if readIssue != nil || !missing.isEmpty {
        Image(systemName: "lock.fill").foregroundStyle(PetPalette.sun).accessibilityHidden(true)
      }
      Text(notice).lineLimit(unit == nil ? 2 : 1).minimumScaleFactor(0.82)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("live.power.status")
    }.font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.88))
  }

  private var refresh: some View {
    Button {
      confirmation = nil
      refreshing = true
      reload += 1
    } label: {
      HStack(spacing: 4) {
        if refreshing { ProgressView().controlSize(.mini).tint(PetPalette.sun) }
        else { Image(systemName: "arrow.clockwise") }
        Text("刷新")
      }.font(.caption.bold()).foregroundStyle(PetPalette.sun)
        .padding(.horizontal, 9).frame(height: 30)
        .background(PetPalette.sun.opacity(0.14), in: Capsule())
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }.fixedSize().disabled(refreshing || sending || (unit == nil && readIssue == nil))
      .accessibilityLabel("刷新").accessibilityHint("重新读取设备状态")
      .accessibilityIdentifier("live.power.refresh")
  }

  private func confirm(_ outlet: PowerUnit.Outlet) -> some View {
    HStack(spacing: 8) {
      Text("要\(action(outlet))\(outlet.label)吗？").font(.subheadline.weight(.medium))
        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      Button { confirmation = nil } label: {
        Text("取消").frame(width: 52, height: 44).background(.white.opacity(0.13), in: Capsule())
      }
      Button { submit(outlet) } label: {
        Text("确认").frame(width: 64, height: 44)
          .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
      }.accessibilityIdentifier("live.power.confirm")
        .disabled(!playing || busy || refreshing || !outlet.available)
    }.font(.subheadline.bold()).frame(minHeight: compact ? 48 : 62)
  }

  private func action(_ outlet: PowerUnit.Outlet) -> String { outlet.on == true ? "关闭" : "开启" }

  private func control(_ outlet: PowerUnit.Outlet) -> some View {
    let on = outlet.on == true
    let icon = outlet.outlet == 1 ? "thermometer.medium" : outlet.outlet == 2 ? "bubbles.and.sparkles" : "lightbulb.fill"
    let label = outlet.on == nil ? "暂无读数" : on ? "已开启" : outlet.available ? "已关闭" : "启动保护中"
    let working = pending?.outlet.outlet == outlet.outlet
    let enabled = playing && !busy && !refreshing && outlet.available
    return Button {
      if outlet.outlet == 3 { submit(outlet) }
      else { confirmation = outlet }
    } label: {
      VStack(spacing: 4) {
        HStack(spacing: 4) {
          Image(systemName: icon).font(.footnote.weight(.semibold))
          Text(outlet.label).font(.subheadline.bold())
        }
        HStack(spacing: 3) {
          Image(systemName: !outlet.available ? "lock.fill" : on ? "power.circle.fill" : "power.circle")
          Text(working ? "确认中…" : label)
        }.font(.caption2.weight(.medium)).opacity(0.88)
      }
      .lineLimit(1).minimumScaleFactor(0.8).padding(.horizontal, 4)
      .frame(maxWidth: .infinity, minHeight: compact ? 48 : 62)
      .foregroundStyle(on ? PetPalette.mediaShade : .white)
      .background(on ? PetPalette.sun : Color.white.opacity(outlet.available ? 0.16 : 0.09),
                  in: .rect(cornerRadius: 13))
      .contentShape(Rectangle())
    }.disabled(!enabled)
      .accessibilityLabel(outlet.label).accessibilityValue(working ? "确认中" : label)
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
        if let current {
          readIssue = nil
          if let confirmation, !current.outlets.contains(confirmation) || busy { self.confirmation = nil }
          if let pending, !sending {
            let target = pending.outlet
            if let result = current.latest, result.id == pending.request, !result.waiting {
              switch result.status {
              case "confirmed": feedback = "\(target.label)已\(action(target))"
              case "blocked": feedback = "设备保护或状态已变，操作未执行"
              case "cancelled": feedback = "本次操作已取消"
              default: feedback = "未确认结果，请核对设备状态"
              }
              self.pending = nil
            } else if Date().timeIntervalSince(pending.started) > 15 {
              feedback = "未收到回执，请核对设备状态"
              self.pending = nil
            }
          }
        } else {
          confirmation = nil
          readIssue = "本缸暂无可操作的设备。认养后仍需管理员单独授权。"
          return
        }
      } catch {
        guard !Task.isCancelled, cycle == reload else { return }
        refreshing = false
        unit = nil
        confirmation = nil
        feedConfirmation = nil
        // A transient read error must not remove the emergency stop. The server
        // still validates the current account, room and kit on every command.
        if case PetService.Issue.api(let code) = error,
           ["SIGN_IN", "ROOM_CHANGED", "FORBIDDEN"].contains(code) { clearFeeder() }
        if case PetService.Issue.api("SIGN_IN") = error { readIssue = "请重新登录后操作设备"; return }
        if case PetService.Issue.api("ROOM_CHANGED") = error { readIssue = "设备与直播间不匹配，请重新进入直播间"; return }
        readIssue = "设备状态读取失败，正在重试"
      }
      let expedited = busy || feederRequest != nil || unit?.feeder?.control?.pending == true
      try? await Task.sleep(for: .seconds(expedited ? 1 : 2))
    }
  }

  private func submit(_ outlet: PowerUnit.Outlet) {
    guard let unit, !busy, !refreshing, playing, outlet.available, let expected = outlet.on,
          unit.outlets.contains(outlet) else { return }
    confirmation = nil
    feedback = nil
    let operation = Pending(outlet: outlet)
    pending = operation
    sending = true
    Task {
      defer { sending = false; reload += 1 }
      do {
        _ = try await PetService.shared.switchOutlet(pet: pet, channel: channel, kit: unit.kit,
          outlet: outlet.outlet, expected: expected, request: operation.request, token: token)
      } catch {
        // An interrupted response is ambiguous. Poll this request's receipt without sending it again.
        guard case PetService.Issue.api(let code) = error else { return }
        switch code {
        case "POWER_STALE": feedback = "设备状态已变化，请核对再操作"
        case "POWER_BUSY": feedback = "已有操作正在执行，请稍后再试"
        case "HEATER_INTERLOCK": feedback = "加热保护中，暂时无法开启"
        case "FORBIDDEN", "SIGN_IN": self.unit = nil; clearFeeder(); readIssue = "设备授权已变化，请刷新"
        default: return
        }
        pending = nil
      }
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
  }

  var feederStatus: some View {
    TimelineView(.periodic(from: .now, by: 1)) { tick in
      let power = unit?.feeder?.power(at: tick.date)
      if lastStopTarget != nil {
        HStack(spacing: 6) {
          Button {
            confirmation = nil
            showFeeder = true
          } label: {
            HStack(spacing: 4) {
              VStack(alignment: .leading, spacing: 2) {
                Text(power == true ? "喂食器已通电" : power == false ? "喂食器已关" : "喂食器暂无读数")
                  .font(.caption.bold())
                Text(power == true ? "请及时关停" : "投喂详情").font(.caption2)
              }.foregroundStyle(power == true ? PetPalette.sun : .white)
              Image(systemName: "chevron.right").font(.caption2)
            }.frame(minHeight: 44).contentShape(Rectangle())
          }.accessibilityIdentifier("live.power.feeder")
          if !compact { Spacer(minLength: 0) }
          stopButton
        }.lineLimit(1).minimumScaleFactor(0.8)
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

  var stopButton: some View {
    Button {
      guard let target = lastStopTarget, feederRequest?.kind != .stop else { return }
      showFeeder = true
      submitFeeder(.stop, target: target)
    } label: {
      VStack(spacing: 1) {
        Text(feederRequest?.kind == .stop ? "提交中" : "急停").font(.subheadline.bold())
        Text("并暂停计划").font(.caption2)
      }.frame(minWidth: 74, minHeight: 44).foregroundStyle(.white)
        .background(Color(red: 0.70, green: 0.14, blue: 0.17), in: .rect(cornerRadius: 13))
    }.buttonStyle(.plain)
      .disabled(lastStopTarget == nil || feederRequest?.kind == .stop)
      .accessibilityLabel("立即关停喂食器并暂停计划").accessibilityIdentifier("live.feeder.stop")
  }

  func availablePortion(at date: Date) -> Feeder.Portion? {
    guard feederRequest == nil, !awaitingFeederRead, !refreshing else { return nil }
    return unit?.portion(playing: playing, at: date)
  }

  var feederDetails: some View {
    VStack(spacing: 10) {
      HStack {
        Text("喂食器").font(.headline)
        Spacer()
        Button("收起") { showFeeder = false }.frame(minHeight: 44)
      }
      TimelineView(.periodic(from: .now, by: 1)) { tick in
        let power = unit?.feeder?.power(at: tick.date)
        let portion = availablePortion(at: tick.date)
        VStack(spacing: 12) {
          ScrollView {
            VStack(alignment: .leading, spacing: 8) {
              if let control = unit?.feeder?.control {
                if let plan = control.plan {
                  Text("每次 \(plan.seconds) 秒 · 克数未测 · 今日已计 \(control.usedCount)/\(plan.dailyLimit) 次")
                    .font(.subheadline.bold())
                  if let used = control.manualUsed, let limit = control.manualLimit {
                    Text("手动已用 \(used)/\(limit) 次 · 定时预留 \(plan.reservedCount) 次")
                  } else if plan.reservedCount > 0 {
                    Text("手动次数待核对 · 定时预留 \(plan.reservedCount) 次")
                  }
                  Text("北京时间 · \(days(plan.weekdays))")
                  Text(plan.minGapMinutes == 0 ? "确认关停后可再次喂食" : "至少间隔 \(plan.minGapMinutes) 分钟")
                  Text(plan.automatic ? "自动投喂 " + plan.times.joined(separator: "、") : "自动投喂已关闭")
                  Text(plan.reservedCount > 0
                    ? "定时预留次数不可手动使用，计划由管理员在电脑端设置。"
                    : "手动和自动投喂共用次数与间隔，计划由管理员在电脑端设置。")
                } else {
                  Text("管理员尚未在电脑端设置投喂计划。")
                }
                if !playing {
                  Text("画面恢复后才可喂食")
                } else if power == false || !control.canFeed {
                  Text(control.reason).fontWeight(.semibold)
                }
                if let latest = control.latest { Text("上次反馈 · " + latest) }
              } else {
                Text(readIssue ?? "正在刷新喂食器状态…")
              }
            }.frame(maxWidth: .infinity, alignment: .leading).font(.footnote)
          }
          if let choice = feedConfirmation {
            Text("确认启动 1 秒？克数未测。" + confirmationUsage(choice))
              .font(.footnote.bold()).frame(maxWidth: .infinity, alignment: .leading)
          } else if let feederMessage {
            Text(feederMessage).font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityIdentifier("live.feeder.feedback")
          }
          Text(power == true ? "喂食器已通电，请及时关停" : power == false ? "喂食器已关，实际出粮请现场核对" : "喂食器暂无读数，请现场核对")
            .font(.footnote.bold()).foregroundStyle(power == false ? PetPalette.secondary : PetPalette.danger)
            .frame(maxWidth: .infinity, alignment: .leading)
          HStack(spacing: 10) {
            stopButton
            if let choice = feedConfirmation {
              Button("取消") { feedConfirmation = nil }.frame(minWidth: 44, minHeight: 44)
              Button {
                guard feedConfirmation == choice, availablePortion(at: .now) == choice else {
                  feedConfirmation = nil
                  return
                }
                submitFeeder(.feed, target: choice.target)
              } label: {
                Text("确认喂食 1 秒").frame(maxWidth: .infinity, minHeight: 44)
              }.buttonStyle(PetActionStyle()).disabled(portion != choice)
                .accessibilityIdentifier("live.feeder.confirm")
            } else {
              Button {
                feederMessage = nil
                feedConfirmation = availablePortion(at: .now)
              } label: {
                Text("喂食 1 秒").frame(maxWidth: .infinity, minHeight: 44)
              }.buttonStyle(PetActionStyle()).disabled(portion == nil)
                .accessibilityIdentifier("live.feeder.feed")
            }
          }.lineLimit(1).minimumScaleFactor(0.8)
            .onChange(of: portion) { if portion != feedConfirmation { feedConfirmation = nil } }
        }
      }
    }
    .padding(.horizontal, 18).padding(.vertical, 10)
    .background(PetPalette.canvas).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
    .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }

  private func confirmationUsage(_ choice: Feeder.Portion) -> String {
    if let used = choice.manualUsed, let limit = choice.manualLimit {
      return "手动已用 \(used)/\(limit) 次，定时预留 \(choice.plan.reservedCount) 次。"
    }
    return "今日已计 \(choice.usedCount)/\(choice.plan.dailyLimit) 次。"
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
    feederMessage = kind == .stop ? "正在提交急停请求…" : "正在提交喂食请求…"
    Task {
      let message: String
      do {
        try await PetService.shared.requestFeeder(kind, target: target, request: request.id,
                                                  pet: pet, channel: channel, token: token)
        message = kind == .stop ? "急停请求已接收，请现场确认关停。" : "喂食请求已接收，请核对关停与出粮情况。"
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
