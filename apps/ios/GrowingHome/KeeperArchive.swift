import AVKit
import SwiftUI

enum KeeperClock {
  static let zone = TimeZone(identifier: "Asia/Shanghai")!
  private static let formatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.timeZone = zone
    formatter.dateFormat = "yyyy年M月d日 HH:mm"
    return formatter
  }()
  private static let clock: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.timeZone = zone
    formatter.dateFormat = "HH:mm:ss"
    return formatter
  }()
  static func readingTime(_ ms: Double) -> String {
    clock.string(from: Date(timeIntervalSince1970: ms / 1000))
  }
  static func date(_ ms: Double) -> String {
    formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
  }
}

struct KeeperFilms: View {
  let reels: [KeeperHome.Reel]
  @State private var player: AVPlayer?
  @State private var selected: String?
  @State private var expanded = false

  var body: some View {
    Section("同缸影像日记") {
      if let latest = reels.first {
        film(latest)
        if reels.count > 1 {
          DisclosureGroup("更早的影像（\(reels.count - 1)）", isExpanded: $expanded) {
            ForEach(reels.dropFirst()) { reel in film(reel) }
          }.onChange(of: expanded) { if !expanded && selected != latest.id { stop() } }
        }
      } else {
        Text("收到连续的摄像头画面后，这里会出现第一段日记。").foregroundStyle(PetPalette.secondary)
      }
    }.listRowBackground(PetPalette.surface)
      .onDisappear { stop() }
      .onChange(of: reels.map(\.id)) { if let selected, !reels.contains(where: { $0.id == selected }) { stop() } }
  }
  @ViewBuilder private func film(_ reel: KeeperHome.Reel) -> some View {
    Button {
      guard let url = URL(string: PetService.apiBase + "/app/v1/" + reel.path) else { return }
      stop()
      selected = reel.id
      player = AVPlayer(url: url)
      player?.play()
    } label: {
      HStack {
        Image(systemName: "play.circle.fill").font(.title2).foregroundStyle(PetPalette.accent)
        Text(KeeperClock.date(reel.at)).font(.subheadline)
        Spacer(minLength: 4)
        Text("\(Int(reel.seconds.rounded())) 秒").font(.caption).foregroundStyle(PetPalette.secondary)
      }.frame(minHeight: 38)
    }.accessibilityIdentifier("keeper.film." + reel.id)
    if selected == reel.id, let player {
      VideoPlayer(player: player).aspectRatio(16/9, contentMode: .fit)
        .clipShape(.rect(cornerRadius: 12)).accessibilityLabel("影像日记播放")
    }
  }
  private func stop() { player?.pause(); player = nil; selected = nil }
}

struct KeeperArchiveView: View {
  let channel: PetChannel
  let token: String
  @Binding var home: KeeperHome?
  let refresh: () async -> Void
  @State private var selected: String?
  @State private var adding = false
  @State private var shared: KeeperHome.Archive?
  @State private var sharedFailed = false

  static func summary(_ home: KeeperHome, _ channel: PetChannel, shared: KeeperHome.Archive? = nil) -> String {
    let archive = home.archive ?? shared
    let values = [archive?.species ?? channel.species, archive.map { $0.age ?? "年龄未登记" } ?? channel.age]
    return values.filter { !$0.isEmpty }.joined(separator: " · ")
  }

