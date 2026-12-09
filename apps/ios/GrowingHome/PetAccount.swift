import SwiftUI

struct PetAccount: View {
  let busy: Bool
  let error: String?
  let login: (Bool, String, String, String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var register = false
  @State private var email = true
  @State private var name = ""
  @State private var password = ""
  @State private var confirm = ""
  @State private var revealPassword = false
  @State private var invite = ""
  @FocusState private var focus: String?
  private var input: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var validName: Bool {
    if !register && email
      && input.range(of: "^[A-Za-z0-9_]{4,24}$", options: .regularExpression) != nil
    {
      return true
    }
    if email {
      return input.count <= 254
        && input.wholeMatch(
          of: #/[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/#) != nil
    }
    return input.wholeMatch(of: #/(?:\+[1-9][0-9]{7,14}|1[3-9][0-9]{9})/#) != nil
  }
  private var validPass: Bool {
    (8...128).contains(password.count)
      && (!register
        || (password.range(of: "[a-zA-Z]", options: .regularExpression) != nil
          && password.range(of: "[0-9]", options: .regularExpression) != nil))
  }
  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          HStack {
            Image("WelcomeMark").resizable().frame(width: 48, height: 48).clipShape(
              .rect(cornerRadius: 12))
            Text("brand.welcome").font(.title2.bold())
          }
          Picker("账户", selection: $register) {
            Text("登录").tag(false)
            Text("注册").tag(true)
          }.pickerStyle(.segmented)
          Picker("账号类型", selection: $email) {
            Text(register ? "邮箱" : "邮箱 / 旧用户名").tag(true)
            Text("手机号").tag(false)
          }.pickerStyle(.segmented)
          TextField(email ? (register ? "邮箱地址" : "邮箱或旧用户名") : "手机号（国际号码含 + 区号）", text: $name)
            .textContentType(email ? .username : .telephoneNumber).keyboardType(
              email ? .emailAddress : .phonePad
            ).focused($focus, equals: "name")
            .accessibilityIdentifier("account.identifier")
          if !name.isEmpty { hint(validName, validName ? "账号格式正确" : "请检查账号格式") }
          if register {
            Button(revealPassword ? "隐藏密码" : "显示密码") {
              revealPassword.toggle()
            }.accessibilityIdentifier("account.togglePassword")
          }
          passwordField("密码", value: $password, focusKey: "pass", id: "account.password")
          if register {
            hint(validPass, validPass ? "密码格式正确" : "请输入 8–128 位密码，含英文字母和数字")
            passwordField("确认密码", value: $confirm, focusKey: "confirm", id: "account.confirm")
            if !confirm.isEmpty {
              hint(confirm == password, confirm == password ? "两次密码一致" : "两次密码不一致")
            }
            TextField("内测邀请码", text: $invite).keyboardType(.asciiCapable).focused(
              $focus, equals: "invite"
            ).accessibilityIdentifier("account.invite")
            Text("由管理员邀请加入。手机号或邮箱仅用作登录账号。").font(.footnote).foregroundStyle(.secondary)
          }
          if let error { Text(error).foregroundStyle(.red).font(.footnote) }
          Button {
            focus = nil
            login(register, input, password, invite)
          } label: {
            Text(register ? "注册并登录" : "登录").bold().frame(maxWidth: .infinity).padding(.vertical, 5)
          }.buttonStyle(.borderedProminent).accessibilityIdentifier("account.submit")
            .disabled(
              busy || !validName || !validPass
                || (register
                  && (password != confirm
                    || invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            )
        }.textFieldStyle(.roundedBorder).textInputAutocapitalization(.never)
          .autocorrectionDisabled().padding(22)
      }.scrollDismissesKeyboard(.interactively).background(Color(red: 1, green: 0.985, blue: 0.96))
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() }.disabled(busy) }
          ToolbarItemGroup(placement: .keyboard) {
            Spacer()
            Button("完成") { focus = nil }
          }
        }
    }.onChange(of: register) { revealPassword = false }.onChange(of: email) { name = "" }.tint(
      Color(red: 0.09, green: 0.42, blue: 0.36)
    )
    .preferredColorScheme(.light)
  }
  private func passwordField(_ title: String, value: Binding<String>, focusKey: String, id: String)
    -> some View
  {
    Group {
      if register && revealPassword {
        TextField(title, text: value)
      } else {
        SecureField(title, text: value).textContentType(register ? .newPassword : .password)
      }
    }.keyboardType(.asciiCapable).focused($focus, equals: focusKey).accessibilityIdentifier(id)
  }
  private func hint(_ ok: Bool, _ text: String) -> some View {
    Label(text, systemImage: ok ? "checkmark.circle" : "exclamationmark.circle").font(.caption)
      .foregroundStyle(ok ? Color.green : Color.orange)
  }
}
