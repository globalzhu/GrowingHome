import SwiftUI

/// Live profiles have a public nickname and an opaque ID. Keep avatars
/// consistent across viewers without fetching private account pictures.
private struct LiveAvatar: View {
  let guest: LiveGuest
  var size: CGFloat = 28

  private static let symbols = ["🐼", "🦁", "🐰", "🐶", "🐨", "🦊", "🐹", "🐱", "🐸", "🐧", "🐻", "🐣"]
  private static let colors = [Color.mint, .purple, .orange, .cyan, .pink]
  var body: some View {
    let seed = guest.id.utf8.reduce(0) { ($0 * 31 + Int($1)) % 9973 }
    Text(Self.symbols[seed % Self.symbols.count]).font(.system(size: size * 0.66))
      .frame(width: size, height: size)
      .background(Self.colors[seed % Self.colors.count].gradient, in: Circle())
      .overlay(Circle().strokeBorder(.white.opacity(0.75), lineWidth: 1))
      .accessibilityHidden(true)
  }
}

struct LiveAudienceButton: View {
  let snapshot: LiveSnapshot?
  let show: () -> Void

  var body: some View {
    Button(action: show) {
      HStack(spacing: 6) {
        if let snapshot {
          HStack(spacing: -9) {
            ForEach(snapshot.audience.prefix(3)) { guest in LiveAvatar(guest: guest) }
          }
          Text(snapshot.viewers.formatted()).monospacedDigit()
        } else { Image(systemName: "person.2.fill"); Text("–") }
      }.font(.subheadline.bold()).padding(.leading, 4).padding(.trailing, 10).frame(height: 36)
        .background(.black.opacity(0.4), in: Capsule()).frame(minWidth: 44, minHeight: 44)
    }.buttonStyle(.plain).fixedSize().disabled(snapshot == nil)
      .accessibilityLabel("在线观众").accessibilityValue(snapshot.map { "\($0.viewers) 人" } ?? "连接中")
      .accessibilityIdentifier("live.audience")
  }
}

private struct HostTag: View {
  var body: some View {
    Text("主播").font(.caption2.bold()).padding(.horizontal, 5).padding(.vertical, 2)
      .foregroundStyle(PetPalette.mediaShade).background(PetPalette.sun, in: Capsule())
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
              LiveAvatar(guest: guest, size: 32)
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

  var body: some View {
    let items = snapshot.messages.filter { $0.kind == "text" || $0.kind == "gift" }
    if items.isEmpty {
      Label(snapshot.me.host ? "你是主播，和大家打个招呼吧" : "来和大家聊聊吧", systemImage: "bubble.left.and.bubble.right.fill")
        .font(.footnote.weight(.medium)).padding(.horizontal, 11).padding(.vertical, 8)
        .background(.black.opacity(0.4), in: Capsule())
    } else {
      ScrollViewReader { scroll in
        ScrollView {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(items) { message in bubble(message).id(message.id) }
          }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .defaultScrollAnchor(.bottom)
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize)
        .onScrollPhaseChange { _, phase in
          if phase == .interacting { reading = true }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
          geometry.visibleRect.maxY >= geometry.contentSize.height - 6
        } action: { _, atBottom in
          if atBottom { reading = false; unread = false }
        }
        .onChange(of: items.last?.id) {
          guard let last = items.last else { return }
          if reading && last.author.id != snapshot.me.id { unread = true; return }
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
      }.frame(height: height)
    }
  }

  private func bubble(_ item: LiveMessage) -> some View {
    let nickname = item.author.nickname
    let nameColor = item.author.id == snapshot.me.id ? PetPalette.sun : Color(red: 0.56, green: 0.91, blue: 1)
    let content = Text(verbatim: item.content).foregroundColor(item.present == nil ? .white : PetPalette.sun)
    let name = Text(verbatim: nickname + "  ").foregroundColor(nameColor).bold()
    return Button { reply(item) } label: {
      HStack(alignment: .firstTextBaseline, spacing: 5) {
        if item.author.host { HostTag().fixedSize() }
        Text("\(name)\(content)").font(.subheadline.weight(.medium)).multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
      }.padding(.vertical, 6).padding(.horizontal, 10)
        .background(.black.opacity(0.48), in: .rect(cornerRadius: 14))
    }.buttonStyle(.plain).accessibilityIdentifier("live.message")
      .accessibilityLabel((item.author.host ? "主播 " : "") + nickname + " " + item.content)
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

struct LiveReaction: View {
  let symbol: String
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var rising = false
  var body: some View {
    Text(symbol).font(.system(size: 46)).shadow(color: .black.opacity(0.3), radius: 6)
      .scaleEffect(reduceMotion ? 1 : (rising ? 1.2 : 0.65))
      .opacity(rising ? 0 : 1)
      .offset(y: !reduceMotion && rising ? -114 : 0)
      .onAppear {
        withAnimation(.easeInOut(duration: 1.2).delay(0.22)) { rising = true }
      }
      .accessibilityHidden(true).allowsHitTesting(false)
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
