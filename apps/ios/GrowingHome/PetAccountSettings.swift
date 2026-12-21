import SwiftUI

private enum AccountField: String {
  case nickname = "修改昵称"
  case password = "修改密码"

  var symbol: String { self == .nickname ? "person.crop.circle" : "lock" }
  var success: String { self == .nickname ? "昵称已更新" : "密码已更新，其他设备已退出登录" }
}

enum PetPreference {
  static let rank = "pet.live.rank"
  static let activity = "pet.live.activity"
  static let giftBanners = "pet.live.giftBanners"
  static let hearts = "pet.live.hearts"
  static let history = "pet.live.rememberHistory"
  static let preload = "pet.video.preload"
  static let dmBadge = "pet.inbox.dmBadge"
  static let noticeBadge = "pet.inbox.noticeBadge"
  static let messagePreview = "pet.inbox.preview"
  static let showID = "pet.profile.showID"
}

struct PetAccountSettings: View {
  let username: String
  let person: TrialPerson?
  let update: (PetAccountChange) async throws -> Void
  @Binding var recentUnits: [String]
  let clearMedia: () -> Void
  let logout: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scene
  @State private var saved: AccountField?
  @State private var reveal = false
  private var nickname: String { person?.nickname ?? "" }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text("账号与安全").font(.headline)
              Spacer()
              Button { reveal.toggle() } label: {
                HStack(spacing: 6) {
                  Text(reveal ? username : String(username.prefix(2)) + "••••")
                    .lineLimit(1).truncationMode(.middle).privacySensitive()
                  Image(systemName: reveal ? "eye.slash" : "eye")
                }.font(.subheadline).foregroundStyle(PetPalette.secondary).frame(minHeight: 36)
              }.accessibilityLabel(reveal ? "隐藏登录账号" : "显示登录账号")
                .accessibilityValue(reveal ? username : "")
            }
            VStack(spacing: 0) {
              if let person {
                NavigationLink {
                  MemberAvatarEditor(person: person, update: update)
                } label: {
                  HStack(spacing: 12) {
                    MemberAvatar(avatar: person.avatar, size: 38)
                    Text("修改头像")
                    Spacer()
                    chevron
                  }.frame(minHeight: 54).contentShape(Rectangle())
                }.accessibilityLabel("修改头像").accessibilityIdentifier("settings.avatar")
                  .accessibilityValue(MemberAvatar.label(person.avatar))
                Divider()
              }
              edit(.nickname)
              Divider()
              edit(.password)
            }.settingsCard()
            if let saved {
              Label(saved.success, systemImage: "checkmark.circle.fill")
                .font(.subheadline).foregroundStyle(PetPalette.positive)
            }
          }
          VStack(alignment: .leading, spacing: 10) {
            Text("使用偏好").font(.headline)
            VStack(spacing: 0) {
              NavigationLink { LiveSettings() } label: { row("直播设置", "dot.radiowaves.left.and.right") }
                .accessibilityIdentifier("settings.live")
              Divider()
              NavigationLink { PlaybackSettings() } label: { row("播放设置", "play.square.stack") }
              Divider()
              NavigationLink { InboxSettings() } label: { row("消息通知", "bell") }
              Divider()
              NavigationLink { PrivacySettings(recentUnits: $recentUnits) } label: { row("隐私设置", "hand.raised") }
            }.settingsCard()
          }
          PetAppearanceOptions(compact: false)
          VStack(spacing: 0) {
            NavigationLink { CacheSettings(clearMedia: clearMedia) } label: { row("缓存管理", "externaldrive") }
            Divider()
            NavigationLink { AboutSettings() } label: { row("帮助与关于", "questionmark.circle") }
          }.settingsCard()
        }.padding(.horizontal).padding(.bottom, 16)
      }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        Button(role: .destructive, action: logout) {
          Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
            .frame(maxWidth: .infinity, minHeight: 46)
        }.foregroundStyle(PetPalette.danger).background(PetPalette.surface, in: .rect(cornerRadius: 14))
          .padding(.horizontal).padding(.vertical, 8).background(PetPalette.canvas)
      }
      .background(PetPalette.canvas).navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
      .toolbar { Button("完成") { dismiss() } }
      .onDisappear { reveal = false }
      .onChange(of: scene) { if scene != .active { reveal = false } }
    }.tint(PetPalette.accent).foregroundStyle(PetPalette.text).presentationDragIndicator(.visible)
  }

  private var chevron: some View {
    Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(PetPalette.secondary)
  }

  private func row(_ title: String, _ symbol: String, detail: String = "") -> some View {
    HStack(spacing: 12) {
      Image(systemName: symbol).font(.body.weight(.medium)).foregroundStyle(PetPalette.accent)
        .frame(width: 32, height: 32).background(PetPalette.bar, in: .rect(cornerRadius: 10))
        .padding(.horizontal, 3)
      Text(title).layoutPriority(1)
      Spacer(minLength: 0)
      if !detail.isEmpty { Text(detail).lineLimit(1).foregroundStyle(PetPalette.secondary) }
      chevron
    }.frame(minHeight: 50).contentShape(Rectangle())
  }

  private func edit(_ field: AccountField) -> some View {
    NavigationLink {
      AccountEditor(field: field, nickname: nickname, update: update) { saved = field }
        .onAppear { saved = nil }
    } label: {
      row(field.rawValue, field.symbol, detail: field == .nickname ? nickname : "")
    }.accessibilityLabel(field.rawValue).accessibilityValue(field == .nickname ? nickname : "")
  }
}

