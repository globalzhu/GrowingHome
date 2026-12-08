import SwiftUI

private let pond = Color(red: 0.05, green: 0.40, blue: 0.36)
private let ivory = Color(red: 0.98, green: 0.97, blue: 0.93)

struct CloudRoomView: View {
    @Environment(\.scenePhase) private var phase
    @State private var snapshot: RoomSnapshot?
    @State private var password = ""
    @State private var session: RoomAPI.Session?
    @State private var expiry: Date?
    @State private var busy = false
    @State private var checked = false
    @State private var errorText: String?
    @State private var confirm = false
    private let api = RoomAPI.shared

    var body: some View {
        NavigationStack {
            Group {
                if let snapshot {
                    dashboard(snapshot)
                } else if !checked {
                    ProgressView("正在连接爱宠家…")
                } else if session != nil {
                    ContentUnavailableView {
                        Label("暂时无法读取房间", systemImage: "wifi.exclamationmark")
                    } actions: { retry }
                } else { login }
            }
            .toolbar {
                if session != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("退出登录") { confirm = true }.disabled(busy)
                    }
                }
            }
            .confirmationDialog("从这台手机退出爱宠家？", isPresented: $confirm) {
                Button("退出登录", role: .destructive) { Task { await signOut() } }
            }
            .safeAreaInset(edge: .bottom) {
                if let errorText {
                    HStack { Text(errorText).font(.footnote); Spacer(); retry }
                        .padding().background(.regularMaterial)
                }
            }
        }
        .tint(pond)
        .preferredColorScheme(.light)
        .task(id: phase) {
            if phase == .active && (!checked || session != nil) { await refresh() }
        }
        .task(id: expiry) {
            guard let expiry else { return }
            do { try await Task.sleep(for: .seconds(max(0, expiry.timeIntervalSinceNow))) }
            catch { return }
            if self.expiry == expiry { clear(); errorText = "登录已过期，请重新登录。" }
        }
        .overlay { if phase != .active { ivory.ignoresSafeArea() } }
    }

    private var retry: some View {
        Button("重试") { Task { await refresh() } }.disabled(busy)
    }
    private var login: some View {
        ScrollView {
            VStack(spacing: 20) {
                Image(systemName: "pawprint.fill").font(.system(size: 48))
                    .foregroundStyle(.white).frame(width: 94, height: 94)
                    .background(pond.gradient, in: RoundedRectangle(cornerRadius: 28))
                Text("爱宠家").font(.largeTitle.bold())
                Text("登录后查看饲养单元和设备台账").foregroundStyle(.secondary)
                SecureField("后台管理员密码", text: $password)
                    .textContentType(.password).submitLabel(.go)
                    .padding().background(.white, in: RoundedRectangle(cornerRadius: 16))
                    .onSubmit(signIn)
                Button(action: signIn) {
                    Text(busy ? "正在连接…" : "进入我的房间")
                        .frame(maxWidth: .infinity).padding(.vertical, 8)
                }
                .buttonStyle(.borderedProminent).disabled(password.isEmpty || busy)
                Label("petgrowing.com · 登录有效期 7 天", systemImage: "lock.fill")
                    .font(.footnote).foregroundStyle(.secondary)
            }.padding(.horizontal, 26).padding(.top, 76)
        }.background(ivory.ignoresSafeArea())
    }
    private func signIn() {
        guard !busy, !password.isEmpty else { return }
        let value = password
        password = ""
        Task { await refresh(password: value) }
    }
    private func clear() {
        session = nil
        expiry = nil
        snapshot = nil
        password = ""
    }
    private func refresh(password: String? = nil) async {
        guard !busy else { return }
        busy = true
        errorText = nil
        defer { busy = false; checked = true }
        do {
            let auth = try await api.session(password: password)
            session = auth
            expiry = Date().addingTimeInterval(Double(auth.remaining_ms) / 1000)
            let room = try await api.snapshot()
            if session?.csrf == auth.csrf { snapshot = room }
        } catch RoomAPI.Failure.signedOut {
            let hadSession = session != nil
            clear()
            if hadSession { errorText = "登录已过期，请重新登录。" }
        } catch RoomAPI.Failure.invalid {
            errorText = "密码不正确，请使用网页后台的管理员密码。"
        } catch RoomAPI.Failure.limited {
            errorText = "请求较多，请稍后再试。"
        } catch {
            errorText = snapshot == nil ? "连接失败，请检查网络后重试。" : "更新失败，显示上次同步的数据。"
        }
    }
    private func signOut() async {
        guard let session, !busy else { return }
        busy = true
        clear()
        errorText = nil
        do { try await api.logout(session.csrf) }
        catch RoomAPI.Failure.signedOut {}
        catch { errorText = "本机已退出，云端会话未确认注销。" }
        busy = false
    }

    private func dashboard(_ data: RoomSnapshot) -> some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 18) {
                    Label("养殖房", systemImage: "house.fill").font(.title2.bold())
                    HStack {
                        metric(data.kits.items.count, "饲养单元")
                        metric(data.kits.count, "在养个体")
                        metric(data.stock.stored.count, "在库实物")
                        metric(data.stock.summary.in_transit, "待入库")
                    }
                    HStack {
                        Image(systemName: "icloud")
                        Text("同步于") + Text(data.fetched, style: .time)
                        Spacer()
                        if busy { ProgressView().tint(.white) }
                    }.font(.caption)
                }.foregroundStyle(.white).padding(.vertical, 10)
            }.listRowBackground(pond)
            Section("饲养单元") {
                if data.kits.items.isEmpty { Text("尚未登记饲养单元") }
                ForEach(data.kits.items) { kit in
                    NavigationLink {
                        KitDetail(kit: kit, stock: data.stock)
                    } label: {
                        VStack(alignment: .leading, spacing: 7) {
                            Text(kit.unit.name).font(.headline)
                            Text("\(kit.unit.species) · \(kit.unit.age) · \(kit.unit.count) 只")
                            Text("硬件套装 · " + kit.phaseName).font(.subheadline).foregroundStyle(pond)
                        }.padding(.vertical, 6)
                    }
                }
            }
            Section("设备台账") {
                ForEach([false, true], id: \.self) { stored in
                    NavigationLink {
                        StockDetail(stock: data.stock, stored: stored)
                    } label: {
                        LabeledContent(stored ? "已入库" : "待入库",
                                       value: String(stored ? data.stock.stored.count : data.stock.summary.in_transit))
                    }
                }
            }
            Link("打开网页管理后台", destination: URL(string: RoomAPI.origin + "/staff/#overview")!)
        }
        .scrollContentBackground(.hidden).background(ivory)
        .navigationTitle("我的房间")
        .refreshable { await refresh() }
    }
    private func metric(_ value: Int, _ label: String) -> some View {
        VStack(spacing: 5) {
            Text(String(value)).font(.title.bold())
            Text(label).font(.caption).minimumScaleFactor(0.7).lineLimit(1)
        }.frame(maxWidth: .infinity)
    }
}

