import SwiftUI

struct LiveAvatar: View {
  let guest: LiveGuest
  var size: CGFloat = 28

  var body: some View {
    MemberAvatar(avatar: guest.avatar, size: size)
      .overlay(Circle().strokeBorder(.white.opacity(0.75), lineWidth: 1))
      .accessibilityHidden(true)
  }
}

/// Keep the exact totals in the accessibility labels even when the video
/// controls only have room for a compact count.
private func liveCount(_ total: Int) -> String {
  guard total >= 10_000 else { return String(total) }
  let unit = total >= 100_000_000 ? 100_000_000 : 10_000
  let whole = total / unit
  let tenth = total % unit / (unit / 10)
  let fraction = whole < 100 && tenth > 0 ? ".\(tenth)" : ""
  return "\(whole)" + fraction + (unit == 10_000 ? "万" : "亿")
}

struct LiveRankButton: View {
  let expanded: Bool
  let toggle: () -> Void

  var body: some View {
    Button(action: toggle) {
      HStack(spacing: 4) {
        Text("人气榜").font(.footnote.bold())
        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2.bold())
      }.lineLimit(1).fixedSize().padding(.horizontal, 10).frame(height: 30)
        .background(.black.opacity(0.48), in: Capsule())
        .frame(minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).foregroundStyle(.white).dynamicTypeSize(...DynamicTypeSize.xLarge)
      .accessibilityIdentifier("live.rank").accessibilityLabel("人气榜")
      .accessibilityValue(expanded ? "已展开" : "已收起")
  }
}

/// The hub and the full room lay out the same panel in different positions.
/// The panel has no controls, so taps can still open or clear the video.
struct LiveRankPanel: View {
  let leaders: [LiveLeader]
  let gifts: Int
  let hearts: Int
  private var order: [Int] { leaders.count >= 3 ? [1, 0, 2] : Array(leaders.indices) }

  var body: some View {
    VStack(spacing: 7) {
      HStack(spacing: 4) {
        Image(systemName: "trophy.fill").foregroundStyle(PetPalette.sun).accessibilityHidden(true)
        Text("能量贡献榜").fontWeight(.bold).accessibilityIdentifier("live.rank.card")
          .accessibilityHint("每次点赞和每份免费礼物各贡献一点能量")
        Spacer(minLength: 3)
        total(hearts, symbol: "heart.fill", color: .pink, label: "点赞")
        total(gifts, symbol: "gift.fill", color: PetPalette.sun, label: "礼物")
          .padding(.leading, 4)
      }.font(.caption2).lineLimit(1).minimumScaleFactor(0.82)
      if leaders.count == 1, let leader = leaders.first {
        HStack(spacing: 9) {
          avatar(leader, rank: 1)
          name(leader)
          Spacer(minLength: 0)
          score(leader, rank: 1)
        }.accessibilityElement(children: .ignore).accessibilityLabel(summary(leader, rank: 1))
      } else {
        HStack(alignment: .bottom, spacing: 6) {
          ForEach(order, id: \.self) { index in
            let leader = leaders[index]
            let rank = index + 1
            VStack(spacing: 2) {
              avatar(leader, rank: rank)
              name(leader)
              score(leader, rank: rank)
            }.frame(maxWidth: .infinity)
              .accessibilityElement(children: .ignore).accessibilityLabel(summary(leader, rank: rank))
          }
        }
      }
    }
    .font(.caption.weight(.medium)).foregroundStyle(.white).dynamicTypeSize(...DynamicTypeSize.xLarge)
    .padding(.vertical, 8).padding(.horizontal, 10).frame(width: 236)
    .background(.black.opacity(0.58), in: .rect(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.white.opacity(0.14)))
    .allowsHitTesting(false)
  }

  private func total(_ value: Int, symbol: String, color: Color, label: String) -> some View {
    HStack(spacing: 3) {
      Image(systemName: symbol).foregroundStyle(color)
      Text(liveCount(value)).monospacedDigit()
    }.accessibilityElement(children: .ignore).accessibilityLabel("\(label) \(value)")
  }

