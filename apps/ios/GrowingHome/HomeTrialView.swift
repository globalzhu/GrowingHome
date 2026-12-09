import SwiftUI
import ImageIO

struct HomeTrialView: View {
    @AppStorage("homeTrial.v1") private var stored = Data()
    @State private var pet = HomeTrialState.Resident.turtle
    @State private var draft = ""
    @State private var message = ""
    @State private var reset = false
    private let ink = Color(red: 0.12, green: 0.33, blue: 0.27)
    private let paper = Color(red: 1, green: 0.976, blue: 0.931)
    private var model: HomeTrialState {
        (try? JSONDecoder().decode(HomeTrialState.self, from: stored)) ?? HomeTrialState()
    }
    private func save(_ state: HomeTrialState, success: String) {
        do { stored = try JSONEncoder().encode(state); message = success }
        catch { message = "本机保存失败，请重试。" }
    }
    @ViewBuilder private var picture: some View {
        if let url = Bundle.main.url(forResource: pet == .turtle ? "moss" : "gold", withExtension: "webp"),
           let data = try? Data(contentsOf: url), let source = CGImageSourceCreateWithData(data as CFData, nil),
           let photo = CGImageSourceCreateImageAtIndex(source, 0, nil) {
            Image(decorative: photo, scale: 1).resizable().scaledToFill()
        } else { Image(systemName: pet == .turtle ? "tortoise.fill" : "fish.fill").font(.largeTitle) }
    }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Label("本机模拟体验 · 不连接真实设备", systemImage: "leaf.fill").font(.caption)
                    Picker("小伙伴", selection: $pet) {
                        ForEach(HomeTrialState.Resident.allCases) { item in Text(item.name).tag(item) }
                    }.pickerStyle(.segmented).onChange(of: pet) { _, _ in draft = ""; message = "" }
                    Color.clear.frame(height: 210).overlay { picture }
                        .clipShape(RoundedRectangle(cornerRadius: 25)).accessibilityLabel("水彩插画，" + pet.name)
                    Text("今天也来陪我啦").font(.system(.title, design: .serif).bold())
                    Text(pet == .turtle ? "苔苔把后脚伸得直直的，正趴在石头上晒太阳。" : "橘子绕过睡莲，小白摇着尾巴跟了上来。")
                    HStack {
                        reading("模拟水温", pet == .turtle ? "25.9 ℃" : "22.0 ℃", .green)
                        reading(pet == .turtle ? "晒背时间" : "鱼群数量", pet == .turtle ? "36 分钟" : "2 尾", .orange)
                    }
                    TimelineView(.periodic(from: .now, by: 30)) { tick in
                        let joined = model.hasMeal(pet, now: tick.date)
                        Button {
                            var next = model
                            if next.join(pet, now: Date()) { save(next, success: "已记在成长手记里，明天再来吧。") }
                        } label: {
                            Label(joined ? "今天已一起吃过饭" : "参与今天的模拟餐", systemImage: joined ? "checkmark.circle" : "fork.knife")
                                .frame(maxWidth: .infinity).padding(.vertical, 7)
                        }.buttonStyle(.borderedProminent).disabled(joined)
                    }
                    if !message.isEmpty { Text(message).font(.callout).accessibilityAddTraits(.isStaticText) }
                    journal
                }.padding(20)
            }.background(paper).navigationTitle("brand.name")
            .toolbar { Button("重置体验") { reset = true } }
            .confirmationDialog("清除两位住户在这台手机上的模拟餐和手记？", isPresented: $reset, titleVisibility: .visible) {
                Button("清除本机体验记录", role: .destructive) { stored = Data(); draft = ""; message = "" }
                Button("取消", role: .cancel) {}
            }
        }.tint(ink).foregroundStyle(ink).preferredColorScheme(.light)
    }
    private func reading(_ title: String, _ value: String, _ color: Color) -> some View {
        VStack(alignment: .leading) {
            Text(title).font(.caption)
            Text(value).font(.title2.bold())
        }.frame(maxWidth: .infinity, alignment: .leading).padding().background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 18))
    }
    private var journal: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("成长手记").font(.title2.bold())
            Text("只保存在这台手机上，每位住户每天可参加一次模拟餐。").font(.caption)
            TextField("记下今天的小发现", text: $draft, axis: .vertical).lineLimit(2...5).textFieldStyle(.roundedBorder)
            HStack {
                Text("\(draft.count) / 200").font(.caption)
                Spacer()
                Button("保存手记") {
                    var next = model
                    if next.note(draft, for: pet, now: Date()) {
                        save(next, success: "已保存到本机。"); draft = ""
                    }
                }.buttonStyle(.bordered).disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.count > 200)
            }
            ForEach(model.entries.filter { $0.resident == pet }) { entry in
                Divider()
                Label(entry.text, systemImage: entry.isMeal ? "fork.knife" : "pencil")
                Text(entry.at.formatted(date: .abbreviated, time: .shortened)).font(.caption)
            }
        }
    }
}
