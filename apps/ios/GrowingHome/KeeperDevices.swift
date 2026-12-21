import SwiftUI

struct KeeperDevices: View {
  let plan: KeeperPlan
  let refreshing: Bool
  let refresh: () -> Void
  let toggle: () -> Void
  @Environment(\.dynamicTypeSize) private var type
  private var status: String {
    if plan.smart?.automatic == false {
      return plan.painted?.feeder?.automatic == true ? "独立定时喂食中" : "全部手动"
    }
    if plan.enabled { return plan.online && plan.ready ? "自动执行中" : "已授权，等待设备就绪" }
    return plan.canEnable ? "自动执行已暂停" : "自动执行未开启"
  }
  private func reading(_ item: KeeperPlan.Outlet) -> some View {
    let state = item.on
    let color = state == true ? PetPalette.positive : PetPalette.secondary
    let icon = PowerUnit.symbol(for: item.outlet)
    let layout = type >= .xxxLarge
      ? AnyLayout(HStackLayout(spacing: 8))
      : AnyLayout(VStackLayout(alignment: .center, spacing: 5))
    return layout {
      Image(systemName: icon).foregroundStyle(color).font(.title3).accessibilityHidden(true)
      Text(item.outlet == 2 ? "打氧泵" : item.label).font(.footnote.bold())
      Text(state == nil ? "暂无读数" : state == true ? "已开启" : "已关闭")
        .font(.caption.weight(.medium)).foregroundStyle(color)
    }
    .frame(maxWidth: .infinity, alignment: type >= .xxxLarge ? .leading : .center)
    .padding(.horizontal, 4).padding(.vertical, 10)
    .background(state == true ? PetPalette.leafWash : PetPalette.canvas, in: .rect(cornerRadius: 12))
    .accessibilityElement(children: .combine)
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        CareHeading("设备联动", "switch.2")
        Spacer()
        Button(action: refresh) {
          HStack(spacing: 4) {
            if refreshing { ProgressView().controlSize(.small) }
            else { Image(systemName: "arrow.clockwise") }
            Text("刷新")
          }.font(.footnote.bold()).frame(minHeight: 44)
        }.accessibilityIdentifier("keeper.plan.refresh")
      }
      if !plan.outlets.isEmpty {
        let columns = type >= .xxxLarge ? 1 : plan.outlets.count > 3 ? 2 : plan.outlets.count
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 6) {
          ForEach(plan.outlets) { item in reading(item) }
        }
        if let notice = plan.baskingNotice {
          Text(notice).font(.footnote).foregroundStyle(PetPalette.secondary)
        }
      }
      if let observed = plan.observedAt, observed > 0 {
        Text("上报于 " + (plan.online ? KeeperClock.readingTime(observed) : KeeperClock.date(observed)) + " · 北京时间")
          .font(.caption).foregroundStyle(PetPalette.secondary)
      }
      Label(status, systemImage: plan.enabled ? "play.circle.fill" : "pause.circle")
        .font(.subheadline.bold()).foregroundStyle(plan.enabled ? PetPalette.positive : PetPalette.text)
        .accessibilityIdentifier("keeper.plan.status")
      if !plan.reason.isEmpty {
        Text(plan.reason).font(.footnote)
          .foregroundStyle(!plan.online || (plan.canEnable && !plan.ready && !plan.enabled) ? PetPalette.warning : PetPalette.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if (plan.smart == nil || plan.painted == nil) && plan.canEnable && (plan.enabled || plan.mayStart) {
        Button(action: toggle) {
          Label(plan.enabled ? "暂停自动执行" : "启用自动执行", systemImage: plan.enabled ? "pause.fill" : "play.fill")
            .font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 34)
        }.buttonStyle(.bordered)
          .accessibilityIdentifier(plan.enabled ? "keeper.plan.pause" : "keeper.plan.enable")
      }
      DisclosureGroup("自动执行范围") {
        Text(scope)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
      }.font(.footnote).foregroundStyle(PetPalette.secondary)
    }.petPanel()
  }
  private var scope: String {
    if let smart = plan.smart {
      return smart.summary(plan.draft) + "\n加热棒不参与计划。"
    }
    return plan.hasPump
      ? "按计划开关照明、检查并开启打氧泵，不自动停氧。加温和喂养由人照看。插孔读数只表示通断，请核实设备实际运行情况。"
      : "按计划开关照明。加温和喂养由人照看。插孔读数只表示通断，请核实设备实际运行情况。"
  }
}
