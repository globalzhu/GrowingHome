import SwiftUI

/// The feed owns playback and member actions. This page only requests still images and public works.
struct PetWorkProfile: View {
  let entry: PetChannel
  let primary: PetChannel?
  let timeline: PetTimeline
  let catalogueRevision: Int
  let token: String
  let open, busy: Bool
  let back: () -> Void
  let follow, adopt, keeper: (PetChannel) -> Void
  let select: (PetChannel, [PetChannel]) -> Void

  @State private var works: [PetChannel] = []
  @State private var lastViewedID: String?
  @State private var fetchedPet: PetChannel?
  @State private var cursor: String?
  @State private var complete = false
  @State private var loading = false
  @State private var failed = false
  @State private var retry = 0
  @State private var filter = "全部"
  @State private var searching = false
  @State private var query = ""
  @FocusState private var editing: Bool
  @State private var searchTerm = ""
  @State private var searchResults: [PetChannel] = []
  @State private var searchCursor: String?
  @State private var searchLoading = false
  @State private var searchFailed = false
  @State private var searchMore = 0
  private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var remoteSearch: Bool { !complete && !term.isEmpty }

  private var petID: String { entry.petId ?? entry.id }
  private var pet: PetChannel { primary ?? fetchedPet ?? entry }
  private var cover: TrialPage? {
    let first = pet.pages?.first
    if first?.url != nil { return first }
    return works.lazy.compactMap { $0.pages?.first }.first { $0.url != nil } ?? first
  }
  private func contains(_ card: PetChannel) -> Bool { (card.petId ?? card.id) == petID }
  private func kind(_ card: PetChannel) -> String {
    switch card.format { case "album": "图文"; case "live": "直播"; default: "视频" }
  }
  private var matches: [PetChannel] {
    var available = works
    if remoteSearch && searchTerm == term {
      let known = Set(works.map(\.id))
      available.append(contentsOf: searchResults.filter { !known.contains($0.id) })
    }
    return available.filter { card in
      (filter == "全部" || kind(card) == filter) &&
        (term.isEmpty || card.members?.contains { $0.localizedCaseInsensitiveContains(term) } == true ||
          (card.title ?? "").localizedCaseInsensitiveContains(term) ||
          (card.intro ?? "").localizedCaseInsensitiveContains(term))
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Button(action: back) { Image(systemName: "chevron.backward") }
          .accessibilityLabel("返回").accessibilityIdentifier("profile.back")
        Spacer()
        Text("爱宠主页").font(.headline)
        Spacer()
        Button {
          searching.toggle()
          if searching { editing = true } else { query = "" }
        } label: { Image(systemName: searching ? "xmark" : "magnifyingglass") }
          .accessibilityLabel(searching ? "关闭作品搜索" : "搜索主页作品")
          .accessibilityIdentifier("profile.search")
      }.buttonStyle(ProfileToolbarButton()).padding(.horizontal, 8)
      if searching {
        TextField(pet.memberNames == nil ? "搜索作品标题或简介" : "搜索同缸成员、作品标题或简介", text: $query).focused($editing)
          .textFieldStyle(.roundedBorder).submitLabel(.search).padding(.horizontal).padding(.bottom, 8)
          .accessibilityIdentifier("profile.query")
      }
      GeometryReader { viewport in
        ScrollView(.vertical) {
          LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
            VStack(spacing: 0) {
              hero
              details
            }.contentShape(Rectangle()).gesture(swipe())
            Section {
              // Even a single row can scroll up to the toolbar and back to the cover.
              gallery.frame(minHeight: max(0, viewport.size.height - 52), alignment: .topLeading)
                .background { Color.clear.contentShape(Rectangle()).gesture(swipe()) }
            } header: {
              galleryHeader.contentShape(Rectangle()).gesture(swipe())
            }
          }.frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .scrollBounceBehavior(.always, axes: .vertical)
        .scrollDismissesKeyboard(.interactively)
      }
    }
    .background(PetPalette.canvas.ignoresSafeArea()).foregroundStyle(PetPalette.text).tint(PetPalette.accent)
    .task(id: open) {
      guard open, works.isEmpty else { return }
      works = timeline.groups.filter(contains)
      if !works.contains(where: { $0.id == entry.id }) { works.append(entry) }
      if timeline.nextCursor == nil { complete = true }
      else { await loadPage() }
    }
    .onChange(of: catalogueRevision) {
      guard !works.isEmpty else { return }
      let updated = timeline.groups.filter(contains)
      if timeline.nextCursor == nil {
        works = updated
        complete = true
        cursor = nil
      } else {
        works = PetFeedCards.updating(works, with: updated)
      }
      searchResults = PetFeedCards.updating(searchResults, with: updated)
    }
    .task(id: term) {
      searchResults = []
      searchCursor = nil
      searchFailed = false
      searchTerm = term
      guard remoteSearch else { searchLoading = false; return }
      searchLoading = true
      do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
      await searchPage()
    }
    .task(id: searchMore) { if searchMore > 0 && remoteSearch { await searchPage() } }
    .task(id: retry) { if retry > 0 && open { await loadPage() } }
  }

  private var hero: some View {
    ZStack(alignment: .bottomLeading) {
      Rectangle().fill(PetPalette.mediaBackdrop)
        .overlay { ProfilePhoto(page: cover, species: pet.species, decorative: true) }
        .clipped()
      LinearGradient(colors: [.black.opacity(0.06), .black.opacity(0.78)],
                     startPoint: .top, endPoint: .bottom)
      HStack(alignment: .bottom, spacing: 14) {
        Circle().fill(PetPalette.mediaBackdrop)
          .overlay { PetPortrait(card: entry, primary: primary ?? fetchedPet) }
          .clipShape(Circle()).overlay { Circle().strokeBorder(.white, lineWidth: 3) }
          .frame(width: 76, height: 76)
        VStack(alignment: .leading, spacing: 5) {
          Text(pet.displayName).font(.largeTitle.bold())
          Text(pet.speciesSummary).font(.subheadline.weight(.medium))
        }.foregroundStyle(.white)
      }.padding(18)
    }.frame(height: 192).clipped()
  }

  private var details: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 26) {
        metric(works.count, "作品")
        metric(works.reduce(0) { $0 + $1.hearts }, "获赞")
        metric(works.reduce(0) { $0 + ($1.saves ?? 0) }, "被收藏")
      }
      if let names = pet.memberNames {
        Label("同缸成员  " + names, systemImage: "tortoise.fill")
          .font(.subheadline.weight(.semibold)).foregroundStyle(PetPalette.leafInk)
          .padding(.horizontal, 12).padding(.vertical, 8)
          .background(PetPalette.leafWash, in: .rect(cornerRadius: 12))
          .accessibilityIdentifier("profile.members")
      }
      if let intro = (primary ?? fetchedPet)?.intro, !intro.isEmpty {
        Text(intro).font(.subheadline).fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 10) {
        let available = pet.adoptable == true && !pet.isAdopted(by: timeline.me)
        Button { adopt(pet) } label: {
          Label(available ? "免费认养" : pet.adoptionLabel(for: timeline.me),
                systemImage: pet.isAdopted(by: timeline.me) ? "heart.fill" : "heart").lineLimit(2)
        }.accessibilityIdentifier("profile.adoption")
        Button { keeper(pet) } label: { Label("小比兜", systemImage: "sun.max") }
          .accessibilityIdentifier("profile.keeper")
      }.font(.subheadline.weight(.medium)).buttonStyle(.bordered)
      Button { follow(primary ?? entry) } label: {
        Label((primary ?? entry).following ? "已关注" : "关注爱宠", systemImage: (primary ?? entry).following ? "checkmark" : "plus")
          .frame(maxWidth: .infinity)
      }.buttonStyle(PetActionStyle()).disabled(busy).accessibilityIdentifier("profile.follow")
    }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(PetPalette.surface)
  }

  private func metric(_ count: Int, _ label: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(count.formatted() + (complete ? "" : "+")).font(.title3.bold()).monospacedDigit()
      Text(label).font(.caption).foregroundStyle(PetPalette.secondary)
    }.accessibilityElement(children: .combine)
  }

  private func show(_ work: PetChannel, in items: [PetChannel]) {
    editing = false
    lastViewedID = work.id
    select(work, items)
  }

  private func swipe(on tile: PetChannel? = nil) -> HorizontalSwipe {
    HorizontalSwipe { right in
      guard open else { return }
      if right { editing = false; back(); return }
      let items = matches
      let target = tile?.id ?? lastViewedID ?? entry.id
      if let work = items.first(where: { $0.id == target }) ?? items.first {
        show(work, in: items)
      }
    }
  }

  private var galleryHeader: some View {
    HStack {
      Text("作品").font(.headline)
      Spacer()
      Menu {
        Picker("作品类型", selection: $filter) {
          ForEach(["全部", "视频", "图文", "直播"], id: \.self) { Text($0) }
        }
      } label: { Label(filter, systemImage: "line.3.horizontal.decrease") }
        .frame(minHeight: 44).accessibilityIdentifier("profile.filter")
    }.padding(.horizontal, 16).padding(.bottom, 8).background(PetPalette.canvas)
  }

  private var gallery: some View {
    let items = matches
    return VStack(alignment: .leading, spacing: 8) {
      if items.isEmpty && !loading && !searchLoading {
        Text(complete || (remoteSearch && searchCursor == nil && !searchFailed) ? "没有匹配的作品" : "已加载的作品中没有匹配项").font(.subheadline).foregroundStyle(PetPalette.secondary)
          .frame(maxWidth: .infinity).padding()
      }
      LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 2), count: 3), spacing: 2) {
        ForEach(items) { work in
          Button { show(work, in: items) } label: {
            PetWorkTile(work: work, justViewed: work.id == (lastViewedID ?? entry.id))
          }.buttonStyle(.plain).accessibilityLabel(kind(work) + "，" + (work.title ?? pet.displayName))
            .accessibilityIdentifier("profile.work." + work.id)
            .gesture(swipe(on: work))
        }
      }
      if remoteSearch {
        if searchLoading { ProgressView("正在搜索作品").frame(maxWidth: .infinity).padding() }
        else if searchCursor != nil || searchFailed {
          Button(searchFailed ? "搜索失败，点此重试" : "更多搜索结果") { searchMore += 1 }
            .frame(maxWidth: .infinity, minHeight: 44)
        }
      } else if loading { ProgressView("正在加载作品").frame(maxWidth: .infinity).padding() }
      else if !complete {
        Button(failed ? "加载失败，点此重试" : "加载更多作品") { retry += 1 }
          .frame(maxWidth: .infinity, minHeight: 44)
      }
    }.padding(.bottom, 16)
  }

  private func searchPage() async {
    let keyword = term
    searchLoading = true
    defer { if !Task.isCancelled && term == keyword { searchLoading = false } }
    do {
      let page = try await PetService.shared.search(keyword, after: searchCursor, token: token)
      guard !Task.isCancelled, term == keyword else { return }
      var known = Set(searchResults.map(\.id))
      searchResults.append(contentsOf: page.works.filter { contains($0) && known.insert($0.id).inserted })
      searchCursor = page.nextCursor
      searchFailed = false
    } catch { if !Task.isCancelled && term == keyword { searchFailed = true } }
  }

  private func loadPage() async {
    guard !loading, !complete else { return }
    loading = true
    defer { loading = false }
    do {
      let page = try await PetService.shared.search(pet.displayName, after: cursor, token: token)
      try Task.checkCancellation()
      fetchedPet = page.pets.first { $0.id == petID } ?? fetchedPet
      var ids = Set(works.map(\.id))
      works.append(contentsOf: page.works.filter { contains($0) && ids.insert($0.id).inserted })
      cursor = page.nextCursor
      complete = cursor == nil
      failed = false
    } catch { if !Task.isCancelled { failed = true } }
  }
}

