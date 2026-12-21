import SwiftUI

/// A proposal is distinct from the unit's active plan, even when its times match.
struct CareProposal: View {
  let plan: KeeperPlan
  let proposal: KeeperPlan.Draft
  private func difference(_ title: String, _ old: String, _ new: String) -> some View {
    CareRow {
      Text(title).foregroundStyle(PetPalette.secondary)
      if old != new {
        Text(old).foregroundStyle(PetPalette.secondary).strikethrough()
        Image(systemName: "arrow.right").font(.caption).accessibilityHidden(true)
      }
      Text(new).fontWeight(.semibold).foregroundStyle(old == new ? PetPalette.text : PetPalette.accent)
    }.monospacedDigit()
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      difference("开灯", plan.lightOn, proposal.lightOn)
      difference("关灯", plan.lightOff, proposal.lightOff)
      if plan.hasPump { difference("打氧泵", plan.oxygenAt, proposal.oxygenAt) }
      difference("喂养观察", plan.mealAt, proposal.mealAt)
      if !proposal.note.isEmpty {
        Text(proposal.note).textSelection(.enabled)
      } else if !plan.note.isEmpty {
        Text("清空共享备注").foregroundStyle(PetPalette.warning)
      }
    }.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
      .padding(12).background(PetPalette.canvas, in: .rect(cornerRadius: 14))
  }
}

struct KeeperObservationCard: View {
  let plan: KeeperPlan
  let assessing: Bool
  let problem: String?
  let assess: () -> Void
  let adopt: (KeeperPlan.Assessment) -> Void
  @Environment(\.dynamicTypeSize) private var type

  private func indicator(_ title: String, _ symbol: String, _ value: String, _ tint: Color) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Label(title, systemImage: symbol).font(.caption.weight(.medium)).foregroundStyle(PetPalette.secondary)
      Text(value).font(.subheadline.bold()).foregroundStyle(tint).fixedSize(horizontal: false, vertical: true)
    }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
      .background(tint.opacity(0.09), in: .rect(cornerRadius: 14)).accessibilityElement(children: .combine)
  }
  private func healthTint(_ value: String) -> Color {
    switch value {
    case "暂未见异常": PetPalette.positive
    case "疑似生病", "需尽快就医": PetPalette.danger
    default: PetPalette.secondary
    }
  }
  private func observation(_ analysis: KeeperPlan.Assessment) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      let current = plan.assessmentCurrent
      Text((current ? "" : "上次观察 · ") + KeeperClock.date(analysis.at) + " · 北京时间")
        .font(.caption).foregroundStyle(current ? PetPalette.secondary : PetPalette.warning)
      let layout = type >= .xxxLarge
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        : AnyLayout(HStackLayout(alignment: .top, spacing: 8))
      layout {
        indicator("健康状态", "heart.text.square.fill", analysis.health, healthTint(analysis.health))
        indicator("心情推测", "face.smiling", analysis.mood, PetPalette.leafInk)
      }
      Text(analysis.advice).font(.subheadline).fixedSize(horizontal: false, vertical: true)
      DisclosureGroup {
        VStack(alignment: .leading, spacing: 8) {
          Text(analysis.hasImage ? "本次分析参考了镜头画面。" : "本次没有可用画面，只参考已有记录。")
          ForEach(analysis.evidence.indices, id: \.self) { i in
            Text("· " + analysis.evidence[i])
          }
          if !analysis.origin.isEmpty { Text("原产地  " + analysis.origin) }
          if !analysis.habits.isEmpty { Text("习性  " + analysis.habits) }
          Text(analysis.model + " · 可信度 " + analysis.confidence)
        }.frame(maxWidth: .infinity, alignment: .leading).font(.footnote)
          .foregroundStyle(PetPalette.secondary).padding(.top, 6)
      } label: {
        Text("观察依据与物种资料").font(.subheadline.weight(.medium))
      }
      Divider()
      Text(current ? "小比兜的建议" : "上次的建议").font(.subheadline.bold())
      Text(analysis.reason).font(.subheadline)
      if !current {
        Label("资料已更新或观察已过期，请重新分析。", systemImage: "clock.arrow.circlepath")
          .font(.footnote).foregroundStyle(PetPalette.warning)
      } else if analysis.recommendation == plan.draft {
        Label("建议保持当前安排", systemImage: "checkmark.circle.fill")
          .font(.subheadline).foregroundStyle(PetPalette.positive)
      } else {
        CareProposal(plan: plan, proposal: analysis.recommendation)
        if plan.smart == nil && plan.canEdit && plan.pending == nil {
          Button { adopt(analysis) } label: {
            Label("采用建议", systemImage: "calendar.badge.checkmark").frame(maxWidth: .infinity, minHeight: 34)
          }.buttonStyle(.bordered).disabled(assessing || !analysis.recommendation.validTimes)
            .accessibilityIdentifier("keeper.plan.adopt")
        }
      }
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        CareHeading("健康与心情", "heart.text.square")
        Spacer(minLength: 4)
        CareBadge(title: "AI 观察", color: PetPalette.leafInk)
      }
      if let latest = plan.assessment {
        observation(latest)
      } else {
        Text(plan.canAssess ? "结合物种习性、成长档案和环境读数，了解爱宠近况及调整计划的理由。" : "等待照护者分析爱宠状态和心情。")
          .font(.subheadline).foregroundStyle(PetPalette.secondary)
      }
      if let problem {
        Text(problem).font(.footnote).foregroundStyle(PetPalette.danger)
      }
      if plan.canAssess {
        Button(action: assess) {
          HStack {
            if assessing { ProgressView() } else { Image(systemName: "sparkles") }
            Text(assessing ? "小比兜正在观察…" : plan.assessment == nil ? "请小比兜观察" : "重新观察")
          }.font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(PetPalette.leafInk)
            .background(PetPalette.leafWash, in: .rect(cornerRadius: 14))
        }.buttonStyle(.plain).disabled(assessing).accessibilityIdentifier("keeper.plan.assess")
      }
      if plan.assessment != nil || plan.canAssess {
        Text("AI 仅提供观察线索。心情是行为推测，身体异常请咨询兽医。")
          .font(.footnote).foregroundStyle(PetPalette.secondary)
      }
    }.petPanel()
  }
}

