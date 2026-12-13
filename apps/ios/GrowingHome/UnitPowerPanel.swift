import SwiftUI

struct PowerUnit: Decodable {
  struct Outlet: Decodable { let outlet: Int; let label: String; let on: Bool?; let canStart: Bool }
  struct Receipt: Decodable { let status: String }
  let kit, name: String
  let outlets: [Outlet]
  let latest: Receipt?
}

struct UnitPowerPanel: View {
  let token: String
  @Environment(\.dismiss) private var dismiss
  @State private var units: [PowerUnit]?
  @State private var feedback: String?
  @State private var sending = false
  private let receipts = ["queued":"等待执行","sent":"等待回读","confirmed":"排插已回读","unknown":"结果待确认","blocked":"操作受限","cancelled":"已取消"]

  var body: some View {
    NavigationStack {
      List {
        if let units {
          if units.isEmpty { Text("当前账号尚未绑定饲养单元设备") }
          ForEach(units, id: \.kit) { unit in
            Section(unit.name) {
              ForEach(unit.outlets, id: \.outlet) { o in
                HStack {
                  VStack(alignment: .leading) {
                    Text(o.label)
                    Text("插孔 \(o.outlet) · " + (o.on.map { $0 ? "开" : "关" } ?? "暂无读数")).font(.caption)
                    if o.outlet == 1 && !o.canStart { Text("加热启动保护中").font(.caption) }
                  }
                  Spacer()
                  Button(o.on == true ? "关闭" : "开启") { act(unit, o) }
                    .buttonStyle(.bordered).disabled(sending || o.on == nil || (o.on == false && !o.canStart))
                }
              }
              if let latest = unit.latest { Text(receipts[latest.status] ?? "结果待确认").font(.caption) }
            }
          }
        } else { Text(feedback == nil ? "正在读取插孔状态" : "暂无实时读数") }
        if let feedback { Text(feedback) }
      }
      .navigationTitle("饲养单元设备")
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
      .task(id: token) {
        while !Task.isCancelled {
          do { units = try await PetService.shared.powerUnits(token: token) }
          catch { if !Task.isCancelled { units = nil; feedback = "状态读取失败，正在重试" } }
          try? await Task.sleep(for: .seconds(2))
        }
      }
    }
  }

  private func act(_ unit: PowerUnit, _ o: PowerUnit.Outlet) {
    guard let expected = o.on, !sending else { return }
    sending = true
    Task {
      defer { sending = false }
      do {
        try await PetService.shared.switchOutlet(kit: unit.kit, outlet: o.outlet, expected: expected, token: token)
        feedback = nil
      } catch { feedback = "提交失败，请核对最新状态。" }
    }
  }
}