  private func summary(_ leader: LiveLeader, rank: Int) -> String {
    "第\(rank)名，\(leader.person.nickname)，能量\(leader.score)"
  }

  private func medal(_ rank: Int) -> Color {
    rank == 1 ? .yellow : rank == 2 ? .white : PetPalette.sun
  }

  private func avatar(_ leader: LiveLeader, rank: Int) -> some View {
    LiveAvatar(guest: leader.person, size: rank == 1 ? 30 : 26)
      .overlay(Circle().strokeBorder(medal(rank), lineWidth: 1.3))
      .overlay(alignment: .bottomTrailing) {
        Text(String(rank)).font(.system(size: 9, weight: .heavy)).foregroundStyle(PetPalette.mediaShade)
          .frame(width: 13, height: 13).background(medal(rank), in: Circle())
          .offset(x: 2, y: 1)
      }
  }

  private func name(_ leader: LiveLeader) -> some View {
    Text(leader.person.nickname).lineLimit(1).minimumScaleFactor(0.85)
  }

  private func score(_ leader: LiveLeader, rank: Int) -> some View {
    Text(liveCount(leader.score)).lineLimit(1).bold().monospacedDigit()
      .foregroundStyle(medal(rank)).layoutPriority(1)
  }
}

struct LiveContributionCard: View {
  let leaders: [LiveLeader]
  let gifts: Int
  let hearts: Int
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var expanded = false

  var body: some View {
    if !leaders.isEmpty {
      VStack(alignment: .leading, spacing: 0) {
        LiveRankButton(expanded: expanded) {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { expanded.toggle() }
        }
        if expanded {
          LiveRankPanel(leaders: leaders, gifts: gifts, hearts: hearts).transition(.opacity)
        }
      }
    }
  }
}

struct LiveAudienceButton: View {
  let snapshot: LiveSnapshot?
  var compact = false
  let show: () -> Void

  var body: some View {
    Button(action: show) {
      HStack(spacing: 5) {
        if let snapshot {
          // Make room for the count before truncating the host's name.
          let limit = compact ? (snapshot.viewers >= 10 ? 1 : 2) : (snapshot.viewers >= 1_000 ? 2 : 3)
          HStack(spacing: -8) {
            ForEach(snapshot.audience.prefix(limit)) { guest in
              LiveAvatar(guest: guest, size: compact ? 23 : 26)
            }
          }
          Text(liveCount(snapshot.viewers)).monospacedDigit()
        } else { Image(systemName: "person.2.fill"); Text("–") }
      }.font(.subheadline.bold()).lineLimit(1).padding(.leading, 5).padding(.trailing, 10).frame(height: 36)
        .background(.black.opacity(0.48), in: Capsule()).frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }.buttonStyle(.plain).dynamicTypeSize(...DynamicTypeSize.xLarge).fixedSize().disabled(snapshot == nil)
      .accessibilityLabel("在线观众").accessibilityValue(snapshot.map { "\($0.viewers) 人" } ?? "连接中")
      .accessibilityIdentifier("live.audience")
  }
}

private struct HostTag: View {
  var body: some View {
    Text("主播").font(.caption2.bold()).lineLimit(1).fixedSize().padding(.horizontal, 5).padding(.vertical, 2)
      .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
      .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }
}

extension View {
  func livePanel() -> some View {
    padding(12).background(.black.opacity(0.74), in: .rect(cornerRadius: 20))
      .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.13)).allowsHitTesting(false))
      .buttonStyle(.plain)
  }
}

struct LiveAudienceList: View {
  let snapshot: LiveSnapshot
  let close: () -> Void

