import Charts
import SwiftUI

struct KeeperGrowthView: View {
  let pet, token: String
  let people: [KeeperHome.Archive.Person]
  @State private var selected: String?
  @State private var page: KeeperGrowthPage?
  @State private var loading = false
  @State private var request = UUID()
  @State private var problem: String?
  @State private var measure = "mass"

  var body: some View {
    List {
      if people.contains(where: { $0.member != nil }) {
        Picker("观察对象", selection: $selected) {
          Text("全部成员").tag(nil as String?)
          ForEach(people) { person in
            if let member = person.member { Text(person.name).tag(Optional(member)) }
          }
        }.accessibilityIdentifier("growth.member").listRowBackground(PetPalette.surface)
      }
      if let page, let archive = page.archive {
        Section("实测趋势") {
          Picker("指标", selection: $measure) {
            Text("体重（克）").tag("mass")
            Text("体长（厘米）").tag("length")
          }.pickerStyle(.segmented).accessibilityIdentifier("growth.measure")
          GrowthTrend(entries: page.series ?? page.entries, measure: measure,
                      people: archive.people, selected: selected)
        }.listRowBackground(PetPalette.surface)
        Section("成长时间线 · 北京时间") {
          if page.entries.isEmpty { Text("还没有可展示的记录。").foregroundStyle(PetPalette.secondary) }
          ForEach(page.entries) { item in entry(item) }
          if page.next != nil && !loading && problem == nil {
            Button("查看更多记录") { Task { await load(more: true) } }.accessibilityIdentifier("growth.more")
          }
        }.listRowBackground(PetPalette.surface)
      } else if page != nil {
        Text("当前无法查看这份成长轨迹，请确认认养关系。")
      }
      if loading { ProgressView("读取成长记录") }
      if let problem {
        Text(problem).font(.subheadline).foregroundStyle(PetPalette.secondary)
        Button("重试") { Task { await load(more: page?.next != nil) } }
      }
    }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
      .foregroundStyle(PetPalette.text).navigationTitle("成长轨迹").navigationBarTitleDisplayMode(.inline)
      .task(id: selected) { await load() }
      .refreshable { await load() }
  }

  private func entry(_ item: KeeperGrowthPage.Entry) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol(item.kind)).font(.subheadline).frame(width: 32, height: 32)
        .foregroundStyle(PetPalette.leafInk).background(PetPalette.leafWash, in: Circle()).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 5) {
        Text((item.member.map { $0 + " · " } ?? "") + item.title).font(.headline)
        if !item.detail.isEmpty { Text(item.detail).font(.subheadline) }
        Text(KeeperClock.date(item.at)).font(.caption).foregroundStyle(PetPalette.secondary)
      }
    }.padding(.vertical, 5).accessibilityElement(children: .combine)
  }
  private func symbol(_ kind: String) -> String {
    switch kind {
    case "mass": "scalemass"
    case "length": "ruler"
    case "meal": "fork.knife"
    case "trait": "pawprint"
    case "assessment": "heart.text.square"
    case "telemetry": "thermometer.medium"
    case "reel": "play.rectangle"
    case "plan", "execution": "calendar.badge.clock"
    default: "note.text"
    }
  }
  private func load(more: Bool = false) async {
    let member = selected
    let cursor = more ? page?.next : nil
    let id = UUID()
    request = id; loading = true; problem = nil
    if !more { page = nil }
    defer { if id == request { loading = false } }
    do {
      let result = try await PetService.shared.keeperGrowth(pet: pet, token: token, member: member, before: cursor)
      guard !Task.isCancelled, request == id, selected == member else { return }
      if let cursor, var current = page, current.next == cursor, result.archive != nil {
        var known = Set(current.entries.map(\.id))
        current.entries.append(contentsOf: result.entries.filter { known.insert($0.id).inserted })
        current.next = result.next == cursor ? nil : result.next
        page = current
      } else { page = result }
    } catch {
      guard !Task.isCancelled, request == id, selected == member else { return }
      switch error {
      case PetService.Issue.api("SIGN_IN"), PetService.Issue.api("FORBIDDEN"), PetService.Issue.api("MEMBER_REQUIRED"):
        page = nil; problem = "成员或权限已变化，请返回档案刷新。"
      default: problem = "暂时无法读取成长记录，请稍后重试。"
      }
    }
  }
}

private struct GrowthTrend: View {
  struct Point: Identifiable {
    let id, name: String
    let at: Date
    let value: Double
  }
  let entries: [KeeperGrowthPage.Entry]
  let measure: String
  let people: [KeeperHome.Archive.Person]
  let selected: String?

  private var points: [Point] {
    let grouped = people.contains { $0.member != nil }
    let names = Set(people.compactMap(\.member))
    return entries.compactMap { entry -> Point? in
      guard let number = measure == "mass" ? entry.grams : entry.cm, number > 0,
            selected == nil || selected == entry.member else { return nil }
      // A legacy, unassigned observation cannot be attributed to a tank mate.
      if grouped && (entry.member == nil || !names.contains(entry.member ?? "")) { return nil }
      return Point(id: entry.id, name: entry.member ?? people.first?.name ?? "实测",
                   at: Date(timeIntervalSince1970: entry.at / 1000), value: number)
    }.sorted { $0.at < $1.at }
  }

  var body: some View {
    let samples = points
    let label = measure == "mass" ? "体重（克）" : "体长（厘米）"
    if samples.isEmpty {
      Text("暂无" + label + "实测记录。").font(.subheadline).foregroundStyle(PetPalette.secondary)
    } else {
      Chart(samples) { point in
        LineMark(x: .value("观察时间", point.at), y: .value(label, point.value), series: .value("成员", point.name))
          .foregroundStyle(by: .value("成员", point.name)).symbol(by: .value("成员", point.name))
      }.chartYScale(domain: .automatic(includesZero: false))
        .chartLegend(position: .bottom, alignment: .leading)
        .frame(height: 190).environment(\.timeZone, KeeperClock.zone)
        .accessibilityLabel(label + "实测趋势")
      Text("最近 \(samples.count) 次实测。不同成员分别绘制，同一成员有两次实测后连线。")
        .font(.caption).foregroundStyle(PetPalette.secondary)
    }
  }
}
