import SwiftUI

private let jade = Color(red: 0.09, green: 0.42, blue: 0.36)
private let cream = Color(red: 1, green: 0.985, blue: 0.95)

struct PetFeed: View {
    @Environment(\.scenePhase) private var scene
    @State private var timeline: PetTimeline?
    @State private var token: String?
    @State private var initialized = false
    @State private var mine = false
    @State private var selected: String?
    @State private var paused = false
    @State private var sheet = false
    @State private var busy = false
    @State private var errorText: String?
    @State private var pending: (String, String)?
    @State private var reaction: String?
    @State private var pulse = 0
    private let api = PetService.shared
    private var signedIn: Bool { timeline?.signedIn == true }
    private var channels: [PetChannel] {
        guard let timeline else { return [] }
        return mine ? timeline.favorites : timeline.groups
    }
    private var current: PetChannel? { channels.first { $0.id == selected } ?? channels.first }

    var body: some View {
        GeometryReader { geo in
            let top = geo.safeAreaInsets.top
            let bottom = max(geo.safeAreaInsets.bottom, 18)
            ZStack {
                Color(red: 0.25, green: 0.52, blue: 0.49)
                PetMovie(clip: current?.movie, playing: scene == .active && !paused && !sheet)
                    .id(current?.movie).ignoresSafeArea()
                pager(top: top, bottom: bottom).ignoresSafeArea()
                if paused {
                    Image(systemName: "play.fill").font(.largeTitle).padding(24)
                        .background(.black.opacity(0.25), in: Circle()).allowsHitTesting(false)
                }
                if let reaction {
                    Image(systemName: reaction).font(.system(size: 94))
                        .foregroundStyle(reaction == "heart.fill" ? Color.pink : .yellow)
                        .shadow(radius: 14).id(pulse).transition(.scale.combined(with: .opacity))
                        .allowsHitTesting(false)
                }
                VStack {
                    header
                    if let errorText, !sheet {
                        Button { Task { await load() } } label: {
                            Text(errorText + "  ·  重试").font(.footnote).padding(10)
                                .background(.black.opacity(0.45), in: Capsule())
                        }
                    }
                    Spacer()
                }.padding(.horizontal, 20).padding(.top, 10)
            }.frame(width: geo.size.width, height: geo.size.height).foregroundStyle(.white)
        }
        .background(Color.black.ignoresSafeArea())
        .task(id: scene) {
            guard scene == .active else { return }
            if !initialized {
                PetSession.removeOldCookie()
                token = PetSession.load()
                initialized = true
            }
            await load()
        }
        .onChange(of: selected) { paused = false }
        .task(id: pulse) {
            guard reaction != nil else { return }
            do { try await Task.sleep(for: .milliseconds(850)) } catch { return }
            withAnimation { reaction = nil }
        }
        .sheet(isPresented: $sheet, onDismiss: { pending = nil; errorText = nil }) {
            PetAccount(username: timeline?.username ?? "", busy: busy, error: errorText,
                       login: { register, name, pass in Task { await login(register,name,pass) } },
                       logout: { Task { await logout() } })
                .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
                .interactiveDismissDisabled(busy)
        }
    }

    private var header: some View {
        HStack(spacing: 18) {
            ForEach([false,true],id: \.self) { onlyMine in
                Button {
                    if onlyMine && !signedIn { account(); return }
                    mine = onlyMine
                    selected = channels.first?.id
                } label: {
                    VStack(spacing: 6) {
                        Text(onlyMine ? "我的爱宠" : "遇见").font(.headline)
                        Capsule().frame(width: 20,height: 3).opacity(mine == onlyMine ? 1 : 0)
                    }.opacity(mine == onlyMine ? 1 : 0.72)
                }
            }
            Spacer()
            Button { account() } label: {
                Label(signedIn ? "我的" : "登录 / 注册", systemImage: "person.crop.circle")
                    .font(.subheadline.weight(.medium)).padding(.horizontal, 12).padding(.vertical, 9)
                    .background(.black.opacity(0.21), in: Capsule())
            }.disabled(busy)
        }.shadow(color: .black.opacity(0.2), radius: 5)
    }