  var body: some View {
    VStack(spacing: 5) {
      HStack {
        Text("在线观众 · \(snapshot.viewers)").font(.headline)
        Spacer()
        Button(action: close) { Image(systemName: "xmark").frame(width: 44, height: 44) }
          .accessibilityLabel("收起观众列表").accessibilityIdentifier("live.audience.close")
      }
      ScrollView {
        VStack(spacing: 6) {
          ForEach(snapshot.audience) { guest in
            HStack {
              MemberAvatar(avatar: guest.avatar, size: 32,
                identifier: "live.audience.avatar." + (guest.id == snapshot.me.id ? "me" : guest.id))
              Text(guest.nickname).font(.subheadline.bold()).lineLimit(1)
              if guest.host { HostTag() }
              Spacer()
              if guest.id == snapshot.me.id { Text("我").font(.caption.bold()).foregroundStyle(PetPalette.sun) }
            }.frame(minHeight: 38)
          }
          if snapshot.viewers > snapshot.audience.count {
            Text("仅展示最近进场的 \(snapshot.audience.count) 位观众").font(.caption).foregroundStyle(.white.opacity(0.7))
          }
        }
      }.scrollBounceBehavior(.basedOnSize).frame(maxHeight: min(248, CGFloat(snapshot.audience.count) * 44))
    }.livePanel()
  }
}

struct LiveChat: View {
  let snapshot: LiveSnapshot
  let height: CGFloat
  let reply: (LiveMessage) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var reading = false
  @State private var unread = false
  @State private var contentHeight: CGFloat = 0

  var body: some View {
    let items = snapshot.rows
    if items.isEmpty {
      Label(snapshot.me.host ? "你是主播，和大家打个招呼吧" : "来和大家聊聊吧", systemImage: "bubble.left.and.bubble.right.fill")
        .font(.footnote.weight(.medium)).padding(.horizontal, 11).padding(.vertical, 8)
        .background(.black.opacity(0.56), in: .rect(cornerRadius: 16))
    } else {
      ScrollViewReader { scroll in
        ScrollView {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(items) { message in bubble(message).id(message.id) }
          }.frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .alignment)
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize)
        .mask {
          // Fade only partially visible history, never the first complete row.
          if contentHeight > height && !reading {
            LinearGradient(stops: [.init(color: .clear, location: 0),
                                   .init(color: .white, location: 0.13)],
                           startPoint: .top, endPoint: .bottom)
          } else { Color.white }
        }
        .onScrollPhaseChange { _, phase, context in
          if phase == .interacting { reading = true }
          if phase == .idle && context.geometry.visibleRect.maxY >= context.geometry.contentSize.height - 6 {
            reading = false
            unread = false
          }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
          geometry.visibleRect.maxY >= geometry.contentSize.height - 6
        } action: { _, atBottom in
          if atBottom { reading = false; unread = false }
        }
        .onChange(of: items.last?.id) {
          guard let last = items.last else { return }
          if reading && last.message.author.id != snapshot.me.id { unread = true; return }
          reading = false
          unread = false
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { scroll.scrollTo(last.id, anchor: .bottom) }
        }
        .overlay(alignment: .bottomLeading) {
          if unread {
            Button {
              reading = false
              unread = false
              if let last = items.last { scroll.scrollTo(last.id, anchor: .bottom) }
            } label: {
              Label("新消息", systemImage: "arrow.down").font(.caption.bold()).padding(8)
                .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
            }.buttonStyle(.plain)
          }
        }
      }.frame(height: contentHeight > 0 ? min(height, contentHeight) : height)
    }
  }

  private func bubble(_ line: LiveLine) -> some View {
    let item = line.message
    let nickname = item.author.nickname
    let nameColor = item.author.host ? PetPalette.sun : Color(red: 0.58, green: 0.93, blue: 1)
    let content = Text(verbatim: line.content).foregroundColor(item.present == nil ? .white : PetPalette.sun)
    let name = Text(verbatim: nickname + "：").foregroundColor(nameColor).bold()
    return Button { reply(item) } label: {
      HStack(alignment: .firstTextBaseline, spacing: 5) {
        if item.author.host { HostTag().fixedSize() }
        else {
          LiveAvatar(guest: item.author, size: 18)
            .alignmentGuide(.firstTextBaseline) { $0.height - 3 }
        }
        Text("\(name)\(content)").font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
          .lineSpacing(2).fixedSize(horizontal: false, vertical: true)
      }.padding(.vertical, 6).padding(.horizontal, 10)
        .background(.black.opacity(0.58), in: .rect(cornerRadius: 15))
    }.buttonStyle(.plain).accessibilityIdentifier("live.message")
      .accessibilityLabel((item.author.host ? "主播 " : "") + nickname + " " + line.content)
      .accessibilityHint("回复这条消息")
  }
}

