import UIKit

/// Lock-protected, Sendable snapshot of an `ImageFrame?` shared between `@MainActor` writers and synchronous readers.
final class ImageFrameBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: ImageFrame?

  func get() -> ImageFrame? {
    lock.lock(); defer { lock.unlock() }
    return value
  }

  /// Stores `next` and returns true when it differs from the previous snapshot.
  @discardableResult
  func set(_ next: ImageFrame?) -> Bool {
    lock.lock(); defer { lock.unlock() }
    let changed: Bool
    switch (value, next) {
    case (nil, nil): changed = false
    case let (a?, b?): changed = a.x != b.x || a.y != b.y || a.width != b.width || a.height != b.height
    default: changed = true
    }
    if changed { value = next }
    return changed
  }
}

/// Shows a contain-fitted upright image that pinches and pans up to `maxZoom`; a double
/// tap zooms to `doubleTapZoom` around the tapped point, or back to the fit. The pan
/// stops at the image's edges. A new image can fade in over the shown one. A long press
/// is reported, not acted on, and so is a double tap; `onTransform` and `onSettle` tell
/// when the image moves and when it comes to rest. Main only.
@MainActor
final class ImageViewerView: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
  static let maxZoom: CGFloat = 5
  static let doubleTapZoom: CGFloat = 2.5
  private static let fadeDuration: TimeInterval = 0.18

  /// Called when `zoomScale` changes, by a gesture, an animation or a reset.
  var onZoom: ((CGFloat) -> Void)?
  /// Called on a long press at a point in this view.
  var onLongPress: ((CGPoint) -> Void)?
  /// Called on a single tap, in normalized 0..1 view coordinates.
  var onTap: ((Double, Double) -> Void)?
  /// Whether a point in this view hits a detected word; touches on words drag-select instead of panning.
  var isPointOnWord: ((CGPoint) -> Bool)?
  /// Continuous word drag-selection events in normalized 0..1 view coordinates.
  var onLongPressDrag: ((LongPressDragPhase, Double, Double) -> Void)?
  /// Called before vertical panning; returns remaining delta after restoring any displaced reading box.
  var onBeforePan: ((CGFloat) -> CGFloat)?
  /// Called on vertical drag when the scroll view is at its top or bottom edge; receives delta in points.
  var onEdgeDrag: ((CGFloat) -> Void)?
  /// Called on a double tap, before its zoom starts.
  var onDoubleTap: (() -> Void)?
  /// Called when the zoom or pan changes, by a gesture, an animation or a reset.
  var onTransform: (() -> Void)?
  /// Called when the image comes to rest after moving: its drag, deceleration, zoom or
  /// animation ends; and when its pixels or the fit change while at rest.
  var onSettle: (() -> Void)?
  /// Called when the view joins or leaves a window, as when a pager moves its page.
  var onAttach: (() -> Void)?
  var onDetach: (() -> Void)?
  /// Called when the app's UI is hidden or shown again.
  var onHidden: (() -> Void)?
  var onVisible: (() -> Void)?

  let scrollView = UIScrollView()
  let imageView = UIImageView()
  /// The previous image under a fade, kept where it was drawn.
  private var underneath: UIImageView?
  private var reportedScale: CGFloat = 1
  /// The fit size the image view was laid out for.
  private var fitSize = CGSize.zero
  /// Relayout passes through the fit; that is not a zoom change.
  private var layingOut = false
  /// The image moved, or its pixels changed, since it last settled.
  private var unsettled = false
  /// A `moveTo` animation runs.
  private var moving = false
  /// A long-press drag selection owns this touch until lift or cancel.
  private var longPressDragging = false
  private var wordDragPan: UIPanGestureRecognizer?
  private var lastPanY: CGFloat = 0
  private var lastOffsetY: CGFloat = 0
  private let frameBox = ImageFrameBox()
  private let readingBoxLayer = CAShapeLayer()
  private var readingBox: TextRegion?
  private var readingBoxRadius: CGFloat = 8
  /// Called on the main thread whenever `currentImageFrame()` changes.
  var onImageFrame: ((ImageFrame?) -> Void)?

  /// Thread-safe snapshot of where the image is currently drawn inside this view, in points.
  nonisolated func currentImageFrame() -> ImageFrame? {
    frameBox.get()
  }

  var image: CGImage? { imageView.image?.cgImage }
  var zoomScale: CGFloat { scrollView.zoomScale }
  /// Whether the image is scaled past the fit.
  var isZoomed: Bool { scrollView.zoomScale > 1 }
  var isFading: Bool { underneath != nil }
  /// Whether anything still moves the image: a drag, deceleration, zoom or animation.
  var isMoving: Bool {
    moving || scrollView.isDragging || scrollView.isDecelerating || scrollView.isZooming
      || scrollView.isZoomBouncing
  }
  /// Where the image is drawn, in this view's points.
  var shownRect: CGRect { imageView.convert(imageView.bounds, to: self) }

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    scrollView.delegate = self
    scrollView.minimumZoomScale = 1
    scrollView.maximumZoomScale = Self.maxZoom
    scrollView.bounces = false
    scrollView.bouncesZoom = false
    scrollView.showsVerticalScrollIndicator = false
    scrollView.showsHorizontalScrollIndicator = false
    scrollView.contentInsetAdjustmentBehavior = .never
    scrollView.frame = bounds
    scrollView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(scrollView)
    scrollView.addSubview(imageView)
    readingBoxLayer.fillColor = nil
    readingBoxLayer.strokeColor = UIColor(white: 1, alpha: 0.9).cgColor
    readingBoxLayer.lineWidth = 2
    readingBoxLayer.isHidden = true
    layer.addSublayer(readingBoxLayer)
    let singleTap = UITapGestureRecognizer(target: self, action: #selector(singleTapped(_:)))
    singleTap.numberOfTapsRequired = 1
    scrollView.addGestureRecognizer(singleTap)
    let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
    doubleTap.numberOfTapsRequired = 2
    scrollView.addGestureRecognizer(doubleTap)
    let longPress = UILongPressGestureRecognizer(target: self, action: #selector(longPressed(_:)))
    scrollView.addGestureRecognizer(longPress)
    let wordDrag = UIPanGestureRecognizer(target: self, action: #selector(wordDragChanged(_:)))
    wordDrag.maximumNumberOfTouches = 1
    wordDrag.delegate = self
    scrollView.addGestureRecognizer(wordDrag)
    scrollView.panGestureRecognizer.require(toFail: wordDrag)
    wordDragPan = wordDrag
    scrollView.panGestureRecognizer.addTarget(self, action: #selector(panChanged(_:)))
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(appHidden), name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(appVisible), name: UIApplication.willEnterForegroundNotification, object: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  /// Replaces the shown image in place, keeping the zoom; for the same picture.
  func replace(_ next: CGImage) {
    imageView.image = UIImage(cgImage: next)
    relayout()
    pixelsChanged()
  }

  /// Fits the whole image in the view again.
  func resetZoom(animated: Bool = false) {
    scrollView.setZoomScale(1, animated: animated)
    zoomUpdated()
  }

  /// Clears the image, with any fade under it, back at the fit.
  func clearImage() {
    endFade()
    imageView.image = nil
    resetZoom()
    relayout()
    pixelsChanged()
  }

  /// Shows `next` at the fit, fading it in over the shown image, which stays where it is
  /// drawn now until the fade ends. A detached view swaps at once.
  func fadeIn(_ next: CGImage, finished: @escaping () -> Void = {}) {
    endFade()
    let previous = imageView.image
    var under: UIImageView?
    if let previous, previous.cgImage !== next, window != nil, !bounds.isEmpty {
      let view = UIImageView(image: previous)
      view.frame = imageView.convert(imageView.bounds, to: self)
      insertSubview(view, belowSubview: scrollView)
      under = view
    }
    underneath = under
    imageView.image = UIImage(cgImage: next)
    resetZoom()
    relayout()
    pixelsChanged()
    guard let under else { return finished() }
    imageView.alpha = 0
    // Also runs, unfinished, when a clear or a newer fade ends this one.
    UIView.animate(withDuration: Self.fadeDuration, animations: { self.imageView.alpha = 1 }) { [weak self] _ in
      under.removeFromSuperview()
      if self?.underneath === under { self?.underneath = nil }
      finished()
    }
  }

  private func endFade() {
    imageView.layer.removeAllAnimations()
    imageView.alpha = 1
    underneath?.removeFromSuperview()
    underneath = nil
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    relayout()
    updateReadingBoxLayer(animated: false)
  }

  /// Updates the native reading-box outline stroke width and corner radius, in points.
  func setReadingBoxStyle(strokeWidth: CGFloat, radius: CGFloat) {
    let nextStroke = max(0, strokeWidth)
    let nextRadius = max(0, radius)
    if readingBoxLayer.lineWidth == nextStroke && readingBoxRadius == nextRadius { return }
    readingBoxLayer.lineWidth = nextStroke
    readingBoxRadius = nextRadius
    updateReadingBoxLayer(animated: false)
  }

  /// Sets the native reading-box outline in normalized 0..1 view coordinates and color; nil hides it.
  func setReadingBox(_ next: TextRegion?, color: UIColor? = nil, animated: Bool = false) {
    let wasVisible = readingBox != nil
    readingBox = next
    if let color {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      readingBoxLayer.strokeColor = color.cgColor
      CATransaction.commit()
    }
    updateReadingBoxLayer(animated: animated && wasVisible && next != nil)
  }

  private func updateReadingBoxLayer(animated: Bool) {
    readingBoxLayer.frame = bounds
    guard let box = readingBox, bounds.width > 0, bounds.height > 0, readingBoxLayer.lineWidth > 0 else {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      readingBoxLayer.removeAnimation(forKey: "path")
      readingBoxLayer.isHidden = true
      CATransaction.commit()
      return
    }
    let inset = readingBoxLayer.lineWidth / 2
    let rect = CGRect(
      x: CGFloat(box.x) * bounds.width + inset,
      y: CGFloat(box.y) * bounds.height + inset,
      width: max(0, CGFloat(box.width) * bounds.width - readingBoxLayer.lineWidth),
      height: max(0, CGFloat(box.height) * bounds.height - readingBoxLayer.lineWidth),
    )
    let nextPath = UIBezierPath(roundedRect: rect, cornerRadius: readingBoxRadius).cgPath
    if animated, let previousPath = readingBoxLayer.presentation()?.path ?? readingBoxLayer.path {
      let anim = CABasicAnimation(keyPath: "path")
      anim.fromValue = previousPath
      anim.toValue = nextPath
      anim.duration = 0.22
      anim.timingFunction = CAMediaTimingFunction(name: .easeOut)
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      readingBoxLayer.isHidden = false
      readingBoxLayer.path = nextPath
      CATransaction.commit()
      readingBoxLayer.add(anim, forKey: "path")
    } else {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      readingBoxLayer.removeAnimation(forKey: "path")
      readingBoxLayer.isHidden = false
      readingBoxLayer.path = nextPath
      CATransaction.commit()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      endFade()
      onDetach?()
    } else {
      onAttach?()
    }
  }

  /// Lays the image view out at the fit, keeping the zoom, which the scroll view clamps.
  private func relayout() {
    let fit = Self.fitSize(of: imageView.image?.size ?? .zero, in: bounds.size)
    if fit != fitSize {
      fitSize = fit
      let zoom = scrollView.zoomScale
      layingOut = true
      scrollView.zoomScale = 1
      imageView.frame = CGRect(origin: .zero, size: fit)
      scrollView.contentSize = fit
      scrollView.zoomScale = fit == .zero ? 1 : zoom
      layingOut = false
      unsettled = true
    }
    center()
    updateImageFrame()
    zoomUpdated()
    settle()
  }

  private func updateImageFrame() {
    let next: ImageFrame?
    if imageView.image == nil || bounds.width <= 0 || bounds.height <= 0 || shownRect.isEmpty {
      next = nil
    } else {
      let r = shownRect
      next = ImageFrame(x: Double(r.minX), y: Double(r.minY), width: Double(r.width), height: Double(r.height))
    }
    if frameBox.set(next) { onImageFrame?(next) }
  }

  static func fitSize(of image: CGSize, in view: CGSize) -> CGSize {
    guard image.width > 0, image.height > 0, view.width > 0, view.height > 0 else { return .zero }
    let scale = min(view.width / image.width, view.height / image.height)
    return CGSize(width: image.width * scale, height: image.height * scale)
  }

  /// Centers the image along the axes it does not fill.
  private func center() {
    let content = scrollView.contentSize
    let size = scrollView.bounds.size
    let x = max(0, (size.width - content.width) / 2)
    let y = max(0, (size.height - content.height) / 2)
    scrollView.contentInset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
  }

  private func clampedOffset(_ offset: CGPoint, for inset: UIEdgeInsets) -> CGPoint {
    let content = scrollView.contentSize
    let size = scrollView.bounds.size
    let minX = -inset.left
    let maxX = max(minX, content.width - size.width + inset.right)
    let minY = -inset.top
    let maxY = max(minY, content.height - size.height + inset.bottom)
    return CGPoint(x: min(max(offset.x, minX), maxX), y: min(max(offset.y, minY), maxY))
  }

  @objc private func panChanged(_ gesture: UIPanGestureRecognizer) {
    let y = gesture.translation(in: self).y
    switch gesture.state {
    case .began:
      lastPanY = y
      lastOffsetY = scrollView.contentOffset.y
    case .changed:
      let dy = y - lastPanY
      let remainingDy = onBeforePan?(dy) ?? dy
      if abs(dy - remainingDy) > 0.01 {
        scrollView.contentOffset.y = clampedOffset(
          CGPoint(x: scrollView.contentOffset.x, y: lastOffsetY - remainingDy),
          for: scrollView.contentInset,
        ).y
      }
      let offsetDelta = scrollView.contentOffset.y - lastOffsetY
      lastPanY = y
      lastOffsetY = scrollView.contentOffset.y
      // Unconsumed vertical finger motion when scrollView is pinned at top/bottom edge.
      let unconsumed = remainingDy + offsetDelta
      if abs(unconsumed) > 0.5 {
        onEdgeDrag?(unconsumed)
      }
    case .ended, .cancelled, .failed:
      settleSoon()
    default: break
    }
  }

  func markUnsettled() {
    unsettled = true
  }

  private func zoomUpdated() {
    let scale = scrollView.zoomScale
    guard scale != reportedScale else { return }
    reportedScale = scale
    onZoom?(scale)
  }

  /// The visible rect, in the image view's fit coordinates, that zooms to `zoom` while
  /// keeping the image point under `location` (in this view) in place; UIKit clamps it.
  func zoomRect(around location: CGPoint, zoom: CGFloat) -> CGRect {
    let point = convert(location, to: imageView)
    return CGRect(x: point.x - location.x / zoom, y: point.y - location.y / zoom,
                  width: bounds.width / zoom, height: bounds.height / zoom)
  }

  /// A double tap: back to the fit when zoomed in, otherwise `doubleTapZoom` around `location`.
  func toggleZoom(at location: CGPoint, animated: Bool = true) {
    guard imageView.image != nil else { return }
    if scrollView.zoomScale > 1.01 {
      scrollView.setZoomScale(1, animated: animated)
    } else {
      scrollView.zoom(to: zoomRect(around: location, zoom: Self.doubleTapZoom), animated: animated)
    }
  }

  @objc private func singleTapped(_ gesture: UITapGestureRecognizer) {
    guard bounds.width > 0, bounds.height > 0 else { return }
    let p = gesture.location(in: self)
    onTap?(Double(p.x / bounds.width), Double(p.y / bounds.height))
  }

  @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
    onDoubleTap?()
    toggleZoom(at: gesture.location(in: self))
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if gestureRecognizer === wordDragPan, let pan = gestureRecognizer as? UIPanGestureRecognizer {
      let p = pan.location(in: self)
      let t = pan.translation(in: self)
      return isPointOnWord?(CGPoint(x: p.x - t.x, y: p.y - t.y)) == true
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }

  @objc private func wordDragChanged(_ gesture: UIPanGestureRecognizer) {
    guard bounds.width > 0, bounds.height > 0 else { return }
    let location = gesture.location(in: self)
    let nx = Double(location.x / bounds.width)
    let ny = Double(location.y / bounds.height)
    switch gesture.state {
    case .began:
      let t = gesture.translation(in: self)
      let startX = Double((location.x - t.x) / bounds.width)
      let startY = Double((location.y - t.y) / bounds.height)
      onLongPressDrag?(.start, startX, startY)
      onLongPressDrag?(.move, nx, ny)
    case .changed:
      onLongPressDrag?(.move, nx, ny)
    case .ended:
      onLongPressDrag?(.end, nx, ny)
    case .cancelled, .failed:
      onLongPressDrag?(.cancel, nx, ny)
    default: break
    }
  }

  @objc private func longPressed(_ gesture: UILongPressGestureRecognizer) {
    let location = gesture.location(in: self)
    switch gesture.state {
    case .began:
      if isPointOnWord?(location) == true, bounds.width > 0, bounds.height > 0 {
        longPressDragging = true
        scrollView.panGestureRecognizer.isEnabled = false
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        onLongPressDrag?(.start, Double(location.x / bounds.width), Double(location.y / bounds.height))
      } else {
        onLongPress?(location)
      }
    case .changed:
      guard longPressDragging, bounds.width > 0, bounds.height > 0 else { return }
      onLongPressDrag?(.move, Double(location.x / bounds.width), Double(location.y / bounds.height))
    case .ended:
      guard longPressDragging else { return }
      longPressDragging = false
      scrollView.panGestureRecognizer.isEnabled = true
      if bounds.width > 0, bounds.height > 0 {
        onLongPressDrag?(.end, Double(location.x / bounds.width), Double(location.y / bounds.height))
      }
    case .cancelled, .failed:
      guard longPressDragging else { return }
      longPressDragging = false
      scrollView.panGestureRecognizer.isEnabled = true
      if bounds.width > 0, bounds.height > 0 {
        onLongPressDrag?(.cancel, Double(location.x / bounds.width), Double(location.y / bounds.height))
      }
    default: break
    }
  }

  /// Animates to `zoom`, moving the image point under `location` to `target`, both in this
  /// view, as far as the image's edges allow; returns where `location`'s Y lands in view points.
  @discardableResult
  func moveTo(_ location: CGPoint, _ target: CGPoint, zoom: CGFloat) -> CGFloat {
    guard imageView.image != nil, !bounds.isEmpty else { return target.y }
    let point = convert(location, to: imageView)
    let scale = min(max(zoom, scrollView.minimumZoomScale), scrollView.maximumZoomScale)
    let scaledContent = CGSize(width: fitSize.width * scale, height: fitSize.height * scale)
    let insetX = max(0, (bounds.width - scaledContent.width) / 2)
    let insetY = max(0, (bounds.height - scaledContent.height) / 2)
    let minY = -insetY
    let maxY = max(minY, scaledContent.height - bounds.height + insetY)
    let clampedY = min(max(point.y * scale - target.y, minY), maxY)
    let landY = point.y * scale - clampedY
    moving = true
    UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
      self.scrollView.zoomScale = scale
      self.center()
      let desired = CGPoint(x: point.x * scale - target.x, y: point.y * scale - target.y)
      self.scrollView.contentOffset = self.clampedOffset(desired, for: self.scrollView.contentInset)
    } completion: { _ in
      self.moving = false
      self.unsettled = true
      self.settle()
    }
    return landY
  }

  /// Smoothly pans and zooms so `region` (normalized 0..1 page coordinates) is centered in the view.
  func focusRegion(_ region: TextRegion) {
    guard imageView.image != nil, !bounds.isEmpty, fitSize.width > 0, fitSize.height > 0 else { return }
    let normX = min(max(region.x + region.width / 2, 0), 1)
    let normY = min(max(region.y + region.height / 2, 0), 1)
    let point = CGPoint(x: normX * fitSize.width, y: normY * fitSize.height)
    let dest = CGPoint(x: bounds.width / 2, y: bounds.height / 2)
    let scale = min(max(max(zoomScale, Self.doubleTapZoom), scrollView.minimumZoomScale), scrollView.maximumZoomScale)
    moving = true
    UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
      self.scrollView.zoomScale = scale
      self.center()
      let desired = CGPoint(x: point.x * scale - dest.x, y: point.y * scale - dest.y)
      self.scrollView.contentOffset = self.clampedOffset(desired, for: self.scrollView.contentInset)
    } completion: { _ in
      self.moving = false
      self.unsettled = true
      self.settle()
    }
  }

  private func transformed() {
    updateImageFrame()
    unsettled = true
    onTransform?()
  }

  /// New pixels: whatever was read from the image is stale once it rests.
  private func pixelsChanged() {
    unsettled = true
    settle()
  }

  /// Reports `onSettle` once nothing moves the image.
  private func settle() {
    guard unsettled, !isMoving else { return }
    unsettled = false
    onSettle?()
  }

  @objc private func appHidden() { onHidden?() }

  @objc private func appVisible() { onVisible?() }

  // MARK: UIScrollViewDelegate

  func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

  func scrollViewDidZoom(_ scrollView: UIScrollView) {
    guard !layingOut else { return }
    center()
    zoomUpdated()
    transformed()
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard !layingOut, scrollView.isTracking || scrollView.isDecelerating || moving else { return }
    transformed()
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { settleSoon() }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { settleSoon() }

  func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) { settleSoon() }

  func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) { settleSoon() }

  /// Settles on the next turn of the run loop, once UIKit has cleared its dragging and zooming flags.
  private func settleSoon() {
    DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.settle() } }
  }
}
