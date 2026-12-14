import CryptoKit
import PhotosUI
import SwiftUI

private enum AvatarTokenKey: EnvironmentKey { static let defaultValue: String? = nil }
private enum CurrentAvatarKey: EnvironmentKey { static let defaultValue: String? = nil }

extension EnvironmentValues {
  var memberAvatarToken: String? {
    get { self[AvatarTokenKey.self] }
    set { self[AvatarTokenKey.self] = newValue }
  }
  var currentMemberAvatar: String? {
    get { self[CurrentAvatarKey.self] }
    set { self[CurrentAvatarKey.self] = newValue }
  }
}

private struct AvatarPreset: Identifiable {
  let id, symbol, name: String
  let tint: Color
  var reference: String { "preset:" + id }

  static let all: [Self] = [
    .init(id: "cat", symbol: "🐱", name: "猫咪", tint: .orange),
    .init(id: "dog", symbol: "🐶", name: "小狗", tint: .mint),
    .init(id: "panda", symbol: "🐼", name: "熊猫", tint: .teal),
    .init(id: "rabbit", symbol: "🐰", name: "兔子", tint: .pink),
    .init(id: "fox", symbol: "🦊", name: "狐狸", tint: .yellow),
    .init(id: "bear", symbol: "🐻", name: "小熊", tint: .orange),
    .init(id: "frog", symbol: "🐸", name: "青蛙", tint: .green),
    .init(id: "penguin", symbol: "🐧", name: "企鹅", tint: .blue),
    .init(id: "koala", symbol: "🐨", name: "考拉", tint: .cyan),
    .init(id: "hamster", symbol: "🐹", name: "仓鼠", tint: .purple),
    .init(id: "lion", symbol: "🦁", name: "狮子", tint: .yellow),
    .init(id: "chick", symbol: "🐥", name: "小鸡", tint: .pink),
  ]
}

// Authenticated photos never enter the catalogue thumbnail cache or a URL cache.
// A new session cannot reuse an image or in-flight request from another login.
@MainActor
enum MemberAvatarCache {
  private static let images: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 32
    cache.totalCostLimit = 8 * 1024 * 1024
    return cache
  }()
  private static var pending: [String: Task<UIImage?, Never>] = [:]

  static func clear() {
    for task in pending.values { task.cancel() }
    pending.removeAll()
    images.removeAllObjects()
  }

  static func image(id: UUID, key: String, token: String) async -> UIImage? {
    if let found = images.object(forKey: key as NSString) { return found }
    if let task = pending[key] { return await task.value }
    let task = Task<UIImage?, Never> {
      guard let bytes = try? await PetService.shared.avatarPhoto(id: id, token: token),
            !Task.isCancelled else { return nil }
      guard let cg = await Task.detached(priority: .utility, operation: {
        TrialPosterSource.decode(bytes, maxPixelSize: 256)
      }).value else { return nil }
      return UIImage(cgImage: cg)
    }
    pending[key] = task
    let loaded = await task.value
    guard !task.isCancelled else { return nil }
    pending[key] = nil
    if let loaded { images.setObject(loaded, forKey: key as NSString, cost: 256 * 256 * 4) }
    return loaded
  }
}

struct MemberAvatar: View {
  let avatar: String?
  let size: CGFloat
  var identifier = "member.avatar"
  @Environment(\.memberAvatarToken) private var token
  @State private var photo: (key: String, image: UIImage)?

  private static func photoID(_ value: String?) -> UUID? {
    guard let value, value.hasPrefix("photo:"), value.utf8.count == 42 else { return nil }
    return UUID(uuidString: String(value.dropFirst(6)))
  }

  static func label(_ avatar: String?) -> String {
    if let item = AvatarPreset.all.first(where: { $0.reference == avatar }) { return item.name }
    return photoID(avatar) == nil ? "默认头像" : "自定义照片"
  }