  var body: some View {
    List {
      if let home {
        Section {
          HStack(spacing: 12) {
            PetPortrait(card: channel, primary: nil).frame(width: 64, height: 64).clipShape(Circle())
            VStack(alignment: .leading, spacing: 5) {
              Text(home.name).font(.title2.bold())
              Text(Self.summary(home, channel, shared: shared)).font(.subheadline)
              if let since = home.since ?? shared?.since {
                Text("建档于 " + KeeperClock.date(since)).font(.caption).foregroundStyle(PetPalette.secondary)
              }
            }
          }.padding(.vertical, 5)
        }.listRowBackground(LinearGradient(colors: [PetPalette.surface, PetPalette.parchment],
                                          startPoint: .leading, endPoint: .bottomTrailing))

        if let archive = home.owner ? home.archive : shared {
          Section {
            NavigationLink {
              KeeperGrowthView(pet: channel.petIdentity, token: token, people: archive.people)
            } label: {
              HStack(spacing: 12) {
                PetSymbol(name: "chart.xyaxis.line")
                VStack(alignment: .leading, spacing: 4) {
                  Text("成长轨迹").font(.headline)
                  Text("体重与体长趋势 · 进食与环境 · 影像")
                    .font(.footnote).foregroundStyle(PetPalette.secondary)
                }
              }
            }.accessibilityIdentifier("archive.growth")
            NavigationLink {
              KeeperPlanView(channel: channel, token: token, focusHealth: true)
            } label: {
              HStack(spacing: 12) {
                PetSymbol(name: "heart.text.square")
                VStack(alignment: .leading, spacing: 4) {
                  Text("健康与心情").font(.headline)
                  Text("查看小比兜的观察和关爱计划").font(.footnote).foregroundStyle(PetPalette.secondary)
                }
              }
            }.accessibilityIdentifier("archive.health")
            if !home.owner {
              Text("认养人可查看共享成长记录。录入、更正和私人问答需另行授权。")
                .font(.footnote).foregroundStyle(PetPalette.secondary)
            }
          }.listRowBackground(PetPalette.surface)
          if let person = archive.people.first(where: { $0.id == selected }) ?? archive.people.first {
            Section("个体档案") {
              if archive.people.count > 1 {
                ScrollView(.horizontal) {
                  HStack {
                    ForEach(archive.people) { item in
                      let active = item.id == person.id
                      Button(item.name) { selected = item.id }
                        .font(.subheadline.bold()).padding(.horizontal, 14).frame(minHeight: 44)
                        .foregroundStyle(active ? PetPalette.surface : PetPalette.leafInk)
                        .background(active ? PetPalette.leafInk : PetPalette.leafWash, in: Capsule())
                        .buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
                    }
                  }
                }.scrollIndicators(.hidden)
              }
              if home.owner {
                VStack(alignment: .leading, spacing: 8) {
                  Label(person.name + "的生物特征", systemImage: "pawprint.fill").font(.headline)
                  Text(person.trait ?? "还没有记录体色、纹路等识别特征。")
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
                  if let at = person.traitAt { timestamp(at) }
                }
                Button {
                  selected = person.id
                  adding = true
                } label: {
                  Label("给" + person.name + "记一次观察", systemImage: "plus.circle.fill")
                    .font(.subheadline.bold()).foregroundStyle(PetPalette.accent)
                }.accessibilityIdentifier("archive.observe")
              } else if archive.people.count == 1 { Text(person.name).font(.headline) }
            }.listRowBackground(PetPalette.surface)
            Section("成长记录 · " + person.name) {
              measurement("体重", person.grams, first: person.firstGrams, unit: "克", count: person.masses, at: person.massAt)
              measurement("体长", person.cm, first: person.firstCm, unit: "厘米", count: person.lengths, at: person.lengthAt)
            }.listRowBackground(PetPalette.surface)
            Section("喂养观察 · " + person.name) {
              VStack(alignment: .leading, spacing: 8) {
                Text(person.meal ?? "还没有进食观察").font(.headline)
                if let at = person.mealAt { timestamp(at) }
                Text("共观察 \(person.meals) 次，进食 \(person.eaten) 次，拒食 \(person.refused) 次，未看清 \(max(0, person.meals - person.eaten - person.refused)) 次。")
                  .font(.subheadline)
              }
            }.listRowBackground(PetPalette.surface)
          }
          Section("同缸照护") {
            if let water = archive.waterC, let at = archive.waterAt {
              VStack(alignment: .leading, spacing: 4) {
                Label("最近水温 " + water.formatted() + " °C", systemImage: "thermometer.medium")
                timestamp(at)
              }
            }
            Text("已保存 \(archive.count) 条记录，含 \(archive.telemetry) 次环境实测。")
            if home.owner { Text("人工复核 \(archive.reviews) 次 · 关爱计划 \(archive.plans) 条 · 执行记录 \(archive.executions) 条") }
            if home.owner { Text("视频作品 \(archive.videos) 条 · 历史影像 \(archive.reels) 段") }
            Text("以下展示当前可播放的同缸影像，时间均为北京时间。")
              .font(.caption).foregroundStyle(PetPalette.secondary)
          }.font(.subheadline).listRowBackground(PetPalette.surface)
        } else {
          Section {
            if let members = home.members, !members.isEmpty { Text("同缸成员  " + members.joined(separator: "、")) }
            Text(home.owner ? "详细档案暂未同步，可在小比兜首页记录观察。" : sharedFailed ? "暂时无法读取共享成长记录，请下拉刷新。" : "认养后可查看共享成长轨迹。录入和更正观察需要照护权限。")
              .font(.subheadline).foregroundStyle(PetPalette.secondary)
          }.listRowBackground(PetPalette.surface)
        }
        KeeperFilms(reels: home.reels)
      }
    }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
      .foregroundStyle(PetPalette.text).navigationTitle("爱宠档案").navigationBarTitleDisplayMode(.inline)
      .task { await loadShared() }
      .refreshable { await refresh(); await loadShared() }
      .sheet(isPresented: $adding) {
        if let home, home.owner, let person = home.archive?.people.first(where: { $0.id == selected }) {
          KeeperEntrySheet(pet: channel.petIdentity, token: token, members: home.members ?? [],
                           selected: person.member, refresh: refresh)
        }
      }
  }