    private func pager(top: CGFloat, bottom: CGFloat) -> some View {
        ScrollView(.vertical) {
            LazyVStack(spacing: 0) {
                if channels.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        Spacer()
                        Text(mine ? "还没有关注的爱宠" : "爱宠家").font(.largeTitle.bold())
                        if mine {
                            Button("去遇见爱宠") { mine = false; selected = channels.first?.id }
                                .buttonStyle(.bordered)
                        } else {
                            Text(timeline == nil ? "陪伴，从这一刻开始" : "爱宠正在休息，稍后再来看看吧")
                        }
                    }.padding(.horizontal, 22).padding(.bottom, bottom + 18)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .containerRelativeFrame([.horizontal,.vertical])
                        .contentShape(Rectangle()).onTapGesture { paused.toggle() }
                }
                ForEach(channels) { channel in
                    ZStack(alignment: .bottom) {
                        Color.clear.contentShape(Rectangle())
                            .onTapGesture(count: 2) { act("heart",channel) }
                            .onTapGesture { paused.toggle() }
                        HStack(alignment: .bottom) {
                            VStack(alignment: .leading, spacing: 9) {
                                Text(channel.species).font(.largeTitle.bold())
                                Text("\(channel.age)  ·  \(channel.count) 只").font(.headline)
                                Text(channel.days > 0 ? "已陪伴 \(channel.days) 天" : "今天，来和我打个招呼吧")
                                    .font(.subheadline)
                                if channels.count > 1 {
                                    Label("上滑切换爱宠",systemImage: "chevron.up").font(.caption)
                                }
                            }.shadow(radius: 4)
                            Spacer()
                            VStack(spacing: 22) {
                                action(channel.following ? "checkmark" : "plus", channel.following ? "已关注" : "关注", false) {
                                    act(channel.following ? "unfollow" : "follow",channel)
                                }
                                action(channel.loved ? "heart.fill" : "heart", channel.hearts > 0 ? "\(channel.hearts) 颗心" : "送爱心", channel.loved) {
                                    act("heart",channel)
                                }
                                action("hand.wave.fill",channel.greeted ? "已问好" : "打招呼",channel.greeted) {
                                    act("hello",channel)
                                }
                            }.disabled(busy)
                        }.padding(.horizontal,22).padding(.bottom,bottom + 14)
                    }
                    .containerRelativeFrame([.horizontal,.vertical]).id(channel.id)
                }
            }.scrollTargetLayout()
        }
        .scrollPosition(id: $selected).scrollTargetBehavior(.paging)
        .scrollIndicators(.hidden)
        .refreshable { await load() }
    }

    private func action(_ icon: String,_ text: String,_ on: Bool,run: @escaping () -> Void) -> some View {
        Button(action: run) {
            VStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 25, weight: .medium))
                    .foregroundStyle(on ? Color(red: 1, green: 0.61, blue: 0.49) : .white)
                    .frame(width: 52,height: 52).background(.black.opacity(0.25), in: Circle())
                Text(text).font(.caption.bold()).shadow(radius: 4)
            }
        }.accessibilityLabel(text)
    }

    private func account() { errorText = nil; sheet = true }
    private func apply(_ data: PetTimeline, initial: Bool = false) {
        timeline = data
        if initial || !data.signedIn { mine = data.signedIn && !data.favorites.isEmpty }
        if !channels.contains(where: { $0.id == selected }) { selected = channels.first?.id }
    }
    private func load() async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do {
            let data = try await api.timeline(token: token)
            apply(data, initial: timeline == nil)
            errorText = nil
        } catch { await handle(error) }
    }
    private func handle(_ error: Error) async {
        if Task.isCancelled { return }
        if case PetService.Issue.api(let code) = error {
            if code == "SIGN_IN" {
                reset()
                if let data = try? await api.timeline(token: nil) { apply(data) }
                sheet = true
            }
            errorText = ["SIGN_IN":"登录已过期，请重新登录。","TAKEN":"这个用户名已被使用。",
                         "INVALID":"用户名或密码不正确。","WEAK_PASSWORD":"请换一个更安全的字母和数字组合。",
                         "INPUT":"请检查用户名和密码的格式。","SLOW_DOWN":"操作频繁，请稍后再试。",
                         "KEYCHAIN":"请解锁手机后重试。","GROUP_CLOSED":"暂时无法互动，请刷新。"][code] ?? "服务暂时不可用"
        } else { errorText = "暂时无法连接爱宠家" }
    }
    private func login(_ register: Bool,_ name: String,_ password: String) async {
        guard !busy else { return }
        busy = true; errorText = nil
        let intent = pending
        do {
            let (key,data) = try await api.signIn(register: register,username: name,password: password)
            try PetSession.save(key)
            token = key; apply(data,initial: true)
            if let intent, data.groups.contains(where: { $0.id == intent.1 }) {
                mine = false; selected = intent.1
            }
            sheet = false
        } catch { await handle(error); busy = false; return }
        busy = false
        if let intent, let group = channels.first(where: { $0.id == intent.1 }) {
            if intent.0 != "follow" || !group.following { act(intent.0,group) }
        }
    }
    private func reset() {
        try? PetSession.save(nil)
        token = nil; timeline = nil; mine = false; selected = nil
    }
    private func logout() async {
        guard let token, !busy else { return }
        busy = true
        reset()
        sheet = false
        try? await api.logout(token: token)
        busy = false
        await load()
    }
    private func act(_ kind: String,_ group: PetChannel) {
        guard !busy else { return }
        guard let token, signedIn else { pending = (kind,group.id); account(); return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let data = try await api.interact(kind, group: group.id, token: token)
                apply(data)
                errorText = nil
                if kind == "hello" || kind == "heart" {
                    withAnimation(.spring) { pulse += 1; reaction = kind == "hello" ? "hand.wave.fill" : "heart.fill" }
                }
            } catch { await handle(error) }
        }
    }
}