struct CareReview: View {
  let plan: KeeperPlan
  let pending: KeeperPlan.Pending
  let choose: (KeeperPlan.Edit) -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      CareHeading(pending.canApprove ? "等待你确认" : "等待认养人同意", "person.crop.circle.badge.clock")
      Text("已有 \(pending.approved) / \(pending.required) 位认养人同意").font(.subheadline)
      if let smart = pending.smart {
        Text(smart.summary(pending.draft)).font(.subheadline).monospacedDigit()
        if !pending.note.isEmpty { Text(pending.note).font(.footnote) }
        Text(plan.smartImpact(smart, start: pending.automatic, legacy: !smart.explicitModes))
          .font(.footnote).foregroundStyle(PetPalette.warning)
      } else {
        CareProposal(plan: plan, proposal: pending.draft)
      }
      if !pending.reason.isEmpty { Text(pending.reason).font(.subheadline) }
      Text(pending.impact).font(.footnote).foregroundStyle(PetPalette.secondary)
      if pending.canApprove {
        Button { choose(.approve(pending)) } label: {
          Text("同意变更").frame(maxWidth: .infinity)
        }.buttonStyle(PetActionStyle()).accessibilityIdentifier("keeper.plan.approve")
        Button("不同意", role: .destructive) { choose(.reject(pending)) }
          .frame(maxWidth: .infinity, minHeight: 44).accessibilityIdentifier("keeper.plan.reject")
      }
      if pending.canWithdraw {
        Button("撤回变更") { choose(.withdraw(pending)) }
          .frame(maxWidth: .infinity, minHeight: 44).accessibilityIdentifier("keeper.plan.withdraw")
      }
    }.petPanel().overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(PetPalette.accent, lineWidth: 1) }
  }
}

extension KeeperPlan.Pending {
  var impact: String {
    if automatic && smart?.automatic == false { return "全部同意后，四项设备都将切换为手动。" }
    return automatic ? "全部同意后，设备条件满足时自动执行新计划。" : "全部同意后只更新计划，自动执行将暂停。"
  }
}
