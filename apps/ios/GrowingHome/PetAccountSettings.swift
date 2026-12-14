import SwiftUI

private enum AccountField: String {
  case nickname = "修改昵称"
  case password = "修改密码"

  var symbol: String { self == .nickname ? "person.crop.circle" : "lock" }
  var success: String { self == .nickname ? "昵称已更新" : "密码已更新，其他设备已退出登录" }
}

struct PetAccountSettings: View {
  let username, nickname: String
  let update: (PetAccountChange) async throws -> Void
  let logout: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var saved: AccountField?

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          VStack(alignment: .leading, spacing: 10) {
            Text("账号与安全").font(.headline)
            VStack(spacing: 4) {
              LabeledContent("登录账号") {
                Text(username).lineLimit(2).truncationMode(.middle).privacySensitive()
              }.font(.subheadline).foregroundStyle(PetPalette.secondary)
                .padding(.bottom, 8)
              Divider()
              edit(.nickname)
              Divider()
              edit(.password)
            }.petPanel()
            if let saved {
              Label(saved.success, systemImage: "checkmark.circle.fill")
                .font(.subheadline).foregroundStyle(PetPalette.positive)
            }
          }
          PetAppearanceOptions(compact: false)
          Button(role: .destructive, action: logout) {
            Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
              .frame(maxWidth: .infinity, minHeight: 48)
          }.foregroundStyle(PetPalette.danger).background(PetPalette.surface, in: .rect(cornerRadius: 14))
        }.padding()
      }.background(PetPalette.canvas).navigationTitle("设置")
        .toolbar { Button("完成") { dismiss() } }
    }.tint(PetPalette.accent).foregroundStyle(PetPalette.text).presentationDragIndicator(.visible)
  }

  private func edit(_ field: AccountField) -> some View {
    NavigationLink {
      AccountEditor(field: field, nickname: nickname, update: update) { saved = field }
        .onAppear { saved = nil }
    } label: {
      HStack(spacing: 10) {
        Label(field.rawValue, systemImage: field.symbol).layoutPriority(1)
        Spacer(minLength: 0)
        if field == .nickname {
          Text(nickname).lineLimit(1).foregroundStyle(PetPalette.secondary)
        }
        Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(PetPalette.secondary)
      }.frame(minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(field.rawValue)
      .accessibilityValue(field == .nickname ? nickname : "")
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