private struct PetAccount: View {
    let username: String
    let busy: Bool
    let error: String?
    let login: (Bool,String,String) -> Void
    let logout: () -> Void
    @State private var register = false
    @State private var name = ""
    @State private var password = ""
    @State private var confirm = ""
    private var valid: Bool {
        name.range(of:"^[A-Za-z0-9_]{4,24}$",options:.regularExpression) != nil &&
        (8...128).contains(password.count) && (!register || confirm == password)
    }
    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                Image("WelcomeMark").resizable().frame(width: 65,height: 65)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                Text(username.isEmpty ? "欢迎来到爱宠家" : username).font(.title2.bold())
                if !username.isEmpty {
                    Text("每天的陪伴，都记在这里。").foregroundStyle(.secondary)
                    Button("退出登录",role:.destructive,action: logout).buttonStyle(.bordered)
                } else {
                    Picker("账户", selection: $register) {
                        Text("登录").tag(false)
                        Text("注册").tag(true)
                    }.pickerStyle(.segmented)
                    TextField("用户名",text:$name).textContentType(.username)
                        .autocorrectionDisabled().textInputAutocapitalization(.never).keyboardType(.asciiCapable)
                        .padding().background(.white,in:RoundedRectangle(cornerRadius: 14))
                    SecureField("密码",text:$password).textContentType(register ? .newPassword : .password)
                        .padding().background(.white,in:RoundedRectangle(cornerRadius: 14))
                    if register {
                        SecureField("再次输入密码",text:$confirm).textContentType(.newPassword)
                            .padding().background(.white,in:RoundedRectangle(cornerRadius: 14))
                        Text("用户名用 4–24 位字母、数字或下划线。密码至少 8 位，包含英文字母和数字。")
                            .font(.footnote).foregroundStyle(.secondary)
                        if !confirm.isEmpty && confirm != password { Text("两次输入的密码不一致").font(.caption).foregroundStyle(.red) }
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                    Button {
                        login(register,name,password)
                    } label: {
                        Text(busy ? "请稍候…" : (register ? "注册并登录" : "登录"))
                            .frame(maxWidth:.infinity).padding(.vertical, 8)
                    }.buttonStyle(.borderedProminent).disabled(!valid || busy)
                }
            }.padding(24)
        }.background(cream).tint(jade).preferredColorScheme(.light)
    }
}