private struct ProfileToolbarButton: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.font(.body.weight(.semibold)).frame(width: 44, height: 44)
      .opacity(configuration.isPressed ? 0.6 : 1)
  }
}

struct PetPortrait: View {
  let card: PetChannel
  let primary: PetChannel?

  static func page(_ card: PetChannel, primary: PetChannel?) -> TrialPage? {
    let asset = primary?.pages?.first?.image ?? card.portrait ?? (card.petId == nil ? card.pages?.first?.image : nil)
    guard let asset else { return nil }
    let page = TrialPage(image: asset, text: "")
    return page.url == nil ? nil : page
  }
  var body: some View {
    ProfilePhoto(page: Self.page(card, primary: primary), species: primary?.species ?? card.species)
  }
}

struct ProfilePhoto: View {
  private static let bundledPhotos = [
    "dawn": Bundle.main.url(forResource: "BloomPoster", withExtension: "jpg"),
    "dusk": Bundle.main.url(forResource: "BloomDusk", withExtension: "jpg")
  ].compactMapValues { $0 }
  private var photoURL: URL? { page.flatMap { $0.url ?? Self.bundledPhotos[$0.image] } }
  let page: TrialPage?
  let species: String
  var decorative = false
  @State private var loaded: (url: URL, image: UIImage)?
  private var image: UIImage? {
    guard let url = photoURL else { return nil }
    return loaded?.url == url ? loaded?.image : TrialPoster.cachedThumbnail(url)
  }
  var body: some View {
    GeometryReader { box in
      Group {
        if let image {
          Image(uiImage: image).resizable().scaledToFill()
        } else {
          ZStack {
            LinearGradient(colors: [PetPalette.ember, PetPalette.mediaBackdrop],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            if !decorative {
              Image(systemName: species.contains("鱼") ? "fish.fill" : species.contains("龟") ? "tortoise.fill" : "pawprint.fill")
                .font(.title).foregroundStyle(PetPalette.sun)
            }
          }
        }
      }.frame(width: box.size.width, height: box.size.height).clipped()
    }.accessibilityHidden(true)
    .task(id: photoURL) {
      guard let page, let url = photoURL else { loaded = nil; return }
      guard loaded?.url != url else { return }
      if loaded != nil { loaded = nil }
      let result = await TrialPoster.thumbnail(page, url: url)
      if !Task.isCancelled { loaded = result.map { (url, $0) } }
    }
  }
}

struct PetWorkTile: View {
  let work: PetChannel
  var justViewed = false
  var body: some View {
    Rectangle().fill(PetPalette.mediaBackdrop).aspectRatio(0.74, contentMode: .fit)
      .overlay { ProfilePhoto(page: work.pages?.first, species: work.species) }
      .overlay { LinearGradient(colors: [.clear, .clear, .black.opacity(0.86)],
                                startPoint: .top, endPoint: .bottom) }
      .overlay(alignment: .topLeading) {
        Text(work.format == "album" ? "图文" : work.format == "live" ? "直播" : "视频").font(.caption2.bold()).padding(.horizontal, 6).padding(.vertical, 3)
          .background(.black.opacity(0.66), in: Capsule()).padding(6)
      }
      .overlay(alignment: .bottomLeading) {
        VStack(alignment: .leading, spacing: 3) {
          Text(work.title ?? work.displayName).font(.caption.bold()).lineLimit(2)
          HStack(spacing: 4) {
            Label(work.hearts.formatted(), systemImage: "heart")
            if justViewed { Text("刚刚看过") }
          }.font(.caption2)
        }.padding(6)
      }.foregroundStyle(.white).clipped().contentShape(Rectangle())
  }

}