struct LiveGiftPicker: View {
  @ObservedObject var room: LiveSocial
  let wide: Bool
  let close: () -> Void
  @State private var chosen = LiveGift.flower

  var body: some View {
    VStack(spacing: 8) {
      HStack {
        Text("送礼物").font(.headline)
        Spacer()
        Text("免费道具").font(.caption.bold()).foregroundStyle(PetPalette.sun)
      }
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: wide ? 6 : 3), spacing: 6) {
        ForEach(LiveGift.allCases) { gift in
          Button { chosen = gift } label: {
            VStack(spacing: 4) {
              Text(gift.symbol).font(.system(size: 28))
              Text(gift.name).font(.caption.weight(.semibold))
            }.frame(maxWidth: .infinity, minHeight: 65)
              .background(chosen == gift ? PetPalette.sun.opacity(0.18) : .white.opacity(0.09),
                          in: .rect(cornerRadius: 13))
              .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(chosen == gift ? PetPalette.sun : .clear))
          }.accessibilityIdentifier("live.gift." + gift.rawValue).accessibilityLabel(gift.name)
            .accessibilityAddTraits(chosen == gift ? .isSelected : [])
        }
      }.disabled(room.pending != nil)
      HStack(spacing: 6) {
        Text("仅在直播间展示，不操作设备").font(.caption2).foregroundStyle(.white.opacity(0.78))
        Spacer(minLength: 0)
        Button { room.send(.gift(chosen), delivered: close) } label: {
          Text("送出").font(.subheadline.bold()).frame(width: 76, height: 44)
            .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
        }.accessibilityIdentifier("live.gift.send").disabled(!room.canSend)
      }
    }.livePanel()
  }
}

struct LiveHeartBurst: View {
  let hearts: LiveSocial.Hearts
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var rising = false
  private static let tints = [Color.pink, .orange, .red, .purple, .pink]

  var body: some View {
    ZStack {
      ForEach(0..<(reduceMotion ? 1 : hearts.count), id: \.self) { i in heart(i) }
    }.onAppear { rising = true }.allowsHitTesting(false).accessibilityHidden(true)
  }

  private func heart(_ i: Int) -> some View {
    let even = i.isMultiple(of: 2)
    let drift: CGFloat = even ? 24 : -28
    let angle: Double = rising ? 16 : -12
    let scale: CGFloat = rising ? 1.35 : 0.64
    let delay = 0.12 * Double(i + 1)
    return Image(systemName: "heart.fill")
      .font(.system(size: even ? 30 : 22))
      .foregroundStyle(Self.tints[i].gradient).shadow(color: .black.opacity(0.24), radius: 4)
      .scaleEffect(reduceMotion ? 1 : scale)
      .rotationEffect(.degrees(reduceMotion ? 0 : even ? angle : -angle))
      .opacity(rising ? 0 : 1)
      .offset(x: rising && !reduceMotion ? drift : 0, y: rising && !reduceMotion ? -155 : 0)
      .animation(.easeOut(duration: 1.3).delay(delay), value: rising)
  }
}

struct LiveActivity: View {
  let event: LiveMessage

  private var action: String {
    switch event.kind {
    case "follow": "关注了" + (event.text ?? "主播")
    case "join": "进入了直播间"
    default: "为直播点赞"
    }
  }

