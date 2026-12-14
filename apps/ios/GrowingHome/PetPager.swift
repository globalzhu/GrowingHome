import SwiftUI
import os

private let pagingLog = OSLog(subsystem: "org.growinghome.trial", category: "PointsOfInterest")

// UICollectionView keeps the native pan recognizer and only hosts on-screen cards.
// Feed snapping begins at the actual release offset, independent of list deceleration.
struct PetPager<Content: View>: UIViewControllerRepresentable {
  let ids: [String]
  let selected: String?
  let revision: Int
  let visible: Bool
  let refresh: () async -> Void
  let select: (String) -> Void
  @ViewBuilder let page: (Int) -> Content

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  final class Layout: UICollectionViewFlowLayout {
    override func prepare() {
      if let size = collectionView?.bounds.size, size.width > 0 && size.height > 0 && itemSize != size {
        itemSize = size
      }
      super.prepare()
    }
    override func shouldInvalidateLayout(forBoundsChange bounds: CGRect) -> Bool {
      bounds.size != collectionView?.bounds.size
    }
  }

  final class Controller: UICollectionViewController {
    var didLayout: (() -> Void)?
    override func viewDidLayoutSubviews() {
      super.viewDidLayoutSubviews()
      didLayout?()
    }
    override func viewDidAppear(_ animated: Bool) {
      super.viewDidAppear(animated)
      didLayout?()
    }
  }

