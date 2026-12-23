import SwiftUI

/// Switch the order-independent rows to a column when the whole row cannot fit.
struct CareRow<Content: View>: View {
  @Environment(\.dynamicTypeSize) private var type
  @ViewBuilder var content: () -> Content
  var body: some View {
    if type.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 8, content: content)
    } else {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8, content: content).fixedSize(horizontal: true, vertical: false)
        VStack(alignment: .leading, spacing: 8, content: content)
      }
    }
  }
}

struct CareHeading: View {
  let title: String
  let symbol: String
  init(_ title: String, _ symbol: String) {
    self.title = title; self.symbol = symbol
  }
  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: symbol).foregroundStyle(PetPalette.accent).accessibilityHidden(true)
      Text(title).foregroundStyle(PetPalette.text)
    }.font(.headline).accessibilityAddTraits(.isHeader)
  }
}

struct CareBadge: View {
  let title: String
  let color: Color
  var body: some View {
    Text(title).font(.caption.weight(.semibold)).foregroundStyle(color)
      .padding(.horizontal, 9).padding(.vertical, 5)
      .background(color.opacity(0.11), in: Capsule())
  }
}

struct CareDaylight: View {
  let draft: KeeperPlan.Draft
  @Environment(\.dynamicTypeSize) private var type
  private var start: Int { KeeperPlan.Draft.minutes(draft.lightOn) ?? 0 }
  private var end: Int { KeeperPlan.Draft.minutes(draft.lightOff) ?? 0 }
  private var duration: String {
    let minutes = end - start
    if minutes <= 0 { return "请核对时间" }
    return "\(minutes / 60) 小时" + (minutes % 60 == 0 ? "" : " \(minutes % 60) 分")
  }
  private func label(_ icon: String, _ time: String) -> some View {
    HStack(spacing: 5) {
      Image(systemName: icon).foregroundStyle(PetPalette.accent)
      Text(time).monospacedDigit()
    }.font(.subheadline.weight(.semibold))
  }
  var body: some View {
    VStack(spacing: 10) {
      if type.isAccessibilitySize {
        VStack(alignment: .leading, spacing: 6) {
          label("sun.max.fill", draft.lightOn + " 开灯")
          label("moon.fill", draft.lightOff + " 关灯")
          Text("光照 " + duration).font(.footnote)
        }.frame(maxWidth: .infinity, alignment: .leading)
      } else {
        HStack(spacing: 2) {
          label("sun.max.fill", draft.lightOn)
          Spacer(minLength: 2)
          Text(duration).font(.footnote.weight(.medium)).foregroundStyle(PetPalette.secondary)
          Spacer(minLength: 2)
          label("moon.fill", draft.lightOff)
        }
      }
      GeometryReader { box in
        let left = box.size.width * CGFloat(start) / 1440
        let right = box.size.width * CGFloat(end) / 1440
        ZStack(alignment: .leading) {
          Capsule().fill(PetPalette.secondary.opacity(0.16))
          if end > start {
            Capsule().fill(LinearGradient(colors: [PetPalette.sun, .orange, PetPalette.sun],
                                          startPoint: .leading, endPoint: .trailing))
              .frame(width: right - left).offset(x: left)
            ForEach([left, right], id: \.self) { x in
              Circle().fill(PetPalette.surface).stroke(PetPalette.accent, lineWidth: 2)
                .frame(width: 10, height: 10).offset(x: x - 5)
            }
          }
        }.frame(height: 6)
      }.frame(height: 7)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("每天 \(draft.lightOn) 开灯，\(draft.lightOff) 关灯，光照 \(duration)")
  }
}

struct CareAgenda: View {
  let plan: KeeperPlan
  private var automated: Bool { plan.painted != nil || plan.smart != nil }
  private var items: [KeeperPlan.Item] {
    guard automated else { return plan.tasks }
    return plan.tasks.filter { item in
      guard item.mode == "设备自动" || item.mode == "按计划" else { return false }
      if item.title.hasPrefix("喂食器") {
        // An independent timer can remain active even with the smart plan paused.
        guard let painted = plan.painted else { return plan.enabled }
        guard let feeder = painted.feeder, feeder.ready, feeder.automatic else { return false }
        return !feeder.linked || (plan.enabled && feeder.active && !painted.hold)
      }
      guard plan.enabled, plan.ready else { return false }
      return !item.title.contains("晒背灯") || plan.painted?.baskReady != false
    }
  }
  @State private var expanded = Set<String>()
  @Environment(\.dynamicTypeSize) private var type

  private func symbol(_ title: String) -> String {
    if title.contains("氧") { return "bubbles.and.sparkles.fill" }
    if title.contains("晒背灯") { return "sun.max.fill" }
    if title.contains("开启照明") || title.contains("打开") || title.contains("开灯") { return "sun.max.fill" }
    if title.contains("关闭") || title.contains("关灯") { return "moon.stars.fill" }
    if title.contains("环境") { return "thermometer.medium" }
    return "fork.knife"
  }
  private func row(_ item: KeeperPlan.Item) -> some View {
    let key = item.title + item.time
    let showing = expanded.contains(key)
    let ink = item.mode == "设备自动" ? PetPalette.positive : PetPalette.accent
    return Button {
      if showing { expanded.remove(key) } else { expanded.insert(key) }
    } label: {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 10) {
          Text(item.time).font(.subheadline.bold()).monospacedDigit().fixedSize()
          Image(systemName: symbol(item.title)).font(.footnote.weight(.semibold))
            .foregroundStyle(ink).frame(width: 32, height: 32)
            .background(ink.opacity(0.10), in: Circle()).accessibilityHidden(true)
          if !type.isAccessibilitySize {
            Text(item.title).font(.subheadline.bold()).fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 0)
          CareBadge(title: item.mode, color: ink)
          Image(systemName: showing ? "chevron.up" : "chevron.down").font(.caption2.bold()).foregroundStyle(PetPalette.secondary)
        }
        if type.isAccessibilitySize { Text(item.title).font(.subheadline.bold()) }
        if showing {
          Text(item.detail).font(.footnote).foregroundStyle(PetPalette.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }.padding(.vertical, 9).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityHint(showing ? "收起详情" : "展开详情")
  }

  var body: some View {
    let tasks = items
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        CareHeading(automated ? "当前自动安排" : "每日安排", "calendar")
        Spacer()
        Text("北京时间").font(.caption).foregroundStyle(PetPalette.secondary)
      }.padding(.bottom, 6)
      if automated && tasks.isEmpty {
        Text("当前没有可执行的自动任务").font(.subheadline).foregroundStyle(PetPalette.secondary)
      }
      ForEach(tasks.indices, id: \.self) { index in
        if index > 0 { Divider() }
        row(tasks[index])
      }
      if !plan.note.isEmpty {
        Label(plan.note, systemImage: "note.text").font(.footnote).foregroundStyle(PetPalette.secondary)
          .frame(maxWidth: .infinity, alignment: .leading).padding(12).background(PetPalette.bar, in: .rect(cornerRadius: 12))
      }
    }.petPanel()
  }
}
