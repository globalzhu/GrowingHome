import SwiftUI

struct PetAdoption: View {
  let pet: PetChannel
  let timeline: PetTimeline
  let token: String
  let busy: Bool
  let change: (Bool) async throws -> PetChannel
  @State private var confirmed: PetChannel?
  @State private var submitting = false
  @State private var confirmRelease = false
  @State private var issue: String?
  @Environment(\.dismiss) private var dismiss
  private var current: PetChannel { confirmed ?? pet }

  var body: some View {
    NavigationStack {
      List {
        Section {
          HStack(spacing: 14) {
            PetPortrait(card: current, primary: current.petId == nil ? current : nil)
              .frame(width: 64, height: 64).clipShape(Circle())
            VStack(alignment: .leading, spacing: 4) {
              Text(current.displayName).font(.title2.bold())
              Text(current.speciesSummary).foregroundStyle(PetPalette.secondary)
              if let names = current.memberNames {
                Text(names).font(.subheadline.weight(.medium)).accessibilityIdentifier("adoption.members")
              }
            }
          }
          if let date = current.adoptedAt {
            Label(confirmed == nil ? "已认养" : "认养成功", systemImage: "heart.fill")
              .font(.headline).foregroundStyle(PetPalette.accent)
            Text("从" + Date(timeIntervalSince1970: date / 1000).formatted(date: .long, time: .omitted)
                 + "开始陪伴。打开「我的爱宠」就能看作品和直播。")
            Button("取消认养", role: .destructive) { confirmRelease = true }
              .disabled(submitting || busy).accessibilityIdentifier("adoption.release")
              .confirmationDialog("确认取消对" + current.displayName + "的认养？",
                                  isPresented: $confirmRelease, titleVisibility: .visible) {
                Button("确认取消认养", role: .destructive) { submit(false) }
                Button("继续陪伴", role: .cancel) {}
              } message: { Text("取消后会清除本次认养时间，关注和收藏会保留。") }
          } else {
            if confirmed != nil { Label("已取消认养", systemImage: "checkmark.circle") }
            if current.owner?.id == timeline.me?.id && current.owner != nil {
              Label("你是公开认养人", systemImage: "heart.fill")
            } else if current.adoptable == true {
              if current.memberNames != nil {
                Text("一次认养同缸的全部成员。在「我的爱宠」看大家的日常和直播，可与其他人一起陪伴，随时取消。")
              } else {
                Text("认养后，在「我的爱宠」看它的日常和直播。可以和其他人一起陪伴，随时取消。")
              }
              Text("线上认养免费，只有你能看到这条认养记录。实物归属不变，照护记录和设备操作需另行授权。")
                .font(.footnote).foregroundStyle(PetPalette.secondary)
              Button { submit(true) } label: {
                Label("免费认养", systemImage: "heart").frame(maxWidth: .infinity)
              }.buttonStyle(PetActionStyle()).disabled(submitting || busy).accessibilityIdentifier("adoption.confirm")
            } else {
              Text("暂未开放新的认养。")
            }
          }
          if submitting { ProgressView("正在同步认养状态") }
          if let issue { Text(issue).foregroundStyle(PetPalette.danger).font(.footnote) }
        }
        if let owner = current.owner {
          Section("公开认养人") {
            NavigationLink {
              PublicCompanion(person: owner, timeline: timeline, token: token)
            } label: {
              HStack {
                MemberAvatar(avatar: owner.avatar, size: 36)
                Text(owner.nickname)
              }
            }
            .disabled(submitting).accessibilityIdentifier("adoption.owner")
          }
        }
      }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas)
        .navigationTitle("认养信息").navigationBarTitleDisplayMode(.inline).toolbar {
        ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() }.disabled(submitting) }
      }
    }.interactiveDismissDisabled(submitting)
  }

  private func submit(_ adopt: Bool) {
    guard !submitting else { return }
    submitting = true
    issue = nil
    Task {
      defer { submitting = false }
      do { confirmed = try await change(adopt) }
      catch PetService.Issue.api("ADOPTION_CLOSED") { issue = "已暂停新认养，请稍后再来。" }
      catch PetService.Issue.api("GROUP_CLOSED") { issue = "爱宠主页已下架，请关闭后刷新。" }
      catch PetService.Issue.api("SIGN_IN") { issue = "登录已过期，请关闭后重新登录。" }
      catch PetService.Issue.api("BUSY") { issue = "正在同步，请稍后重试。" }
      catch { issue = "暂时无法确认结果，请检查网络后重试。" }
    }
  }
}
struct PublicCompanion: View {
  let person: TrialPerson
  let timeline: PetTimeline
  let token: String
  var body: some View {
    List {
      Section {
        HStack(spacing: 12) {
          MemberAvatar(avatar: person.avatar, size: 60)
          Text(person.nickname).font(.title2.bold())
        }
        Text("公开 ID " + person.id).font(.footnote).foregroundStyle(PetPalette.secondary).textSelection(.enabled)
      }
      Section("认养的爱宠") {
        if timeline.nextCursor != nil { ProgressView("正在加载完整目录") }
        ForEach(timeline.groups.filter { $0.petId == nil && $0.owner?.id == person.id }) {
          Text($0.displayName + " · " + $0.directorySummary)
        }
      }
      if timeline.me?.id != person.id {
        NavigationLink("发私信") { PetConversation(person: person, token: token) }
          .accessibilityIdentifier("profile.message")
      }
    }.listStyle(.insetGrouped).scrollContentBackground(.hidden).background(PetPalette.canvas).navigationTitle("公开主页")
  }
}
struct PetConversation: View {
  let person: TrialPerson
  let token: String
  @Environment(\.currentMemberAvatar) private var myAvatar
  @State private var latestPeer: TrialPerson?
  private var peer: TrialPerson { latestPeer?.id == person.id ? latestPeer ?? person : person }
  @State private var lines: [TrialLine] = []
  @State private var draft = ""
  @State private var lastRequest: (String, String)?
  @State private var error: String?
  @State private var sending = false
  @State private var generation = 0
  @FocusState private var composing: Bool
  @Environment(\.scenePhase) private var phase
  var body: some View {
    VStack {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 10) {
            if lines.isEmpty { Text("暂无私信").foregroundStyle(PetPalette.secondary) }
            ForEach(lines) { line in
              HStack(alignment: .top, spacing: 9) {
                if line.mine { Spacer(minLength: 36) }
                else { MemberAvatar(avatar: peer.avatar, size: 36) }
                Text(line.body).foregroundStyle(PetPalette.text).padding(12).background(
                  line.mine ? PetPalette.bar : PetPalette.surface,
                  in: .rect(cornerRadius: 14))
                if line.mine { MemberAvatar(avatar: myAvatar, size: 36) }
                else { Spacer(minLength: 36) }
              }.id(line.id)
            }
          }.padding()
        }.onChange(of: lines.last?.id) {
          if let id = lines.last?.id { proxy.scrollTo(id, anchor: .bottom) }
        }
      }
      if let error { Text(error).font(.footnote).foregroundStyle(PetPalette.danger) }
      HStack {
        TextField("写私信", text: $draft, prompt: Text("写私信").foregroundColor(PetPalette.secondary), axis: .vertical).textFieldStyle(.roundedBorder).focused(
          $composing
        ).accessibilityIdentifier("dm.text")
        Button {
          Task { await request(send: true) }
        } label: {
          Text("发送").frame(minWidth: 44, minHeight: 44)
        }.buttonStyle(PetActionStyle()).disabled(
          sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || draft.count > 1000
        ).accessibilityIdentifier("dm.send")
      }.padding(.horizontal).padding(.vertical, 8).background(PetPalette.surface)
    }.background(PetPalette.canvas).navigationTitle(peer.nickname).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .principal) {
          HStack(spacing: 8) {
            MemberAvatar(avatar: peer.avatar, size: 30)
            Text(peer.nickname).font(.headline).lineLimit(1)
          }
        }
        ToolbarItemGroup(placement: .keyboard) {
          Spacer()
          Button("完成") { composing = false }
        }
      }
      .task(id: phase) {
        guard phase == .active else { return }
        while !Task.isCancelled {
          await request(send: false)
          do { try await Task.sleep(for: .seconds(5)) } catch { return }
        }
      }
  }
  private func request(send: Bool) async {
    guard !sending else { return }
    generation += 1
    let started = generation
    if send { sending = true }
    defer { if send { sending = false } }
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    if send && lastRequest?.0 != text { lastRequest = (text, UUID().uuidString) }
    do {
      let result = try await PetService.shared.chat(
        peer: person.id, token: token, text: send ? text : nil, request: send ? lastRequest?.1 : nil
      )
      if Task.isCancelled || started != generation { return }
      if result.peer.id == person.id { latestPeer = result.peer }
      lines = result.items
      error = nil
      if send {
        if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
        lastRequest = nil
        composing = false
      }
    } catch {
      if !Task.isCancelled && started == generation { self.error = "暂时无法同步私信，请重试。" }
    }
  }
}