private extension View {
  func settingsCard() -> some View {
    buttonStyle(.plain).padding(.horizontal, 14).padding(.vertical, 4)
      .background(PetPalette.surface, in: .rect(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(PetPalette.line, lineWidth: 0.5)
        .allowsHitTesting(false) }
  }

  func settingsPage(_ title: String) -> some View {
    scrollContentBackground(.hidden).background(PetPalette.canvas)
      .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
  }
}

private struct LiveSettings: View {
  @AppStorage(PetPreference.activity) private var activity = true
  @AppStorage(PetPreference.giftBanners) private var gifts = true
  @AppStorage(PetPreference.rank) private var rank = true
  @AppStorage(PetPreference.hearts) private var hearts = true
  @AppStorage("live.quality") private var quality: LiveQuality = .auto
  @AppStorage("live.look") private var look: LiveLook = .clear
  @AppStorage(LiveLook.strengthKey) private var strength = LiveLook.defaultStrength

  var body: some View {
    Form {
      Section {
        Toggle("进场和关注提示", isOn: $activity).accessibilityIdentifier("settings.live.activity")
        Toggle("礼物横幅", isOn: $gifts)
        Toggle("飘心和点赞提示", isOn: $hearts)
        Toggle("人气榜入口", isOn: $rank)
      } header: { Text("直播间互动") } footer: { Text("关闭特效后，仍可在互动区查看聊天和礼物消息。") }
      Section {
        Picker("默认清晰度", selection: $quality) {
          ForEach(LiveQuality.allCases) { option in
            Text(option == .balanced ? "高清 · 720p" : option.title).tag(option)
          }
        }
        Picker("画面风格", selection: $look) {
          ForEach(LiveLook.allCases) { Text($0.rawValue).tag($0) }
        }
        if look != .original {
          LabeledContent("特效强度", value: strength, format: .percent.precision(.fractionLength(0)))
          Slider(value: $strength, in: 0...1, step: 0.01) { Text("特效强度") }
            .accessibilityIdentifier("settings.live.strength")
        }
      } header: { Text("直播画面") } footer: { Text("下次进入直播时生效。「自动」优先播放原画，持续卡顿时降低清晰度，播放稳定后逐级恢复。实际清晰度取决于直播源和网络。") }
    }.settingsPage("直播设置")
  }
}

private struct PlaybackSettings: View {
  @AppStorage(PetPreference.preload) private var preload = true
  @AppStorage("trial.video.quality") private var quality = "auto"
  @AppStorage(TrialMediaAudio.muteKey) private var muted = false

