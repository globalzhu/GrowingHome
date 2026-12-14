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

struct LiveMessage: Identifiable, Decodable, Equatable {
  let id, kind: String
  let author: LiveGuest
  let text: String?
  let gift: String?
  let reply: LiveGuest?
  let at: Int64?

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
  let title: String?
  let following: Bool?
  let now: Int64?
  let activity: [LiveMessage]?
  let leaders: [LiveLeader]?
  let gifts: Int?

  // Collapse short repeat runs while keeping the most recent event as
  // the reply target. At most two gift rows share space with the chat.
  var rows: [LiveLine] {
    var result = [LiveLine]()
    var seen = Set<String>()
    for item in messages where (item.kind == "text" || item.kind == "gift") && seen.insert(item.id).inserted {
      var line = LiveLine(message: item)
      if let index = result.lastIndex(where: { $0.matches(item) }), item.present != nil || index == result.count - 1 {
        line.count += result.remove(at: index).count
      }
      if item.present != nil, result.filter({ $0.message.present != nil }).count >= 2,
         let first = result.firstIndex(where: { $0.message.present != nil }) { result.remove(at: first) }
      result.append(line)
    }
    return result
  }
}

struct LiveLine: Identifiable, Equatable {
  let message: LiveMessage
  var count = 1
  var id: String { message.id }
  var content: String { message.content + (count > 1 ? "  ×\(count)" : "") }
  func matches(_ item: LiveMessage) -> Bool {
    guard let recent = message.at, let sent = item.at, sent >= recent, sent - recent < 5_000 else { return false }
    return message.author.id == item.author.id && message.kind == item.kind && message.gift == item.gift
      && message.text == item.text && message.reply?.id == item.reply?.id
  }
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
  struct Hearts: Identifiable {
    let id = UUID()
    let count: Int
  }

  enum Action: Equatable {
    case text(String, replyTo: String?), gift(LiveGift), heart, follow(Bool)

    var kind: String {
      switch self {
      case .text: "text"
      case .gift: "gift"
      case .heart: "heart"
      case .follow(let value): value ? "follow" : "unfollow"
      }
    }
  }

  @Published private(set) var snapshot: LiveSnapshot?
  @Published private(set) var pending: Action?
  @Published private(set) var reconnecting = false
  @Published private(set) var hearts: Hearts?
  @Published private(set) var gift: LiveLine?
  @Published private(set) var activity: LiveMessage?
  @Published var notice: String?
  var connected: Bool { snapshot != nil && !reconnecting }
  var canSend: Bool { connected && pending == nil }

  private var current: (room: LiveVisit, visit: UUID)?
  private var post: Task<Void, Never>?
  private var retry: (action: Action, request: UUID)?
  private var heartTimer: Task<Void, Never>?
  private var giftTimer: Task<Void, Never>?
  private var activityTimer: Task<Void, Never>?
  private var seen = [String: Int64]()
  private var waiting: [(message: LiveMessage, until: Date)] = []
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
            clearEffects()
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
    clearEffects()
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
    case .heart, .follow: break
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
          clearEffects()
          reconnecting = true
        default:
          retry = (action, request)
          if case .follow = action { notice = "未确认关注状态，请稍后重试" }
          else { notice = "未收到发送回执，请查看公屏后重试" }
        }
      }
    }
  }

  private func clearEffects() {
    heartTimer?.cancel()
    giftTimer?.cancel()
    activityTimer?.cancel()
    hearts = nil
    gift = nil
    activity = nil
    seen.removeAll()
    waiting.removeAll()
  }

  private func received(_ next: LiveSnapshot) {
    // Use server time. Initial history and reconnects seed the cursor only.
    let now = next.now ?? 0
    let events = (next.activity ?? []) + next.messages
    seen = seen.filter { $0.value >= now - 12_000 }
    let fresh = events.filter { item in
      guard let at = item.at, at >= now - 12_000, at <= now else { return false }
      return seen.updateValue(at, forKey: item.id) == nil
    }
    if let previous = snapshot, !reconnecting, now - (previous.now ?? now) < 12_000 {
      if let recent = fresh.last(where: { $0.present != nil }) {
        giftTimer?.cancel()
        gift = next.rows.last { $0.id == recent.id }
        giftTimer = Task {
          do { try await Task.sleep(for: .milliseconds(4800)) } catch { return }
          gift = nil
        }
      }
      if next.hearts > previous.hearts {
        heartTimer?.cancel()
        hearts = Hearts(count: min(5, next.hearts - previous.hearts + 1))
        heartTimer = Task {
          do { try await Task.sleep(for: .seconds(2)) } catch { return }
          hearts = nil
        }
      }
      enqueue(fresh, snapshot: next, now: now)
    }
    if reconnecting { reconnecting = false }
    if snapshot != next { snapshot = next }
  }

  // Keep joins and follows in server order, even when both occur between
  // two polls. Drop superseded notices and never queue a stream of likes.
  private func enqueue(_ events: [LiveMessage], snapshot: LiveSnapshot, now: Int64) {
    let available = Set((snapshot.activity ?? []).map(\.id))
    waiting.removeAll { !available.contains($0.message.id) || $0.until <= Date() }
    for event in events where event.kind == "follow" || (event.kind == "join" && event.author.id != snapshot.me.id) {
      let age = Double(now - (event.at ?? now)) / 1000
      waiting.append((event, Date().addingTimeInterval(12 - age)))
    }
    if waiting.count > 3 { waiting.removeFirst(waiting.count - 3) }
    if let activity, activity.kind == "heart" ? !waiting.isEmpty : !available.contains(activity.id) {
      activityTimer?.cancel()
      self.activity = nil
    }
    guard activity == nil else { return }
    if waiting.isEmpty, let heart = events.last(where: { $0.kind == "heart" }) {
      waiting.append((heart, Date().addingTimeInterval(2)))
    }
    presentNext()
  }

  private func presentNext() {
    while !waiting.isEmpty {
      let next = waiting.removeFirst()
      let remaining = next.until.timeIntervalSinceNow
      guard remaining > 0.4 else { continue }
      activity = next.message
      activityTimer = Task {
        do { try await Task.sleep(for: .seconds(min(remaining, waiting.isEmpty ? 3.5 : 2.4))) }
        catch { return }
        activity = nil
        presentNext()
      }
      return
    }
  }
}
