import SwiftUI

/// Only the menu and video observe drag previews. Neither the chat nor the
/// connection needs to refresh while dragging, and we persist on release.
@Observable final class LiveLookPreview {
  var draft: Double?
  var comparing = false
}

private extension LiveLook {
  var style: (symbol: String, tint: Color, hint: String) {
    switch self {
    case .original: ("circle.lefthalf.filled", .white, "保留摄像头的原始色彩")
    case .clear: ("sparkles", .mint, "增强轮廓和细节")
    case .neutral: ("eyedropper.halffull", .pink, "减轻灯光带来的粉紫偏色")
    case .aqua: ("water.waves", .cyan, "突出水中的蓝绿色调")
    case .warm: ("sun.max.fill", .orange, "增加暖色，适合晒背场景")
    case .soft: ("cloud.fill", .purple, "柔化明暗对比")
    case .night: ("moon.stars.fill", .indigo, "淡化色彩，提亮暗部")
    }
  }
}

struct LiveLookPicker: View {
  @Binding var look: LiveLook
  let preview: LiveLookPreview
  let height: CGFloat
  @AppStorage(LiveLook.strengthKey) private var strength = LiveLook.defaultStrength
  @State private var constrained = ProcessInfo.processInfo.liveEffectsSuspended

  private var amount: Binding<Double> {
    Binding(get: { preview.draft ?? strength }, set: {
      if preview.draft == nil { strength = $0 }
      else { preview.draft = $0 }
    })
  }

  private func endPreview() {
    if let value = preview.draft { strength = value }
    preview.draft = nil
    preview.comparing = false
  }

  var body: some View {
    VStack(spacing: 4) {
      if height >= 161 {
        HStack(spacing: 8) {
          Text("画面特效").font(.subheadline.bold())
          Spacer(minLength: 0)
          Text(constrained ? "特效暂时停用" : preview.comparing ? "正在对比原画" : look.style.hint)
            .font(.caption).foregroundStyle(.white.opacity(0.84))
        }.lineLimit(1).minimumScaleFactor(0.82).padding(.horizontal, 5).frame(height: 22)
      }
      ViewThatFits(in: .horizontal) {
        choices
        ScrollView(.horizontal) { choices }.scrollIndicators(.hidden)
      }
      if height >= 123 {
        if look == .original || constrained {
          Text(constrained ? "节能或设备过热，暂用原画" : "已关闭特效，选择任一风格即可预览。")
            .font(.caption).foregroundStyle(.white.opacity(0.78)).frame(height: 44)
        } else {
          adjust
        }
      }
    }
    .padding(.horizontal, 9).padding(.vertical, height >= 123 ? 8 : 3)
    .background(.black.opacity(0.77), in: .rect(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(.white.opacity(0.16)).allowsHitTesting(false))
    .dynamicTypeSize(...DynamicTypeSize.xLarge).buttonStyle(.plain)
    .onDisappear { endPreview() }
    .onChange(of: height < 123) { if height < 123 { endPreview() } }
    .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)
      .merge(with: NotificationCenter.default.publisher(for: ProcessInfo.thermalStateDidChangeNotification))
      .receive(on: DispatchQueue.main)) { _ in
      constrained = ProcessInfo.processInfo.liveEffectsSuspended
      endPreview()
    }
  }

  private var choices: some View {
    HStack(spacing: 2) {
      ForEach(LiveLook.allCases) { option in
        let selected = look == option
        let style = option.style
        Button {
          endPreview()
          if strength == 0 && option != .original { strength = LiveLook.defaultStrength }
          look = option
        } label: {
          VStack(spacing: 4) {
            Image(systemName: style.symbol).font(.system(size: 17, weight: .semibold))
              .foregroundStyle(selected ? PetPalette.mediaShade : style.tint).frame(height: 20)
            Text(option.rawValue).font(.system(size: 12, weight: .semibold))
          }
          .foregroundStyle(selected ? PetPalette.mediaShade : Color.white)
          .frame(minWidth: 44, maxWidth: .infinity, minHeight: height >= 123 ? 56 : 46)
          .background(selected ? PetPalette.sun.gradient : style.tint.opacity(0.13).gradient, in: .rect(cornerRadius: 12))
          .contentShape(Rectangle())
        }
        .accessibilityLabel(option.rawValue).accessibilityHint(style.hint)
        .accessibilityAddTraits(selected ? .isSelected : [])
      }
    }
  }

  private var adjust: some View {
    HStack(spacing: 8) {
      Text("强度").font(.caption.weight(.medium)).fixedSize()
      Slider(value: amount, in: 0...1, step: 0.01) { Text("特效强度") } onEditingChanged: { editing in
        if editing { preview.draft = strength }
        else { endPreview() }
      }
      .tint(PetPalette.sun).disabled(preview.comparing)
      .accessibilityIdentifier("live.effects.strength")
      Text(amount.wrappedValue, format: .percent.precision(.fractionLength(0)))
        .font(.caption.bold().monospacedDigit()).frame(minWidth: 36, alignment: .trailing)
      Button {
        preview.comparing.toggle()
      } label: {
        Label(preview.comparing ? "看效果" : "看原画", systemImage: "rectangle.split.2x1")
          .font(.caption.weight(.semibold)).fixedSize().padding(.horizontal, 8).frame(height: 30)
          .foregroundStyle(preview.comparing ? PetPalette.mediaShade : .white)
          .background(preview.comparing ? PetPalette.sun : .white.opacity(0.13), in: Capsule())
          .frame(height: 44).contentShape(Rectangle())
      }
      .accessibilityLabel(preview.comparing ? "恢复特效" : "对比原画")
      .accessibilityIdentifier("live.effects.compare")
    }.frame(height: 44).padding(.leading, 5)
  }
}