  var body: some View {
    Form {
      Section("短视频") {
        Picker("清晰度", selection: $quality) {
          Text("自动").tag("auto")
          Text("高清").tag("master")
          Text("省流").tag("compact")
        }
        Toggle("网络允许时预载下一条", isOn: $preload)
      }
      Section {
        Toggle("静音播放", isOn: $muted)
      } footer: { Text("短视频和直播共用此设置。也可在播放时点扬声器切换。") }
    }.settingsPage("播放设置")
  }
}

private struct InboxSettings: View {
  @AppStorage(PetPreference.dmBadge) private var dmBadge = true
  @AppStorage(PetPreference.noticeBadge) private var noticeBadge = true
  var body: some View {
    Form {
      Section {
        Toggle("私信未读提醒", isOn: $dmBadge)
        Toggle("通知未读提醒", isOn: $noticeBadge)
      } header: { Text("消息页签角标") } footer: { Text("只影响 App 内的未读数字。关闭后仍可在「消息」中查看。") }
    }.settingsPage("消息通知")
  }
}

private struct PrivacySettings: View {
  @Binding var recentUnits: [String]
  @AppStorage(PetPreference.messagePreview) private var preview = true
  @AppStorage(PetPreference.showID) private var showID = true
  @AppStorage(PetPreference.history) private var history = true
  @State private var confirm = false
  var body: some View {
    Form {
      Section {
        Toggle("在「我」显示个人编号", isOn: $showID)
        Toggle("在消息列表预览私信", isOn: $preview)
      } header: { Text("本机显示") } footer: { Text("隐藏预览后，搜索私信只匹配昵称。") }
      Section {
        Toggle("记录最近观看的直播", isOn: $history)
        Button("清空直播观看记录", role: .destructive) { confirm = true }
          .disabled(recentUnits.isEmpty)
          .confirmationDialog("清空本机的直播观看记录？", isPresented: $confirm, titleVisibility: .visible) {
            Button("清空记录", role: .destructive) { recentUnits.removeAll() }
          }
      } header: { Text("观看记录") } footer: {
        Text("关闭后会清空本机记录并隐藏观看记录入口，不影响已关注的饲养单元。")
      }
    }.settingsPage("隐私设置")
      .onChange(of: history) { if !history { recentUnits.removeAll() } }
  }
}

private struct CacheSettings: View {
  let clearMedia: () -> Void
  @State private var amount: Int64?
  @State private var busy = false
  @State private var message: String?
  var body: some View {
    Form {
      Section {
        LabeledContent("本地视频缓存", value: amount.map {
          ByteCountFormatter.string(fromByteCount: $0, countStyle: .file)
        } ?? "计算中…")
        Button("清理缓存") { Task { await refresh(clear: true) } }.disabled(busy)
        if let message { Text(message).font(.footnote).foregroundStyle(PetPalette.secondary) }
      } footer: {
        Text("同时释放封面和头像的内存缓存。账号、关注、收藏和私信都会保留。")
      }
    }.settingsPage("缓存管理").task { await refresh(clear: false) }
  }

  private func refresh(clear: Bool) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      if clear { clearMedia() }
      amount = try await OpeningClips.cachedBytes(removing: clear)
      message = clear ? "缓存已清理" : nil
    } catch { message = "缓存暂时无法访问，请稍后重试" }
  }
}

private struct AboutSettings: View {
  private func version(_ key: String) -> String {
    Bundle.main.object(forInfoDictionaryKey: key) as? String ?? "—"
  }
  var body: some View {
    Form {
      Section {
        LabeledContent("懒阳窝", value: "\(version("CFBundleShortVersionString")) (\(version("CFBundleVersion")))")
      }
      Section("常见问题") {
        DisclosureGroup("如何更换头像？") {
          Text("点「我」顶部的头像，选择预设或从相册选图，调整后保存。头像会同步到直播间、个人主页和私信。")
        }
        DisclosureGroup("直播卡顿怎么办？") {
          Text("在「直播设置」中选择自动或流畅。也可以在直播间直接切换清晰度。")
        }
        DisclosureGroup("在哪里查看已关注的直播？") {
          Text("在首页进入「直播」，点「关注」查看正在直播的饲养单元。再点一次就能浏览全部直播。")
        }
      }
    }.settingsPage("帮助与关于")
  }
}


private struct AccountEditor: View {
  let field: AccountField
  let nickname: String
  let update: (PetAccountChange) async throws -> Void
  let didSave: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scene
  @State private var draft = ""
  @State private var reveal = false
  @State private var current = ""
  @State private var password = ""
  @State private var confirmation = ""
  @State private var saving = false
  @State private var message: String?
  @FocusState private var focus: String?