  private var photoKey: String? {
    guard let id = Self.photoID(avatar), let token, !token.isEmpty else { return nil }
    let hash = SHA256.hash(data: Data(token.utf8))
    return Data(hash).base64EncodedString() + id.uuidString
  }

  var body: some View {
    let key = photoKey
    ZStack {
      if let preset = AvatarPreset.all.first(where: { $0.reference == avatar }) {
        Color.white.overlay(preset.tint.opacity(0.30).gradient)
        Text(preset.symbol).font(.system(size: size * 0.68))
      } else if let photo, photo.key == key {
        Image(uiImage: photo.image).resizable().scaledToFill().privacySensitive()
      } else {
        Color(red: 1, green: 0.91, blue: 0.76)
        if let image = PetBrandArtwork.welcomeImage {
          Image(uiImage: image).resizable().scaledToFit().padding(size * 0.04)
        } else {
          Image(systemName: "pawprint.fill").font(.system(size: size * 0.58)).foregroundStyle(PetPalette.ember)
        }
      }
    }
    .frame(width: size, height: size).clipShape(Circle())
    .accessibilityElement(children: .ignore).accessibilityAddTraits(.isImage)
    .accessibilityLabel("头像").accessibilityValue(Self.label(avatar)).accessibilityIdentifier(identifier)
    .task(id: key) {
      guard let key, let token, let id = Self.photoID(avatar) else { photo = nil; return }
      let result = await MemberAvatarCache.image(id: id, key: key, token: token)
      guard !Task.isCancelled else { return }
      photo = result.map { (key, $0) }
    }
  }
}

/// The preview and the encoder share one crop, in units of the circle's diameter.
private struct AvatarCrop {
  var zoom: CGFloat = 1
  var offset = CGSize.zero

  func adjusted(for image: CGSize, zoom target: CGFloat, drag: CGSize = .zero) -> Self {
    let factor = min(4, max(1, target))
    let unit = factor / min(image.width, image.height)
    func clamp(_ extent: CGFloat, _ origin: CGFloat, _ shift: CGFloat) -> CGFloat {
      let limit = max(0, (unit * extent - 1) * 0.5)
      return min(limit, max(-limit, origin * factor / zoom + shift))
    }
    return Self(zoom: factor, offset: CGSize(width: clamp(image.width, offset.width, drag.width),
                                            height: clamp(image.height, offset.height, drag.height)))
  }

  func rect(for image: CGSize, edge: CGFloat) -> CGRect {
    let unit = edge * zoom / min(image.width, image.height)
    let width = unit * image.width, height = unit * image.height
    return CGRect(x: (edge - width) * 0.5 + edge * offset.width,
                  y: (edge - height) * 0.5 + edge * offset.height,
                  width: width, height: height)
  }

  func jpeg(_ image: UIImage) throws -> Data {
    let bounds = CGRect(x: 0, y: 0, width: 256, height: 256)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    format.preferredRange = .standard
    // Redraw only the visible region, without source metadata or hidden corners.
    let rendered = UIGraphicsImageRenderer(bounds: bounds, format: format).image { renderer in
      UIColor.white.setFill()
      renderer.fill(bounds)
      UIBezierPath(ovalIn: bounds).addClip()
      image.draw(in: rect(for: image.size, edge: bounds.width))
    }
    for quality: CGFloat in [0.92, 0.82, 0.70, 0.55] {
      if let jpeg = rendered.jpegData(compressionQuality: quality), jpeg.count <= PetService.avatarLimit { return jpeg }
    }
    throw PetService.Issue.api("INPUT")
  }
}

private struct AvatarCropPreview: View {
  let image: UIImage
  @Binding var crop: AvatarCrop
  @GestureState private var translation = CGSize.zero
  @GestureState private var magnification: CGFloat = 1
  private let edge: CGFloat = 216

  private func shift(_ value: CGSize) -> CGSize {
    CGSize(width: value.width / edge, height: value.height / edge)
  }