  private func loadShared() async {
    guard home?.owner == false else { shared = nil; return }
    do {
      let page = try await PetService.shared.keeperGrowth(pet: channel.petIdentity, token: token)
      try Task.checkCancellation()
      shared = page.archive
      sharedFailed = false
    } catch {
      if !Task.isCancelled { shared = nil; sharedFailed = true }
    }
  }

  private func timestamp(_ at: Double) -> some View {
    Text(KeeperClock.date(at)).font(.caption).foregroundStyle(PetPalette.secondary)
  }
  private func measurement(_ title: String, _ value: Double?, first: Double?, unit: String,
                           count: Int, at: Double?) -> some View {
    VStack(alignment: .leading, spacing: 5) {
      LabeledContent(title, value: value.map { $0.formatted() + " " + unit } ?? "暂无数据")
        .font(.headline).monospacedDigit()
      if count > 1, let first, let value {
        let difference = (value - first).formatted(.number.sign(strategy: .always()))
        Text("实测 \(count) 次 · 较首次 " + difference + " " + unit).font(.footnote).foregroundStyle(PetPalette.positive)
      }
      if let at { timestamp(at) }
    }.padding(.vertical, 3)
  }
}

struct KeeperEntrySheet: View {
  let pet, token: String
  let members: [String]
  var selected: String?
  var correction: KeeperHome.Entry?
  let refresh: () async -> Void
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    NavigationStack {
      Form {
        KeeperObservation(pet: pet, token: token, members: members, selected: selected, correction: correction) {
          dismiss()
          await refresh()
        }
      }.scrollContentBackground(.hidden).background(PetPalette.canvas)
        .navigationTitle(correction == nil ? "记一次观察" : "更正观察").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
    }.tint(PetPalette.accent)
  }
}

struct KeeperObservation: View {
  let pet, token: String
  let members: [String]
  let correction: KeeperHome.Entry?
  let saved: () async -> Void
  @State private var member: String
  @State private var kind: String
  @State private var value: String
  @State private var meal: String
  @State private var request = UUID()
  @State private var busy = false
  @State private var problem: String?

  private static let labels = ["mass":"体重", "length":"体长", "trait":"生物特征", "meal":"进食"]
  private static let keys = ["mass":"grams", "length":"cm", "trait":"trait", "meal":"meal"]
  static func kind(for entry: KeeperHome.Entry) -> String? {
    keys.first(where: { entry.detail[$0.value] != nil })?.key
  }

