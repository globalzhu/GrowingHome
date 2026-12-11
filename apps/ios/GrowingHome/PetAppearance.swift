import SwiftUI

enum PetAppearance: String, CaseIterable {
  case apricot, cocoa, system

  static let key = "pet.appearance"
  var title: String {
    switch self { case .apricot: "暖杏"; case .cocoa: "夜棕"; case .system: "跟随系统" }
  }
  var scheme: ColorScheme? {
    switch self { case .apricot: .light; case .cocoa: .dark; case .system: nil }
  }
  var symbol: String {
    switch self { case .apricot: "sun.max.fill"; case .cocoa: "moon.stars.fill"; case .system: "circle.lefthalf.filled" }
  }
}

// UIKit resolves these cached colors with the current traits. Video pixels and
// the feed's display-link callback do not participate in appearance changes.
enum PetPalette {
  private static func adaptive(_ day: UInt32, _ night: UInt32) -> Color {
    func rgb(_ value: UInt32) -> UIColor {
      UIColor(red: CGFloat(value >> 16 & 255) / 255, green: CGFloat(value >> 8 & 255) / 255,
              blue: CGFloat(value & 255) / 255, alpha: 1)
    }
    let light = rgb(day), dark = rgb(night)
    return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
  }
  static let canvas = adaptive(0xFFF7EC, 0x281F1B)
  static let surface = adaptive(0xFFFDF8, 0x382B25)
  static let bar = adaptive(0xFFF0D9, 0x352820)
  static let text = adaptive(0x392A23, 0xFFF2DF)
  static let secondary = adaptive(0x70594B, 0xD7BDAA)
  static let accent = adaptive(0x93421E, 0xFFB784)
  static let positive = adaptive(0x28603F, 0x9DE0B5)
  static let warning = adaptive(0x8A4917, 0xF6BD83)
  static let danger = adaptive(0xA22F35, 0xFFACAA)
  static let line = adaptive(0xDDC7AD, 0x614A3C)
  static let socialPaper = adaptive(0xF9F7F2, 0x231F1C)
  static let inboxRail = adaptive(0xEDEBE3, 0x38312C)
  static let profileGlow = adaptive(0xF7D4A2, 0x583B29)
  static let parchment = adaptive(0xF5E2C9, 0x423128)
  static let leafWash = adaptive(0xDFE9DF, 0x304139)
  static let leafInk = adaptive(0x395948, 0xB8D9C2)
  static let feedSelection = adaptive(0xFFE3BA, 0xFFF1DF)
  static let sun = Color(red: 1, green: 0.76, blue: 0.48)
  static let mediaShade = Color(red: 0.15, green: 0.10, blue: 0.07)
  static let mediaBackdrop = Color(red: 0.29, green: 0.21, blue: 0.16)
  static let ember = Color(red: 0.67, green: 0.26, blue: 0.13)
}

extension View {
  func petPanel() -> some View {
    padding(16).background(PetPalette.surface, in: .rect(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(PetPalette.line, lineWidth: 0.5)
        .allowsHitTesting(false) }
  }
}

struct PetSymbol: View {
  let name: String
  var body: some View {
    Image(systemName: name).font(.title3.weight(.semibold))
      .foregroundStyle(PetPalette.accent).frame(width: 44, height: 44)
      .background(PetPalette.bar, in: .rect(cornerRadius: 14)).accessibilityHidden(true)
  }
}

struct PetActionStyle: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.font(.headline).padding(.horizontal, 16).frame(minHeight: 46)
      .foregroundStyle(enabled ? PetPalette.surface : PetPalette.secondary)
      .background(enabled ? PetPalette.accent : PetPalette.bar, in: .rect(cornerRadius: 14))
      .opacity(configuration.isPressed ? 0.82 : 1)
  }
}

struct PetAppearanceRoot: View {
  @AppStorage(PetAppearance.key) private var appearance = PetAppearance.apricot
  var body: some View {
    PetFeed().preferredColorScheme(appearance.scheme)
  }
}

struct PetAppearanceOptions: View {
  @AppStorage(PetAppearance.key) private var appearance = PetAppearance.apricot
  let compact: Bool
  var body: some View {
    if compact {
      ForEach(PetAppearance.allCases, id: \.self) { option in
        Button { appearance = option } label: {
          Label(option.title, systemImage: appearance == option ? "checkmark" : option.symbol)
        }.accessibilityIdentifier("theme." + option.rawValue)
      }
    } else {
      VStack(alignment: .leading, spacing: 10) {
        Text("外观").font(.headline)
        HStack(spacing: 8) {
          ForEach(PetAppearance.allCases, id: \.self) { option in
            Button { appearance = option } label: {
              VStack(spacing: 6) {
                Image(systemName: option.symbol).font(.body)
                Text(option.title).font(.footnote.weight(.medium))
              }.frame(maxWidth: .infinity, minHeight: 60)
                .foregroundStyle(appearance == option ? PetPalette.accent : PetPalette.secondary)
                .background(PetPalette.surface, in: .rect(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(
                  appearance == option ? PetPalette.accent : PetPalette.line, lineWidth: appearance == option ? 2 : 1) }
            }.buttonStyle(.plain).accessibilityIdentifier("theme." + option.rawValue)
              .accessibilityAddTraits(appearance == option ? .isSelected : [])
          }
        }
      }
    }
  }
}
