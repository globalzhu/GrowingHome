import SwiftUI
import UIKit

/// Commit a single direction on release. A short flick needs speed in the same direction.
enum PageSwipe {
  case left, right, up, down

  init?(_ pan: UIPanGestureRecognizer) {
    let delta = pan.translation(in: pan.view)
    let velocity = pan.velocity(in: pan.view)
    let horizontal = abs(delta.x) > abs(delta.y)
    let travel = horizontal ? delta.x : delta.y
    let across = horizontal ? delta.y : delta.x
    let speed = horizontal ? velocity.x : velocity.y
    guard abs(travel) > abs(across) * 1.5,
          abs(travel) > 76 || (abs(travel) > 24 && abs(speed) > 640 && speed * travel > 0) else { return nil }
    if horizontal { self = travel > 0 ? .right : .left }
    else { self = travel > 0 ? .down : .up }
  }
}

/// Reject vertical movement before recognition so the enclosing scroll view owns it from the start.
struct HorizontalSwipe: UIGestureRecognizerRepresentable {
  let action: (Bool) -> Void

  func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

  func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
    let pan = UIPanGestureRecognizer()
    pan.maximumNumberOfTouches = 1
    pan.delegate = context.coordinator
    return pan
  }

  func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
    guard pan.state == .ended else { return }
    guard let swipe = PageSwipe(pan), swipe == .left || swipe == .right else { return }
    action(swipe == .right)
  }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
      // Leave text selection and nested horizontal strips (e.g. followed pets) alone.
      var view = touch.view
      while let current = view {
        if current is UITextInput { return false }
        if let scroll = current as? UIScrollView,
           scroll.alwaysBounceHorizontal || scroll.contentSize.width > scroll.bounds.width + 1 { return false }
        if current === gesture.view { break }
        view = current.superview
      }
      return true
    }

    func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
      guard let pan = gesture as? UIPanGestureRecognizer else { return false }
      let speed = pan.velocity(in: pan.view)
      return abs(speed.x) > abs(speed.y) * 1.5
    }

    func gestureRecognizer(
      _ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer
    ) -> Bool {
      guard let scroll = other.view as? UIScrollView else { return false }
      return other === scroll.panGestureRecognizer
    }
  }
}
