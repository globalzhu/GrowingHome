import SwiftUI

/// The live player remains mounted while the panel opens, polls and closes.
struct UnitPowerPanel: View {
  let token, pet, channel: String
  let playing: Bool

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
    return "点按设备切换开关"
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
    .onChange(of: playing) { if !playing { confirmation = nil } }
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
    while !Task.isCancelled {
      do {
        let current = try await PetService.shared.powerUnit(pet: pet, channel: channel, token: token)
        try Task.checkCancellation()
        refreshing = false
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
        guard !Task.isCancelled else { return }
        refreshing = false
        unit = nil
        confirmation = nil
        if case PetService.Issue.api("SIGN_IN") = error { readIssue = "请重新登录后操作设备"; return }
        if case PetService.Issue.api("ROOM_CHANGED") = error { readIssue = "设备与直播间不匹配，请重新进入直播间"; return }
        readIssue = "设备状态读取失败，正在重试"
      }
      try? await Task.sleep(for: .seconds(busy ? 1 : 2))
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
        case "FORBIDDEN", "SIGN_IN": self.unit = nil; readIssue = "设备授权已变化，请刷新"
        default: return
        }
        pending = nil
      }
    }
  }
}