  var body: some View {
    HStack(spacing: 6) {
      LiveAvatar(guest: event.author, size: 24)
      let name = Text(verbatim: event.author.nickname).bold().foregroundColor(Color(red: 0.58, green: 0.93, blue: 1))
      Text("\(name)  \(action)").font(.footnote.weight(.medium)).lineLimit(2)
        .truncationMode(.middle).fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("live.activity")
        .accessibilityLabel(event.author.nickname + " " + action)
    }.padding(.leading, 4).padding(.trailing, 12).padding(.vertical, 4)
      .background(.black.opacity(0.56), in: .rect(cornerRadius: 16))
  }
}

struct LiveGiftBanner: View {
  let line: LiveLine
  @ObservedObject var room: LiveSocial
  @State private var readyID: String?
  private var sender: LiveGuest { line.message.author }

  var body: some View {
    if let gift = line.message.present {
      HStack(spacing: 8) {
        LiveAvatar(guest: sender, size: 38)
        VStack(alignment: .leading, spacing: 2) {
          Text(sender.nickname).font(.footnote.bold()).lineLimit(1)
            .accessibilityIdentifier("live.gift.banner")
            .accessibilityLabel(sender.nickname + " 送出 " + gift.name + " ×" + String(line.count))
          Text("送出 " + gift.name).font(.caption.bold()).foregroundStyle(.white.opacity(0.9))
            .lineLimit(1).minimumScaleFactor(0.8)
            .accessibilityHidden(true)
        }
        Text(gift.symbol).font(.system(size: 32)).accessibilityHidden(true)
        Text("×\(line.count)").font(.title3.bold().italic()).monospacedDigit().foregroundStyle(PetPalette.sun)
          .lineLimit(1).fixedSize()
          .contentTransition(.numericText()).accessibilityHidden(true)
        if sender.id == room.snapshot?.me.id {
          Button { room.send(.gift(gift)) } label: {
            Text("连送").font(.footnote.bold()).lineLimit(1).frame(width: 48, height: 34)
              .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
              .frame(height: 44)
          }.buttonStyle(.plain).accessibilityIdentifier("live.gift.again")
            .accessibilityHint("再送一份免费的" + gift.name)
            .disabled(!room.canSend || readyID != line.id).opacity(readyID == line.id ? 1 : 0.6)
            .task(id: line.id) {
              do { try await Task.sleep(for: .milliseconds(820)) } catch { return }
              readyID = line.id
            }
        }
      }.padding(.leading, 5).padding(.trailing, 12).frame(minHeight: 50)
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .background(LinearGradient(colors: [Color(red: 0.53, green: 0.19, blue: 0.53),
                                           Color(red: 0.32, green: 0.08, blue: 0.18).opacity(0.83)],
                                   startPoint: .leading, endPoint: .trailing), in: Capsule())
        .overlay(Capsule().strokeBorder(.white.opacity(0.2)).allowsHitTesting(false))
    }
  }
}

struct LiveHost: View {
  let title: String
  let portrait: String?
  @ObservedObject var room: LiveSocial