private struct KitDetail: View {
    let kit: RoomKits.Kit
    let stock: RoomStock
    var body: some View {
        List {
            Section("饲养单元") {
                Text("\(kit.unit.species) · \(kit.unit.age) · \(kit.unit.count) 只")
                Text(stock.assets.first { $0.id == kit.unit.container }?.model ?? kit.unit.container)
                Text([kit.unit.length, kit.unit.width, kit.unit.height].map { $0.formatted() }.joined(separator: " × ") + " cm")
                LabeledContent("硬件套装", value: kit.phaseName)
            }
            if !kit.blocks.isEmpty {
                Section("启用前需处理") {
                    ForEach(kit.blocks.indices, id: \.self) { Text(kit.blocks[$0]).foregroundStyle(.orange) }
                }
            }
            Section("已关联硬件") {
                ForEach(stock.current.filter { a in kit.parts.contains { $0.asset == a.id } }) { asset in
                    AssetRow(asset: asset)
                }
                ForEach(stock.incoming.filter { kit.pending.contains($0.id) || kit.issued.contains($0.id) }) { order in
                    LabeledContent(stock.name(order.plan_id), value: "待入库 × \(order.in_transit)")
                }
            }
            if !kit.needs.isEmpty {
                Section("套装需求") {
                    ForEach(kit.needs.indices, id: \.self) { i in
                        LabeledContent(stock.name(kit.needs[i].plan), value: "× \(kit.needs[i].qty)")
                    }
                }
            }
            Section("饲养建议") {
                ForEach(kit.advice.indices, id: \.self) { Text(kit.advice[$0]) }
            }
        }.navigationTitle(kit.unit.name).navigationBarTitleDisplayMode(.inline)
    }
}

private struct StockDetail: View {
    let stock: RoomStock
    let stored: Bool
    var body: some View {
        List {
            ForEach(stock.current.filter { $0.inStock == stored }) { asset in AssetRow(asset: asset) }
            if !stored {
                ForEach(stock.incoming) { order in
                    LabeledContent(stock.name(order.plan_id), value: "待入库 × \(order.in_transit)")
                }
            }
        }.navigationTitle(stored ? "已入库" : "待入库")
    }
}

private struct AssetRow: View {
    let asset: RoomStock.Asset
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(asset.model).font(.headline)
            Text((asset.inStock ? "已入库" : "待入库") + " · " + asset.condition)
                .font(.subheadline).foregroundStyle(pond)
            if let policy = asset.inventory {
                Text((policy.treatment == "consume" ? "领用时计入" : "36 个月直线折旧") +
                     " · " + (policy.start_day ?? "尚未启用")).font(.caption).foregroundStyle(.secondary)
            }
        }.padding(.vertical, 4)
    }
}
