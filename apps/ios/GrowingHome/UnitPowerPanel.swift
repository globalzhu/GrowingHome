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

  private var busy: Bool { sending || pending != nil || unit?.latest?.waiting == true }
  private var notice: String {
    if !playing { return "画面恢复后可操作设备" }
    if let pending {
      if sending { return "正在提交\(pending.outlet.label)操作…" }
      if unit?.latest?.id == pending.request && unit?.latest?.status == "sent" {
        return "已发送，等待\(pending.outlet.label)回报状态…"
      }
      return "正在确认\(pending.outlet.label)的状态…"
    }
    if unit?.latest?.waiting == true { return "有操作正在执行，请稍候…" }
    if unit?.outlets.contains(where: { $0.on == nil }) == true { return "部分读数已过期，正在刷新…" }
    return feedback ?? "点击设备切换开关"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let unit {
        HStack {
          Text(unit.name).font(.subheadline.bold()).lineLimit(1)
          Spacer(minLength: 6)
          if busy { ProgressView().controlSize(.small).tint(PetPalette.sun) }
          Text(notice).font(.caption).multilineTextAlignment(.trailing)
            .foregroundStyle(.white.opacity(0.86)).accessibilityIdentifier("live.power.status")
        }
        HStack(spacing: 8) {
          ForEach(unit.outlets, id: \.outlet) { outlet in
            control(outlet)
          }
        }
        if let confirmation {
          HStack(spacing: 10) {
            Text("要\(action(confirmation))\(confirmation.label)吗？").font(.subheadline.weight(.medium))
            Spacer(minLength: 4)
            Button("取消") { self.confirmation = nil }.frame(minWidth: 44, minHeight: 44)
            Button("确认") { submit(confirmation) }
              .frame(minWidth: 58, minHeight: 44)
              .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
              .accessibilityIdentifier("live.power.confirm")
              .disabled(!playing || busy)
          }.font(.subheadline.bold())
        }
      } else if let readIssue {
        HStack {
          Label(readIssue, systemImage: "lock.fill").font(.subheadline)
          Spacer(minLength: 8)
          Button("刷新") { reload += 1 }.font(.subheadline.bold()).foregroundStyle(PetPalette.sun)
            .frame(minWidth: 44, minHeight: 44)
        }
      } else {
        HStack {
          ProgressView().tint(.white)
          Text("正在读取本缸设备…").font(.subheadline)
        }.frame(minHeight: 44)
      }
    }.buttonStyle(.plain).padding(12).frame(maxWidth: .infinity, alignment: .leading)
      .background(.black.opacity(0.63), in: .rect(cornerRadius: 20))
      .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.16)) }
      .task(id: reload) { await observe() }
      .onChange(of: playing) { if !playing { confirmation = nil } }
  }

  private func action(_ outlet: PowerUnit.Outlet) -> String { outlet.on == true ? "关闭" : "开启" }

  private func control(_ outlet: PowerUnit.Outlet) -> some View {
    let on = outlet.on == true
    let icon = outlet.outlet == 1 ? "thermometer.medium" : outlet.outlet == 2 ? "bubbles.and.sparkles" : "lightbulb.fill"
    let label = outlet.on == nil ? "暂无读数" : on ? "已开启" : outlet.available ? "已关闭" : "启动保护中"
    let selected = confirmation == outlet
    let working = pending?.outlet.outlet == outlet.outlet
    return Button {
      if outlet.outlet == 3 { submit(outlet) }
      else { confirmation = selected ? nil : outlet }
    } label: {
      VStack(spacing: 5) {
        HStack {
          Image(systemName: icon).font(.title3)
          Spacer()
          Image(systemName: !outlet.available ? "lock.fill" : on ? "power.circle.fill" : "power.circle")
            .font(.title3)
        }
        Text(outlet.label).font(.subheadline.bold()).frame(maxWidth: .infinity, alignment: .leading)
        Text(working ? "确认中…" : label).font(.caption).frame(maxWidth: .infinity, alignment: .leading)
      }.lineLimit(1).minimumScaleFactor(0.8).padding(10).frame(maxWidth: .infinity)
        .foregroundStyle(on ? PetPalette.mediaShade : .white)
        .background(on ? PetPalette.sun : .white.opacity(0.15), in: .rect(cornerRadius: 14))
        .overlay { if selected { RoundedRectangle(cornerRadius: 14).strokeBorder(.white, lineWidth: 2) } }
    }.disabled(!playing || busy || !outlet.available || (confirmation != nil && !selected))
      .accessibilityLabel(outlet.label).accessibilityValue(working ? "确认中" : label)
      .accessibilityHint(outlet.available ? "点按\(action(outlet))" : "")
      .accessibilityIdentifier("live.power.\(outlet.outlet)")
  }

  private func observe() async {
    while !Task.isCancelled {
      do {
        let current = try await PetService.shared.powerUnit(pet: pet, channel: channel, token: token)
        try Task.checkCancellation()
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
    guard let unit, !busy, playing, outlet.available, let expected = outlet.on,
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