  private var name: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var passwordHint: String? {
    guard (8...128).contains(password.utf16.count),
          password.range(of: "[a-zA-Z]", options: .regularExpression) != nil,
          password.range(of: "[0-9]", options: .regularExpression) != nil
    else { return "新密码需为 8–128 位，含英文字母和数字" }
    if current == password { return "新密码需要与当前密码不同" }
    if !confirmation.isEmpty && confirmation != password { return "两次输入的新密码不一致" }
    return nil
  }
  private var valid: Bool {
    if field == .nickname { return name != nickname && (1...24).contains(name.count) && name.utf16.count <= 256 }
    return (8...128).contains(current.utf16.count) && passwordHint == nil && confirmation == password
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        if field == .nickname {
          HStack {
            TextField("昵称", text: $draft).accessibilityIdentifier("settings.nickname")
              .focused($focus, equals: "nickname")
            if !draft.isEmpty {
              Button { draft = ""; focus = "nickname" } label: {
                Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
              }.accessibilityLabel("清空昵称")
            }
          }
          HStack(alignment: .top) {
            Text("昵称会显示在公开主页和私信中。")
            Spacer()
            Text("\(name.count)/24").monospacedDigit()
              .foregroundStyle(name.count > 24 ? PetPalette.danger : PetPalette.secondary)
          }.font(.footnote).foregroundStyle(PetPalette.secondary)
        } else {
          Button { reveal.toggle() } label: {
            Label(reveal ? "隐藏密码" : "显示密码", systemImage: reveal ? "eye.slash" : "eye")
          }
          credential("当前密码", $current, "current")
          credential("新密码", $password, "new")
          credential("确认新密码", $confirmation, "confirm")
          if let hint = passwordHint {
            Text(hint).font(.footnote).foregroundStyle(password.isEmpty ? PetPalette.secondary : PetPalette.warning)
          }
          Label("保存后本机保持登录，其他设备需要重新登录。", systemImage: "lock.shield")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        }
        if let message { Text(message).font(.footnote).foregroundStyle(PetPalette.danger) }
        Button {
          focus = nil
          saving = true
          message = nil
          Task { await submit() }
        } label: {
          Text(saving ? "正在保存…" : "保存").frame(maxWidth: .infinity)
        }.buttonStyle(PetActionStyle()).disabled(!valid).accessibilityIdentifier("settings.save")
      }.disabled(saving).textFieldStyle(.roundedBorder).textInputAutocapitalization(.never)
        .autocorrectionDisabled().petPanel().padding()
    }.scrollDismissesKeyboard(.interactively).background(PetPalette.canvas)
      .navigationTitle(field.rawValue).navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden(saving).interactiveDismissDisabled(saving)
      .onAppear { draft = nickname }
      .onChange(of: scene) { if scene != .active { reveal = false } }
      .toolbar {
        ToolbarItemGroup(placement: .keyboard) {
          Spacer()
          Button("完成") { focus = nil }
        }
      }
  }

  private func credential(_ title: String, _ value: Binding<String>, _ id: String) -> some View {
    Group {
      if reveal { TextField(title, text: value) }
      else { SecureField(title, text: value).textContentType(id == "current" ? .password : .newPassword) }
    }.privacySensitive().focused($focus, equals: id).accessibilityIdentifier("settings." + id)
  }

  private func submit() async {
    defer { saving = false }
    do {
      try await update(field == .nickname ? .nickname(name) : .password(current: current, new: password))
      current = ""; password = ""; confirmation = ""
      didSave()
      dismiss()
    } catch PetService.Issue.api(let code) {
      message = [
        "CURRENT_PASSWORD": "当前密码不正确", "SAME_PASSWORD": "新密码需要与当前密码不同",
        "WEAK_PASSWORD": "请换一个更安全的字母数字组合", "SIGN_IN": "请重新登录",
        "SLOW_DOWN": "尝试次数过多，请 10 分钟后再试", "BUSY": "正在同步，请稍后再试",
        "INPUT": field == .nickname ? "请输入 1–24 个可见字符" : "请检查密码格式",
      ][code] ?? "保存失败，请稍后重试"
    } catch {
      message = "未收到保存结果，请检查网络后核对账号信息"
    }
  }
}