  init(pet: String, token: String, members: [String], selected: String? = nil,
       correction: KeeperHome.Entry? = nil, saved: @escaping () async -> Void) {
    self.pet = pet; self.token = token; self.members = members; self.correction = correction; self.saved = saved
    let kind = correction.flatMap(Self.kind) ?? "meal"
    _member = State(initialValue: correction?.detail["member"]?.display ?? selected ?? "")
    _kind = State(initialValue: kind)
    _meal = State(initialValue: correction?.detail["meal"]?.display ?? "观察到进食")
    let original = correction?.detail[Self.keys[kind] ?? ""]
    if case .number(let number) = original {
      _value = State(initialValue: String(number))
    } else { _value = State(initialValue: original?.display ?? "") }
  }
  private var cleaned: String {
    if kind == "meal" { return meal }
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if kind == "trait" { return text.components(separatedBy: .controlCharacters).joined(separator: " ") }
    return text.replacingOccurrences(of: ",", with: ".")
  }
  private var valid: Bool {
    guard !busy, members.isEmpty || members.contains(member) else { return false }
    if kind == "meal" { return true }
    if kind == "trait" { return (1...160).contains(cleaned.utf16.count) }
    guard cleaned.count <= 20, cleaned.wholeMatch(of: #/[0-9]+(?:\.[0-9]+)?/#) != nil,
          let number = Double(cleaned) else { return false }
    return number > 0 && number <= (kind == "length" ? 10_000 : 1_000_000)
  }
  var body: some View {
    Group {
      if let correction {
        let prefix = member.isEmpty ? "" : member + " · "
        Text(prefix + (Self.labels[kind] ?? "观察")).font(.headline)
        Text("更正 " + KeeperClock.date(correction.at) + " 的记录。原记录会保留并标为已更正。")
          .font(.footnote).foregroundStyle(PetPalette.secondary)
      } else {
        if !members.isEmpty {
          Picker("观察对象", selection: $member) {
            Text("请选择").tag("")
            ForEach(members, id: \.self) { Text($0).tag($0) }
          }.accessibilityIdentifier("keeper.observation.member")
        }
        Picker("记录项目", selection: $kind) {
          ForEach(["meal", "mass", "length", "trait"], id: \.self) { Text(Self.labels[$0] ?? "").tag($0) }
        }.onChange(of: kind) { value = "" }.accessibilityIdentifier("keeper.observation.kind")
      }
      switch kind {
      case "meal":
        Picker("实际看到的情况", selection: $meal) {
          ForEach(["观察到进食", "观察到拒食", "未看清是否进食"], id: \.self) { Text($0).tag($0) }
        }
      case "trait":
        TextField("例如，背甲花纹、体色或独特标记", text: $value, axis: .vertical)
          .lineLimit(2...6).accessibilityIdentifier("keeper.observation.trait")
        Text("\(cleaned.utf16.count) / 160").font(.caption)
          .foregroundStyle(cleaned.utf16.count > 160 ? PetPalette.danger : PetPalette.secondary)
      default:
        TextField(kind == "length" ? "体长（厘米）" : "体重（克）", text: $value).keyboardType(.decimalPad)
          .accessibilityIdentifier("keeper.observation.value")
      }
      if let problem { Text(problem).font(.footnote).foregroundStyle(PetPalette.danger) }
      Button(busy ? "正在保存…" : correction == nil ? "保存观察" : "保存更正") {
        Task { await submit() }
      }.disabled(!valid)
    }.disabled(busy)
      .onChange(of: [member, kind, cleaned]) { request = UUID(); problem = nil }
  }
  private func submit() async {
    guard valid else { return }
    busy = true
    defer { busy = false }
    do {
      try await PetService.shared.recordKeeper(pet: pet, member: members.isEmpty ? nil : member, kind: kind,
                                              value: cleaned, request: request, token: token, corrects: correction?.id)
      value = ""; member = ""; request = UUID()
      await saved()
    } catch PetService.Issue.api(let code) {
      switch code {
      case "MEMBER_REQUIRED": problem = "成员有变化，请刷新后重新选择。"
      case "OBSERVATION_STALE": problem = "这条观察已变化，请刷新后更正最新记录。"
      case "OWNER_REQUIRED", "FORBIDDEN": problem = "照护权限已变化，请返回刷新。"
      case "INPUT": problem = "请核对记录内容和数值范围。"
      case "SIGN_IN": problem = "登录已过期，请重新登录。"
      default: problem = "未能确认保存，请刷新后核对这条观察。"
      }
    } catch { problem = "未能确认保存，请刷新后核对这条观察。" }
  }
}