  var body: some View {
    let active = crop.adjusted(for: image.size, zoom: crop.zoom * magnification, drag: shift(translation))
    let rect = active.rect(for: image.size, edge: edge)
    VStack(spacing: 10) {
      Color.white.overlay {
        Image(uiImage: image).resizable().frame(width: rect.width, height: rect.height)
          .position(x: rect.midX, y: rect.midY)
      }
      .frame(width: edge, height: edge).clipShape(Circle()).contentShape(Circle())
      .overlay(Circle().strokeBorder(.white.opacity(0.8), lineWidth: 2).allowsHitTesting(false))
      .highPriorityGesture(DragGesture(minimumDistance: 0)
        .updating($translation) { drag, state, _ in state = drag.translation }
        .onEnded { drag in crop = crop.adjusted(for: image.size, zoom: crop.zoom, drag: shift(drag.translation)) })
      .simultaneousGesture(MagnifyGesture()
        .updating($magnification) { value, state, _ in state = value.magnification }
        .onEnded { value in crop = crop.adjusted(for: image.size, zoom: crop.zoom * value.magnification) })
      .accessibilityElement(children: .ignore).accessibilityAddTraits(.isImage)
      .accessibilityLabel("头像预览").accessibilityValue("自定义照片").accessibilityIdentifier("avatar.preview")
      .privacySensitive()
      Text("拖动或双指缩放，调整头像范围").font(.footnote).foregroundStyle(PetPalette.secondary)
      HStack(spacing: 12) {
        Image(systemName: "minus.magnifyingglass")
        Slider(value: Binding(get: { crop.zoom }, set: { crop = crop.adjusted(for: image.size, zoom: $0) }),
               in: 1...4)
          .accessibilityLabel("缩放").accessibilityIdentifier("avatar.zoom")
        Image(systemName: "plus.magnifyingglass")
        Button { crop = AvatarCrop() } label: {
          Image(systemName: "arrow.counterclockwise").frame(width: 44, height: 44)
        }.accessibilityLabel("重置裁剪")
      }.frame(maxWidth: 342)
    }
  }
}

struct MemberAvatarEditor: View {
  let person: TrialPerson
  let update: (PetAccountChange) async throws -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var selected: String?
  @State private var item: PhotosPickerItem?
  @State private var importing = false
  @State private var photo: UIImage?
  @State private var crop = AvatarCrop()
  @State private var saving = false
  @State private var problem: String?

  init(person: TrialPerson, update: @escaping (PetAccountChange) async throws -> Void) {
    self.person = person
    self.update = update
    _selected = State(initialValue: person.avatar)
  }

