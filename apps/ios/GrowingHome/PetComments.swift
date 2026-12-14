import SwiftUI

private struct CommentPage: Decodable {
  struct Item: Decodable, Identifiable {
    let id, nickname, body: String
    let time: Double
    let mine, pending: Bool
  }
  let items: [Item]
  let total: Int
  let nextCursor: String?
}

struct PetComments: View {
  let work: PetChannel
  let token: String
  let updateCount: (Int) -> Void
  let expired: () -> Void

  @Environment(\.dismiss) private var dismiss
  @FocusState private var focused: Bool
  @State private var draft = ""
  @State private var retry: (text: String, request: String)?
  @State private var items: [CommentPage.Item] = []
  @State private var cursor: String?
  @State private var total: Int?
  @State private var loading = false
  @State private var submitting = false
  @State private var closed = false
  @State private var problem: String?
  @State private var selected: CommentPage.Item?
  @State private var confirm = false
  @State private var top = 0

  private var message: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var busy: Bool { loading || submitting }
  private var canSend: Bool { !busy && !closed && !message.isEmpty && message.count <= 200 }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      ScrollViewReader { scroll in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            Color.clear.frame(height: 1).id("top")
            if items.isEmpty {
              if loading { ProgressView().frame(maxWidth: .infinity).padding(.top, 48) }
              else if !closed && total != nil {
                VStack(spacing: 10) {
                  Image(systemName: "bubble.left.and.bubble.right.fill").font(.largeTitle)
                    .foregroundStyle(PetPalette.accent).accessibilityHidden(true)
                  Text("还没有评论").font(.headline)
                  Text("和大家聊聊" + work.displayName + "吧").font(.subheadline).foregroundStyle(PetPalette.secondary)
                }.frame(maxWidth: .infinity).padding(.vertical, 36)
              }
            }
            ForEach(items) { item in row(item) }
            if let cursor {
              Button { Task { await fetch(before: cursor) } } label: {
                Text(loading ? "正在加载…" : "查看更多评论").font(.subheadline)
                  .foregroundStyle(PetPalette.accent).frame(maxWidth: .infinity, minHeight: 44)
              }.disabled(busy)
            }
          }.padding(.horizontal, 18)
        }
        .refreshable { await fetch() }
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: top) { scroll.scrollTo("top", anchor: .top) }
      }
      if let problem {
        HStack(spacing: 10) {
          Text(problem).font(.footnote).foregroundStyle(PetPalette.warning)
          Spacer()
          if !closed {
            Button("刷新") { Task { await fetch() } }.font(.footnote.bold()).disabled(busy)
          }
        }.padding(.horizontal, 18).padding(.vertical, 8)
      }
      if !closed { composer }
    }
    .foregroundStyle(PetPalette.text).tint(PetPalette.accent)
    .background(PetPalette.surface.ignoresSafeArea())
    .interactiveDismissDisabled(submitting)
    .confirmationDialog(selected?.mine == true ? "删除这条评论？" : "举报这条评论", isPresented: $confirm,
                        titleVisibility: .visible, presenting: selected) { item in
      if item.mine {
        Button("删除评论", role: .destructive) { act(item, reason: nil) }
      } else {
        ForEach(["广告或诈骗", "人身攻击", "泄露隐私", "其他不当内容"], id: \.self) { reason in
          Button(reason) { act(item, reason: reason) }
        }
      }
      Button("取消", role: .cancel) {}
    } message: { item in
      Text(item.mine ? "删除后无法恢复。" : "举报后会为你隐藏这条评论，并提交给工作人员审核。")
    }
    .task { await fetch() }
  }

  private var header: some View {
    VStack(spacing: 4) {
      Text("\(total ?? work.comments ?? 0) 条评论").font(.headline).monospacedDigit()
      Text(work.title ?? work.displayName).font(.caption).foregroundStyle(PetPalette.secondary).lineLimit(1)
    }
    .padding(.horizontal, 52).frame(maxWidth: .infinity)
    .overlay(alignment: .trailing) {
      Button { dismiss() } label: {
        Image(systemName: "xmark").font(.body.bold()).frame(width: 44, height: 44)
      }.accessibilityLabel("关闭评论").accessibilityIdentifier("work.comments.close")
        .padding(.trailing, 6).disabled(submitting)
    }
    .padding(.top, 22).padding(.bottom, 12)
  }

  private func row(_ item: CommentPage.Item) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Text(String(item.nickname.prefix(1))).font(.subheadline.bold())
        .foregroundStyle(item.mine ? PetPalette.accent : PetPalette.leafInk)
        .frame(width: 36, height: 36).background(item.mine ? PetPalette.bar : PetPalette.leafWash, in: Circle())
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 6) {
          Text(item.nickname).font(.subheadline.weight(.semibold)).lineLimit(1)
          if item.mine {
            Text("我").font(.caption2.bold()).foregroundStyle(PetPalette.accent)
              .padding(.horizontal, 5).padding(.vertical, 2).background(PetPalette.bar, in: Capsule())
          }
          if item.pending { Text("审核中").font(.caption).foregroundStyle(PetPalette.warning) }
        }
        Text(verbatim: item.body).font(.body).fixedSize(horizontal: false, vertical: true)
        Text(Date(timeIntervalSince1970: item.time / 1000), style: .relative)
          .font(.caption2).foregroundStyle(PetPalette.secondary)
      }
      Spacer(minLength: 0)
      Button {
        focused = false
        selected = item
        confirm = true
      } label: {
        Image(systemName: item.mine ? "trash" : "ellipsis").font(.subheadline)
          .frame(width: 40, height: 44).foregroundStyle(PetPalette.secondary)
      }.disabled(busy).accessibilityLabel(item.mine ? "删除评论" : "举报评论")
        .accessibilityIdentifier(item.mine ? "work.comment.delete" : "work.comment.report")
    }.padding(.vertical, 12)
  }

  private var composer: some View {
    HStack(spacing: 10) {
      HStack {
        TextField("说说你的想法…", text: $draft).focused($focused).submitLabel(.send)
          .onSubmit(send).disabled(submitting).accessibilityIdentifier("work.comment.input")
        if message.count >= 160 {
          Text("\(message.count)/200").font(.caption2).monospacedDigit()
            .foregroundStyle(message.count > 200 ? PetPalette.danger : PetPalette.secondary)
        }
      }.padding(.horizontal, 16).frame(minHeight: 46).background(PetPalette.inboxRail, in: Capsule())
      Button(action: send) {
        Group {
          if submitting { ProgressView().tint(PetPalette.surface) }
          else { Image(systemName: "arrow.up").font(.title3.bold()) }
        }.foregroundStyle(PetPalette.surface).frame(width: 46, height: 46)
          .background(canSend || submitting ? PetPalette.accent : PetPalette.line, in: Circle())
      }.disabled(!canSend).accessibilityLabel("发送评论").accessibilityIdentifier("work.comment.send")
    }
    .padding(.horizontal, 16).padding(.vertical, 10).overlay(alignment: .top) { Divider() }
  }

  private func send() {
    guard canSend else { return }
    let request = retry.flatMap { $0.text == message ? $0.request : nil } ?? UUID().uuidString
    retry = (message, request)
    submit("comments", ["group": work.id, "text": message, "request": request])
  }

  private func act(_ item: CommentPage.Item, reason: String?) {
    var body = ["group": work.id, "id": item.id]
    body["reason"] = reason
    submit(item.mine ? "comments/delete" : "comments/report", body)
  }

  private func submit(_ path: String, _ body: [String: String]) {
    guard !busy else { return }
    submitting = true
    Task {
      defer { submitting = false }
      if await request(path, body: body) {
        if path == "comments" {
          draft = ""
          retry = nil
          focused = false
        }
        top += 1
      }
    }
  }

  private func fetch(before: String? = nil) async {
    guard !busy, !closed else { return }
    loading = true
    defer { loading = false }
    var components = URLComponents()
    components.queryItems = [URLQueryItem(name: "group", value: work.id)]
    if let before { components.queryItems?.append(.init(name: "before", value: before)) }
    _ = await request("comments?" + (components.percentEncodedQuery ?? ""), append: before != nil)
  }

  private func request(_ path: String, body: [String: String]? = nil, append: Bool = false) async -> Bool {
    problem = nil
    do {
      let data = try await PetService.shared.send(path, token: token, body: body)
      let page = try JSONDecoder().decode(CommentPage.self, from: data)
      guard !Task.isCancelled else { return false }
      if append {
        let known = Set(items.map(\.id))
        items.append(contentsOf: page.items.filter { !known.contains($0.id) })
      } else { items = page.items }
      cursor = page.nextCursor
      total = page.total
      updateCount(page.total)
      return true
    } catch {
      guard !Task.isCancelled else { return false }
      switch error {
      case PetService.Issue.api("SIGN_IN"): expired()
      case PetService.Issue.api("GROUP_CLOSED"):
        closed = true
        items = []
        cursor = nil
        total = 0
        problem = "作品已下架或已停止评论。"
      case PetService.Issue.api("MUTED"): problem = "账号禁言期间暂时无法评论。"
      case PetService.Issue.api("COMMENT_UNAVAILABLE"): problem = "评论已不可见，请刷新。"
      case PetService.Issue.api("INPUT"): problem = "请用 1 至 200 个字符发表有效评论。"
      case PetService.Issue.api("SLOW_DOWN"): problem = "评论过于频繁，稍后再试。"
      case PetService.Issue.api("REQUEST_CONFLICT"):
        retry = nil
        problem = "评论状态已改变，请刷新。"
      default: problem = "连接中断，请重试。"
      }
      return false
    }
  }
}