  var body: some View {
    HStack(spacing: 5) {
      Group {
        if let portrait {
          ProfilePhoto(page: TrialPage(image: portrait, text: ""), species: title)
        } else {
          Image(systemName: "pawprint.fill").font(.headline).foregroundStyle(PetPalette.mediaShade)
            .frame(maxWidth: .infinity, maxHeight: .infinity).background(PetPalette.sun.gradient)
        }
      }.frame(width: 34, height: 34).clipShape(Circle())
        .overlay(Circle().strokeBorder(.white.opacity(0.7))).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.subheadline.bold()).lineLimit(1).minimumScaleFactor(0.85)
        if let state = room.snapshot {
          let count = liveCount(state.hearts)
          ViewThatFits(in: .horizontal) {
            Text(count + " 本场点赞").fixedSize()
            Text(count + " 点赞").fixedSize()
            Text("\(Image(systemName: "heart.fill")) \(count)").minimumScaleFactor(0.8)
          }.font(.caption2.weight(.medium)).monospacedDigit().foregroundStyle(.white.opacity(0.92))
            .lineLimit(1).accessibilityIdentifier("live.hearts")
            .accessibilityLabel("\(state.hearts) 本场点赞")
        }
      }
      if let following = room.snapshot?.following {
        Button { room.send(.follow(!following)) } label: {
          HStack(spacing: 2) {
            if !following { Image(systemName: "plus").font(.caption.bold()) }
            Text(following ? "已关注" : "关注").font(.footnote.bold())
          }.lineLimit(1).fixedSize().padding(.horizontal, 8).frame(minWidth: 54).frame(height: 32)
            .background(following ? Color.white.opacity(0.18) : Color(red: 0.96, green: 0.15, blue: 0.34),
                        in: Capsule())
            .frame(height: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(!room.canSend)
          .accessibilityIdentifier("live.follow").accessibilityLabel("关注" + title)
          .accessibilityValue(following ? "已关注" : "关注")
          .accessibilityHint(following ? "点按取消关注饲养单元" : "点按关注饲养单元")
      }
    }.padding(.horizontal, 5).frame(height: 44).background(.black.opacity(0.52), in: Capsule())
      .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }
}

struct LiveComposer: View {
  @ObservedObject var room: LiveSocial
  @Binding var draft: String
  @Binding var reply: LiveMessage?
  let focus: FocusState<Bool>.Binding
  let compact: Bool
  let emojiPanel: Bool
  let toggleEmoji: () -> Void
  let sent: () -> Void

  private var message: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var length: Int { message.unicodeScalars.count }
  private var valid: Bool { room.canSend && length > 0 && length <= 120 }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !compact, let reply { target(reply) }
      HStack(spacing: 6) {
        if compact, let reply { target(reply).frame(maxWidth: 130) }
        HStack(spacing: 0) {
          TextField("", text: $draft, prompt: Text(room.snapshot?.me.host == true ? "以主播身份发言…" : "说点什么…")
            .foregroundColor(.white.opacity(0.82)))
            .font(.body).padding(.leading, 14).frame(maxWidth: .infinity, minHeight: 44)
            .focused(focus).submitLabel(.send).onSubmit(submit)
            .accessibilityLabel("直播间发言").accessibilityIdentifier("live.input")
          if length > 100 {
            Text("\(length)/120").font(.caption2).monospacedDigit().foregroundStyle(length > 120 ? .red : .white)
          }
          Button(action: toggleEmoji) {
            Image(systemName: emojiPanel ? "keyboard" : "face.smiling").font(.title3).frame(width: 44, height: 44)
          }.accessibilityLabel(emojiPanel ? "打开键盘" : "表情").accessibilityIdentifier("live.emoji")
        }
        .background(.black.opacity(0.42), in: Capsule())
        .overlay(Capsule().strokeBorder(.white.opacity(0.18)).allowsHitTesting(false))
        if focus.wrappedValue || emojiPanel || reply != nil || !draft.isEmpty {
          Button(action: submit) {
            Text("发送").font(.subheadline.bold()).frame(width: 60, height: 44)
              .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
          }.disabled(!valid).opacity(valid ? 1 : 0.6).accessibilityIdentifier("live.send")
        }
      }
    }.buttonStyle(.plain)
  }

  private func target(_ message: LiveMessage) -> some View {
    Button { reply = nil; room.notice = nil } label: {
      HStack {
        Text("回复 @" + message.author.nickname).lineLimit(1)
        Image(systemName: "xmark.circle.fill")
      }.font(.footnote.bold()).padding(8).background(.black.opacity(0.52), in: Capsule())
    }.accessibilityLabel("取消回复")
  }

  private func submit() {
    guard valid else { return }
    let saved = draft, target = reply?.id
    room.send(.text(message, replyTo: target)) {
      guard saved == draft, target == reply?.id else { return }
      draft = ""
      reply = nil
      focus.wrappedValue = false
      sent()
    }
  }
}