  var body: some View {
    ScrollViewReader { scroll in
      ScrollView {
        VStack(spacing: 20) {
          Group {
            if let photo { AvatarCropPreview(image: photo, crop: $crop) }
            else {
              MemberAvatar(avatar: selected, size: 124, identifier: "avatar.preview")
                .overlay(Circle().strokeBorder(PetPalette.line, lineWidth: 1))
            }
          }.padding(.top, 12).id("top")
          if let problem { Text(problem).font(.footnote).foregroundStyle(PetPalette.danger) }
          HStack(spacing: 12) {
            PhotosPicker(selection: $item, matching: .images, preferredItemEncoding: .current) {
              HStack(spacing: 6) {
                if importing { ProgressView().controlSize(.small) }
                else { Image(systemName: "photo.on.rectangle") }
                Text(importing ? "载入中…" : "从相册选择")
              }.frame(maxWidth: .infinity, minHeight: 46)
                .foregroundStyle(PetPalette.surface).background(PetPalette.accent, in: Capsule())
            }.accessibilityIdentifier("avatar.photo")
            Button { choose(nil) } label: {
              Text("恢复默认").frame(maxWidth: .infinity, minHeight: 46)
                .foregroundStyle(PetPalette.accent).background(PetPalette.bar, in: Capsule())
            }.accessibilityIdentifier("avatar.default")
          }.buttonStyle(.plain).font(.subheadline.bold())
          VStack(alignment: .leading, spacing: 12) {
            Text("选择小伙伴").font(.headline)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4), spacing: 14) {
              ForEach(AvatarPreset.all) { option in preset(option) }
            }
          }.petPanel()
          Text("头像会显示在公开主页、私信和直播间。选择相册照片后，只有点「保存」才会上传裁剪后的头像。")
            .font(.footnote).foregroundStyle(PetPalette.secondary)
        }.padding(.horizontal, 18).padding(.vertical, 12)
          .disabled(importing || saving)
      }
      .onChange(of: photo != nil) { scroll.scrollTo("top", anchor: .top) }
      .onChange(of: problem) { if problem != nil { scroll.scrollTo("top", anchor: .top) } }
    }
    .background(PetPalette.canvas).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
    .navigationTitle("修改头像").navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden().interactiveDismissDisabled(saving)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) {
        Button("取消") { dismiss() }.disabled(saving).accessibilityIdentifier("avatar.cancel")
      }
      ToolbarItem(placement: .confirmationAction) {
        Button(saving ? "保存中…" : "保存") {
          saving = true
          Task { await save() }
        }.disabled(saving || importing || (photo == nil && selected == person.avatar))
          .accessibilityIdentifier("avatar.save")
      }
    }
    .task(id: item) {
      guard let item else { return }
      await load(item)
    }
  }

  private func preset(_ option: AvatarPreset) -> some View {
    let chosen = photo == nil && selected == option.reference
    return Button { choose(option.reference) } label: {
      MemberAvatar(avatar: option.reference, size: 50).padding(3)
        .overlay(Circle().strokeBorder(chosen ? PetPalette.accent : .clear, lineWidth: 2))
        .overlay(alignment: .bottomTrailing) {
          if chosen {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(PetPalette.accent)
              .background(PetPalette.surface, in: Circle())
          }
        }
    }.buttonStyle(.plain).accessibilityLabel(option.name)
      .accessibilityAddTraits(chosen ? .isSelected : [])
      .accessibilityIdentifier("avatar.preset." + option.id)
  }

  private func choose(_ value: String?) {
    selected = value
    photo = nil
    problem = nil
  }

  private func load(_ picker: PhotosPickerItem) async {
    importing = true
    problem = nil
    defer { if item == picker { importing = false; item = nil } }
    do {
      guard let bytes = try await picker.loadTransferable(type: Data.self) else { throw PetService.Issue.api("INPUT") }
      try Task.checkCancellation()
      // ImageIO applies EXIF orientation at thumbnail decode, including mirrored photos.
      let result = await Task.detached(priority: .userInitiated) {
        TrialPosterSource.decode(bytes, maxPixelSize: 1536)
      }.value
      try Task.checkCancellation()
      guard item == picker, let result else { throw PetService.Issue.api("INPUT") }
      crop = AvatarCrop()
      photo = UIImage(cgImage: result)
    } catch {
      if !Task.isCancelled { problem = "无法载入这张照片，请换一张试试。" }
    }
  }

  private func save() async {
    defer { saving = false }
    problem = nil
    do {
      if let photo { try await update(.avatarPhoto(crop.jpeg(photo))) }
      else { try await update(.avatar(selected)) }
      dismiss()
    } catch PetService.Issue.api("INPUT") { problem = "头像格式不支持，请换一张照片。" }
    catch PetService.Issue.api("SLOW_DOWN") { problem = "修改太频繁，请稍后再试。" }
    catch PetService.Issue.api("BUSY") { problem = "账号正在同步，请稍后重试。" }
    catch PetService.Issue.api("SIGN_IN") { problem = "登录已过期，请重新登录。" }
    catch { problem = "头像尚未确认更新，请检查网络后重试。" }
  }
}
