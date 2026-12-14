import Combine
import Foundation

enum LiveGift: String, CaseIterable, Identifiable, Decodable {
  case flower, fish, bone, ball, star, crown
  var id: String { rawValue }
  var symbol: String {
    switch self {
    case .flower: "🌷"
    case .fish: "🐟"
    case .bone: "🦴"
    case .ball: "🎾"
    case .star: "🌟"
    case .crown: "👑"
    }
  }
  var name: String {
    switch self {
    case .flower: "小花"
    case .fish: "小鱼干"
    case .bone: "肉骨头"
    case .ball: "弹力球"
    case .star: "星星"
    case .crown: "小皇冠"
    }
  }
}

struct LiveGuest: Identifiable, Decodable, Equatable {
  let id, nickname: String
  let host: Bool
}

struct LiveMessage: Identifiable, Decodable, Equatable {
  let id, kind: String
  let author: LiveGuest
  let text: String?
  let gift: String?
  let reply: LiveGuest?

  var present: LiveGift? { gift.flatMap(LiveGift.init) }
  var content: String {
    if kind == "gift" { return "送出 " + (present.map { $0.symbol + " " + $0.name } ?? "一份礼物") }
    return (reply.map { "回复 @" + $0.nickname + "  " } ?? "") + (text ?? "")
  }
}

struct LiveSnapshot: Decodable, Equatable {
  let viewers, hearts: Int
  let audience: [LiveGuest]
  let messages: [LiveMessage]
  let me: LiveGuest
}

struct LiveVisit: Equatable {
  let token, pet, channel: String

  func update(_ visit: UUID, _ kind: String, fields: [String: String] = [:]) async throws -> LiveSnapshot {
    var body = fields
    body["kind"] = kind
    body["visit"] = visit.uuidString
    body["pet"] = pet
    body["channel"] = channel
    let result = try await PetService.shared.send("live-social", token: token, body: body)
    return try JSONDecoder().decode(LiveSnapshot.self, from: result)
  }
}

/// A visit belongs to the foreground room, never to an HLS player. Switching
/// quality or temporarily hiding the controls keeps the same visit.
@MainActor
final class LiveSocial: ObservableObject {
  struct Reaction: Identifiable {
    let id = UUID()
    let symbol: String
  }

  enum Action: Equatable {
    case text(String, replyTo: String?), gift(LiveGift), heart

    var kind: String {
      switch self {
      case .text: "text"
      case .gift: "gift"
      case .heart: "heart"
      }
    }
  }

  @Published private(set) var snapshot: LiveSnapshot?
  @Published private(set) var pending: Action?
  @Published private(set) var reconnecting = false
  @Published private(set) var reaction: Reaction?
  @Published var notice: String?
  var connected: Bool { snapshot != nil && !reconnecting }
  var canSend: Bool { connected && pending == nil }

  private var current: (room: LiveVisit, visit: UUID)?
  private var post: Task<Void, Never>?
  private var retry: (action: Action, request: UUID)?
  private var reactionTimer: Task<Void, Never>?
  private var revision = 0

  func join(_ room: LiveVisit, expired: () -> Void) async {
    guard !Task.isCancelled else { return }
    let visit = UUID()
    reset()
    current = (room, visit)
    defer {
      if current?.visit == visit { reset() }
      // The view task is cancelled on exit. Leave independently, scoped to
      // this visit only. The server expires it if iOS suspends the request.
      Task { _ = try? await room.update(visit, "leave") }
    }
    while !Task.isCancelled && current?.visit == visit {
      let before = revision
      if pending == nil {
        do {
          let response = try await room.update(visit, "watch")
          guard !Task.isCancelled, current?.visit == visit else { return }
          // A poll started before a write must not erase the write's receipt.
          if before == revision { received(response) }
        } catch {
          guard !Task.isCancelled, current?.visit == visit else { return }
          if case PetService.Issue.api("SIGN_IN") = error { expired(); return }
          if before == revision {
            if case PetService.Issue.api("LIVE_CHANGED") = error { snapshot = nil }
            reconnecting = true
          }
        }
      }
      try? await Task.sleep(for: .seconds(2))
    }
  }

  private func reset() {
    post?.cancel()
    post = nil
    reactionTimer?.cancel()
    reaction = nil
    current = nil
    pending = nil
    retry = nil
    snapshot = nil
    reconnecting = false
    notice = nil
  }

  func send(_ action: Action, delivered: @escaping () -> Void = {}) {
    guard canSend, let (room, visit) = current else { return }
    // An interrupted response may already have reached the room. Reuse
    // the request ID for a manual retry of exactly the same action.
    let request = retry.flatMap { $0.action == action ? $0.request : nil } ?? UUID()
    var fields = ["request": request.uuidString]
    switch action {
    case .text(let text, let replyTo):
      fields["text"] = text
      fields["replyTo"] = replyTo
    case .gift(let gift): fields["gift"] = gift.rawValue
    case .heart: break
    }
    pending = action
    revision += 1
    notice = nil
    retry = nil
    post = Task {
      defer { if current?.visit == visit { pending = nil; post = nil } }
      do {
        let response = try await room.update(visit, action.kind, fields: fields)
        guard !Task.isCancelled, current?.visit == visit else { return }
        received(response)
        delivered()
      } catch {
        guard !Task.isCancelled, current?.visit == visit else { return }
        switch error {
        case PetService.Issue.api("MUTED"): notice = "当前处于禁言期，可以继续观看直播"
        case PetService.Issue.api("SLOW_DOWN"): notice = "操作有点快，请稍后再试"
        case PetService.Issue.api("REPLY_GONE"): notice = "这条消息已过期，请取消回复后发送"
        case PetService.Issue.api("INPUT"): notice = "请输入 1–120 字，请勿发送联系方式或链接"
        case PetService.Issue.api("SIGN_IN"), PetService.Issue.api("LIVE_CHANGED"):
          snapshot = nil
          reconnecting = true
        default:
          retry = (action, request)
          notice = "未收到发送回执，请查看公屏后重试"
        }
      }
    }
  }

  private func received(_ next: LiveSnapshot) {
    if let previous = snapshot {
      let last = next.messages.last { message in
        message.present != nil && !previous.messages.contains { $0.id == message.id }
      }
      if let symbol = last?.present?.symbol ?? (next.hearts > previous.hearts ? "💗" : nil) {
        reactionTimer?.cancel()
        reaction = Reaction(symbol: symbol)
        reactionTimer = Task {
          do { try await Task.sleep(for: .milliseconds(1450)) } catch { return }
          reaction = nil
        }
      }
    }
    if reconnecting { reconnecting = false }
    if snapshot != next { snapshot = next }
  }
}