  func makeUIViewController(context: Context) -> UICollectionViewController {
    let layout = Layout()
    layout.minimumLineSpacing = 0
    layout.minimumInteritemSpacing = 0
    let owner = Controller(collectionViewLayout: layout)
    let list = owner.collectionView!
    context.coordinator.owner = owner
    list.accessibilityIdentifier = "pet.feed.pager"
    list.backgroundColor = .black
    list.contentInsetAdjustmentBehavior = .never
    list.alwaysBounceVertical = true
    list.showsVerticalScrollIndicator = false
    list.scrollsToTop = false
    list.decelerationRate = .fast
    list.register(PetPageCell.self, forCellWithReuseIdentifier: "pet")
    list.dataSource = context.coordinator
    list.delegate = context.coordinator
    let refreshControl = UIRefreshControl()
    refreshControl.addTarget(context.coordinator, action: #selector(Coordinator.reloadFeed), for: .valueChanged)
    list.refreshControl = refreshControl
    context.coordinator.list = list
    owner.didLayout = { [weak coordinator = context.coordinator] in coordinator?.positionIfReady() }
    return owner
  }
  func updateUIViewController(_ owner: UICollectionViewController, context: Context) {
    if visible { context.coordinator.update(self) }
    else { context.coordinator.stop() }
  }
  static func dismantleUIViewController(_ owner: UICollectionViewController, coordinator: Coordinator) {
    coordinator.stop()
    owner.collectionView.delegate = nil
    owner.collectionView.dataSource = nil
  }

  @MainActor final class Coordinator: NSObject, UICollectionViewDelegate, UICollectionViewDataSource {
    var model: PetPager
    weak var owner: UIViewController?
    weak var list: UICollectionView?
    private var generation = 0
    private var draggingFrom = 0
    private var destination: Int?
    private var from: CGFloat = 0
    private var previousFrame: CFTimeInterval?
    private var elapsed: CFTimeInterval = 0
    private var duration: CFTimeInterval = 0
    private var initialSlope: CGFloat = 0
    private var link: CADisplayLink?
    private var interval: OSSignpostID?
    private var lastReported: String?
    private var positioned = false
    private var pendingPosition: String?
    private var positionedSize: CGSize = .zero
    init(_ model: PetPager) { self.model = model }

    func update(_ next: PetPager) {
      guard let list else { return }
      let previousCount = model.ids.count
      let idsChanged = model.ids != next.ids
      let appended = positioned && previousCount > 0 && next.ids.count > previousCount
        && next.ids.starts(with: model.ids)
      let jump = (idsChanged && !appended) || !positioned || model.revision != next.revision
      let externalSelection = model.selected != next.selected && next.selected != lastReported
      generation &+= 1
      model = next
      if jump || externalSelection { stop(); pendingPosition = next.selected }
      if appended {
        UIView.performWithoutAnimation {
          list.insertItems(at: (previousCount..<next.ids.count).map { IndexPath(item: $0, section: 0) })
        }
      } else if idsChanged { list.reloadData() }
      if jump || externalSelection {
        list.layoutIfNeeded()
        positionIfReady()
      }
      for cell in list.visibleCells {
        if let index = list.indexPath(for: cell)?.item { configure(cell, index) }
      }
    }
    func positionIfReady() {
      guard let list, list.window != nil, list.bounds.height > 0 else { return }
      if positioned, pendingPosition == nil, positionedSize != list.bounds.size,
         !list.isTracking, destination == nil { pendingPosition = model.selected }
      guard let id = pendingPosition, let index = model.ids.firstIndex(of: id), list.numberOfSections > 0,
            index < list.numberOfItems(inSection: 0),
            let frame = list.layoutAttributesForItem(at: IndexPath(item: index, section: 0))?.frame,
            abs(frame.height - list.bounds.height) < 1, frame.maxY <= list.contentSize.height + 1 else { return }
      // UIKit can create the controller with placeholder bounds before laying out the new screen.
      // Resolve the requested work against the final item frame when the collection is attached.
      pendingPosition = nil
      if abs(list.contentOffset.y - frame.minY) > 0.5 {
        list.setContentOffset(CGPoint(x: 0, y: frame.minY), animated: false)
      }
      positioned = true
      positionedSize = list.bounds.size
      lastReported = id
    }
    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int { model.ids.count }
    func collectionView(_ collectionView: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
      let cell = collectionView.dequeueReusableCell(withReuseIdentifier: "pet", for: path)
      configure(cell, path.item)
      return cell
    }
    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell,
                        forItemAt indexPath: IndexPath) {
      // UIKit may have prefetched the cell while another card was selected.
      configure(cell, indexPath.item)
    }
    private func configure(_ cell: UICollectionViewCell, _ index: Int) {
      guard let owner, let cell = cell as? PetPageCell, model.ids.indices.contains(index) else { return }
      let id = model.ids[index]
      // reloadData/layout, willDisplay and the visible-cell pass may all run
      // in one update. Build the SwiftUI hierarchy only once for that model.
      if cell.generation == generation, cell.card == id { return }
      cell.generation = generation
      cell.card = id
      cell.show(AnyView(model.page(index).id(id).foregroundStyle(.white).tint(.white)
        .environment(\.colorScheme, .dark)), in: owner)
    }
    @objc func reloadFeed() {
      Task {
        await model.refresh()
        list?.refreshControl?.endRefreshing()
      }
    }
    func stop() {
      if let interval {
        os_signpost(.end, log: pagingLog, name: "FeedPageSnap", signpostID: interval)
        self.interval = nil
      }
      link?.invalidate()
      link = nil
      destination = nil
    }
    private func nearest(_ list: UIScrollView) -> Int {
      min(max(0, Int((list.contentOffset.y / max(1, list.bounds.height)).rounded())), max(0, model.ids.count - 1))
    }
    func scrollViewWillBeginDragging(_ scroll: UIScrollView) {
      stop()
      draggingFrom = nearest(scroll)
      positioned = true
    }
    func scrollViewWillEndDragging(_ scroll: UIScrollView, withVelocity velocity: CGPoint,
                                   targetContentOffset: UnsafeMutablePointer<CGPoint>) {
      guard !model.ids.isEmpty, scroll.bounds.height > 0 else { return }
      let offset = scroll.contentOffset.y
      // Let the native refresh control and edge bounce finish their own gestures.
      if offset < 0 || offset > CGFloat(model.ids.count - 1) * scroll.bounds.height { return }
      let travel = offset / scroll.bounds.height - CGFloat(draggingFrom)
      let step: Int
      if abs(velocity.y) >= 0.45 {
        step = velocity.y > 0 ? 1 : -1
      } else if abs(travel) >= 0.21 {
        step = travel > 0 ? 1 : -1
      } else {
        step = 0
      }
      let next = min(max(0, draggingFrom + step), model.ids.count - 1)
      destination = next
      let distance = CGFloat(next) * scroll.bounds.height - offset
      let pagesRemaining = min(1, abs(distance) / scroll.bounds.height)
      duration = next == draggingFrom ? 0.16 + 0.10 * pagesRemaining : 0.28 + 0.09 * pagesRemaining
      // Match the pan's release speed without letting a quick flick consume most of
      // the transition in its first frame. A held drag starts the snap at rest.
      initialSlope = !UIAccessibility.isReduceMotionEnabled && abs(distance) > 1 ? min(1.25, max(0, velocity.y * 1000 * duration / distance)) : 0
      targetContentOffset.pointee = scroll.contentOffset
    }
    func scrollViewDidEndDragging(_ scroll: UIScrollView, willDecelerate decelerate: Bool) {
      guard destination != nil else { return }
      from = scroll.contentOffset.y
      // Cancel UIKit's inertial movement before starting the page transition.
      scroll.setContentOffset(scroll.contentOffset, animated: false)
      previousFrame = nil
      elapsed = 0
      let id = OSSignpostID(log: pagingLog)
      interval = id
      os_signpost(.begin, log: pagingLog, name: "FeedPageSnap", signpostID: id)
      let timer = CADisplayLink(target: self, selector: #selector(advance))
      link = timer
      timer.add(to: .main, forMode: .common)
    }
    @objc private func advance(_ timer: CADisplayLink) {
      guard let list, let destination, model.ids.indices.contains(destination) else { stop(); return }
      // Account for presented frames. If card creation delays a tick, keep the
      // intervening movement visible instead of jumping to its wall-clock position.
      let timestamp = timer.targetTimestamp
      let delta = timestamp - (previousFrame ?? timer.timestamp)
      previousFrame = timestamp
      elapsed += min(1.0 / 30.0, max(0, delta))
      let progress = min(1, elapsed / duration)
      let target = CGFloat(destination) * list.bounds.height
      let remaining = CGFloat(1 - progress)
      let t = CGFloat(progress)
      let fraction = t * t * (3 - 2 * t) + initialSlope * t * remaining * remaining
      let offset = from + (target - from) * fraction
      list.setContentOffset(CGPoint(x: 0, y: offset), animated: false)
      if abs(target - offset) <= list.bounds.height * 0.15 { report(destination) }
      if progress >= 1 { stop() }
    }
    func scrollViewDidEndDecelerating(_ scroll: UIScrollView) {
      if destination == nil { report(nearest(scroll)) }
    }
    private func report(_ index: Int) {
      guard model.ids.indices.contains(index) else { return }
      let id = model.ids[index]
      if lastReported != id {
        lastReported = id
        model.select(id)
      }
    }
  }
}

private final class PetPageCell: UICollectionViewCell {
  var generation = -1
  var card: String?
  private var host: UIHostingController<AnyView>?

  func show(_ page: AnyView, in owner: UIViewController) {
    if let host {
      host.rootView = page
      return
    }
    let host = UIHostingController(rootView: page)
    host.safeAreaRegions = []
    host.view.backgroundColor = UIColor(white: 0.065, alpha: 1)
    owner.addChild(host)
    host.view.frame = contentView.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    contentView.addSubview(host.view)
    host.didMove(toParent: owner)
    self.host = host
  }
}
