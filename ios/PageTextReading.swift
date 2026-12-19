import UIKit

/// Reads the text of `image`'s page under a box, the region, with Vision. A long press
/// starts it: the image zooms to `ImageViewerView.doubleTapZoom`, or keeps its zoom,
/// bringing the pressed point to the box's centre. `start()` reads in place. A read covers
/// the box and a margin around it, so a pan or pinch that comes to rest reads again only
/// when the box shows pixels the last read did not cover; otherwise the same words are
/// placed anew. New pixels, as the full image replacing the thumbnail, are read again. A
/// double tap stops it. It reads with the options' Vision settings; every change goes to
/// `report`, and settings Vision cannot meet go to `failed` each time reading starts. Main
/// only, reads on a shared queue.
@MainActor
final class PageTextReading {
  /// Smallest crop side worth reading, in pixels.
  private static let minSide = 16
  /// How far a read reaches past the box on each side, as a fraction of the box's height.
  private static let margin: CGFloat = 0.5
  /// One queue for every page's reads; a read is short and only the newest matters.
  private static let queue = DispatchQueue(label: "document-scanner.page-text", qos: .userInitiated)

  private static let defaultBoxColor: UInt32 = 0xE6FFFFFF
  private static let defaultBoxStroke: CGFloat = 2
  private static let defaultBoxRadius: CGFloat = 8
  private static let wordHitSlop: Double = 0.015

  private let image: ImageViewerView
  private let report: (PageTextStatus, TextCapture?, TextRegion?) -> Void
  private let failed: (ScannerFailure) -> Void
  private var region: TextRegion?
  private var activeBox: TextRegion?
  private var boxStyle: PageTextBoxStyle?
  private var longPress = true
  private var includeCharacters = false
  /// The options' iOS settings, and what they resolved to once reading needed them.
  private var recognition: IosTextRecognitionOptions?
  private var resolved: TextRecognitionResolution?
  private var status = PageTextStatus.off
  /// A read's result is kept only while its generation is current: a newer read or a stop
  /// supersedes it.
  private var generation = 0
  /// The pixels the read in flight covers.
  private var pending: PageTextArea?
  /// The last finished read: the pixels it covered and what it found there.
  private var done: (area: PageTextArea, capture: TextCapture?)?

  init(image: ImageViewerView, report: @escaping (PageTextStatus, TextCapture?, TextRegion?) -> Void,
       failed: @escaping (ScannerFailure) -> Void) {
    self.image = image
    self.report = report
    self.failed = failed
    image.onLongPress = { [weak self] in self?.longPressed($0) }
    image.isPointOnWord = { [weak self] in self?.isPointOnWord($0) ?? false }
    image.onBeforePan = { [weak self] in self?.beforePan($0) ?? $0 }
    image.onEdgeDrag = { [weak self] in self?.edgeDragged($0) }
    image.onDoubleTap = { [weak self] in self?.stop() }
    image.onTransform = { [weak self] in self?.moved() }
    image.onSettle = { [weak self] in self?.settled() }
  }

  private func isPointOnWord(_ location: CGPoint) -> Bool {
    guard let box = activeBox ?? region, let done, let capture = done.capture,
          status == .ready, image.bounds.width > 0, image.bounds.height > 0 else { return false }
    let nx = Double(location.x / image.bounds.width)
    let ny = Double(location.y / image.bounds.height)
    guard nx >= box.x && nx <= box.x + box.width && ny >= box.y && ny <= box.y + box.height else { return false }
    let shown = image.shownRect
    guard !shown.isEmpty else { return false }
    let scaleX = CGFloat(done.area.pixels.width) / shown.width
    let scaleY = CGFloat(done.area.pixels.height) / shown.height
    let fitLeft = Double(shown.minX + CGFloat(done.area.left) / scaleX)
    let fitTop = Double(shown.minY + CGFloat(done.area.top) / scaleY)
    let fitWidth = Double(CGFloat(done.area.right - done.area.left) / scaleX)
    let fitHeight = Double(CGFloat(done.area.bottom - done.area.top) / scaleY)
    let slop = Self.wordHitSlop * max(fitWidth, fitHeight)
    let x = Double(location.x)
    let y = Double(location.y)
    for word in capture.words {
      let c = word.corners
      let ax = fitLeft + c.topLeft.x * fitWidth
      let ay = fitTop + c.topLeft.y * fitHeight
      let bx = fitLeft + c.topRight.x * fitWidth
      let by = fitTop + c.topRight.y * fitHeight
      let cx = fitLeft + c.bottomRight.x * fitWidth
      let cy = fitTop + c.bottomRight.y * fitHeight
      let dx = fitLeft + c.bottomLeft.x * fitWidth
      let dy = fitTop + c.bottomLeft.y * fitHeight
      let alongX = (bx - ax + cx - dx) / 2
      let alongY = (by - ay + cy - dy) / 2
      let length = hypot(alongX, alongY)
      let thickness = hypot((dx - ax + cx - bx) / 2, (dy - ay + cy - by) / 2)
      let centerX = (ax + bx + cx + dx) / 4
      let centerY = (ay + by + cy + dy) / 4
      let cos = length > 0 ? alongX / length : 1
      let sin = length > 0 ? alongY / length : 0
      let px = x - centerX
      let py = y - centerY
      let along = px * cos + py * sin
      let across = -px * sin + py * cos
      let dist = hypot(max(abs(along) - length / 2, 0), max(abs(across) - thickness / 2, 0))
      if dist <= slop { return true }
    }
    return false
  }

  private func boxBoundsY() -> (Double, Double) {
    guard let box = region else { return (0, 0) }
    let height = Double(image.bounds.height)
    guard height > 0 else { return (0, max(0, 1 - box.height)) }
    let shown = image.shownRect
    guard !shown.isEmpty else { return (0, max(0, 1 - box.height)) }
    let minY = min(max(Double(shown.minY) / height, 0), max(0, 1 - box.height))
    let maxY = min(max(Double(shown.maxY) / height - box.height, minY), max(minY, 1 - box.height))
    return (minY, maxY)
  }

  private static func argbColor(_ value: Double?, _ fallback: UInt32) -> UIColor {
    let argb = value.flatMap { $0.isFinite ? UInt32(truncatingIfNeeded: Int64($0)) : nil } ?? fallback
    return UIColor(red: CGFloat((argb >> 16) & 0xFF) / 255, green: CGFloat((argb >> 8) & 0xFF) / 255,
                   blue: CGFloat(argb & 0xFF) / 255, alpha: CGFloat((argb >> 24) & 0xFF) / 255)
  }

  private func syncReadingBox(forStatus: PageTextStatus? = nil, animated: Bool = false) {
    let targetStatus = forStatus ?? status
    if targetStatus == .off || boxStyle?.hidden == true {
      image.setReadingBox(nil, animated: false)
      return
    }
    let readyArgb = boxStyle?.colors?.ready.flatMap { $0.isFinite ? UInt32(truncatingIfNeeded: Int64($0)) : nil } ?? Self.defaultBoxColor
    let color = targetStatus == .reading
      ? Self.argbColor(boxStyle?.colors?.reading, readyArgb)
      : Self.argbColor(boxStyle?.colors?.ready, Self.defaultBoxColor)
    let strokeWidth = boxStyle?.strokeWidth.map { CGFloat($0) } ?? Self.defaultBoxStroke
    let radius = boxStyle?.radius.map { CGFloat($0) } ?? Self.defaultBoxRadius
    image.setReadingBoxStyle(strokeWidth: strokeWidth, radius: radius)
    image.setReadingBox(activeBox ?? region, color: color, animated: animated)
  }

  private func beforePan(_ dy: CGFloat) -> CGFloat {
    guard status != .off, let home = region, let cur = activeBox, image.bounds.height > 0 else { return dy }
    let diffPt = CGFloat(cur.y - home.y) * image.bounds.height
    if diffPt > 0.5 && dy > 0 {
      let use = min(dy, diffPt)
      shiftBoxBy(-use)
      return dy - use
    }
    if diffPt < -0.5 && dy < 0 {
      let use = max(dy, diffPt)
      shiftBoxBy(-use)
      return dy - use
    }
    return dy
  }

  private func edgeDragged(_ unconsumedDy: CGFloat) {
    guard status != .off, region != nil, image.bounds.height > 0 else { return }
    shiftBoxBy(-unconsumedDy)
  }

  private func shiftBoxBy(_ deltaYPt: CGFloat) {
    guard let cur = activeBox ?? region, image.bounds.height > 0 else { return }
    let (minY, maxY) = boxBoundsY()
    let nextY = min(max(cur.y + Double(deltaYPt / image.bounds.height), minY), maxY)
    guard abs(nextY - cur.y) >= 1e-4 else { return }
    activeBox = TextRegion(x: cur.x, y: nextY, width: cur.width, height: cur.height)
    syncReadingBox(forStatus: .reading, animated: false)
    image.markUnsettled()
    publish(.reading, nil)
  }

  /// How to read, with the box clamped to the view; nil stops reading and turns it off.
  func setOptions(_ next: TextReadingOptions?) {
    longPress = next?.longPress ?? true
    boxStyle = next?.box
    let nextIncludeCharacters = next?.includeCharacters ?? false
    let nextRecognition = next?.recognition?.ios
    let sameRecognition = Self.same(recognition, nextRecognition)
    let sameCharacters = nextIncludeCharacters == includeCharacters
    let clamped = next.map { clampedTextRegion($0.region) }
    switch (region, clamped) {
    case (nil, nil) where sameRecognition && sameCharacters:
      syncReadingBox(animated: false)
      return
    case let (old?, new?) where sameTextRegion(old, new) && sameRecognition && sameCharacters:
      syncReadingBox(animated: false)
      return
    default: break
    }
    if !sameRecognition || !sameCharacters {
      recognition = nextRecognition
      if !sameRecognition { resolved = nil }
      includeCharacters = nextIncludeCharacters
      // Words read with other settings or character mode are stale.
      generation += 1
      pending = nil
      done = nil
    }
    region = clamped
    activeBox = clamped
    if clamped == nil {
      stop()
    } else if status != .off {
      syncReadingBox(animated: false)
      if config() == nil {
        stop()
      } else {
        refresh()
      }
    }
  }

  /// Reads under the box, zooming in around the box's center when at fit; nothing without a box or an image.
  func start() {
    guard let box = region, image.image != nil, status == .off, config() != nil else { return }
    activeBox = box
    syncReadingBox(forStatus: .reading, animated: false)
    publish(.reading, nil)
    if !image.isZoomed {
      let center = CGPoint(x: (box.x + box.width / 2) * image.bounds.width,
                           y: (box.y + box.height / 2) * image.bounds.height)
      image.moveTo(center, center, zoom: ImageViewerView.doubleTapZoom)
    } else {
      refresh()
    }
  }

  /// Stops reading, dropping a read in flight and the last read.
  func stop() {
    generation += 1
    pending = nil
    done = nil
    activeBox = region
    syncReadingBox(forStatus: .off, animated: false)
    publish(.off, nil)
  }

  private func longPressed(_ location: CGPoint) {
    guard longPress, let box = region, image.image != nil, config() != nil else { return }
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    let zoom = image.isZoomed ? image.zoomScale : ImageViewerView.doubleTapZoom
    let target = CGPoint(x: (box.x + box.width / 2) * image.bounds.width, y: (box.y + box.height / 2) * image.bounds.height)
    let landY = image.moveTo(location, target, zoom: zoom)
    let height = Double(image.bounds.height)
    let boxY = height > 0 ? min(max(Double(landY) / height - box.height / 2, 0), max(0, 1 - box.height)) : box.y
    let wasReading = status != .off
    activeBox = TextRegion(x: box.x, y: boxY, width: box.width, height: box.height)
    syncReadingBox(forStatus: .reading, animated: wasReading)
    image.markUnsettled()
    publish(.reading, nil)
  }

  private func moved() {
    if status != .off { publish(.reading, nil) }
  }

  private func settled() {
    if status != .off { refresh() }
  }

  /// Makes the read cover the box: places the last read's words when it covers it, waits for
  /// a read in flight that will, or starts one. Only an image at rest shows a result.
  private func refresh() {
    guard let visible = area(margin: 0) else {
      // Nothing under the box to read.
      generation += 1
      pending = nil
      done = nil
      if !image.isMoving { publish(.ready, nil) }
      return
    }
    if let done, done.area.covers(visible) {
      if !image.isMoving { publish(.ready, placed(done.capture, done.area)) }
      return
    }
    if pending?.covers(visible) == true { return }
    read(area(margin: Self.margin) ?? visible)
  }

  /// The Vision settings to read with; nil, reported to `failed`, when Vision cannot meet them.
  private func config() -> TextRecognitionConfig? {
    let resolution = resolved ?? resolveTextRecognitionConfig(
      TextSessionOptions(recognition: TextRecognitionOptions(android: nil, ios: recognition)))
    resolved = resolution
    switch resolution {
    case .ready(let config): return config
    case .failed(let failure):
      failed(failure)
      return nil
    }
  }

  private static func same(_ a: IosTextRecognitionOptions?, _ b: IosTextRecognitionOptions?) -> Bool {
    a?.languages == b?.languages && a?.recognitionLevel == b?.recognitionLevel
      && a?.languageCorrection == b?.languageCorrection
  }

  private func read(_ area: PageTextArea) {
    guard let recognition = config() else { return stop() }
    guard let crop = area.pixels.cropping(to: CGRect(x: area.left, y: area.top, width: area.right - area.left,
                                                     height: area.bottom - area.top)) else {
      done = (area, nil)
      if !image.isMoving { publish(.ready, nil) }
      return
    }
    generation += 1
    let read = generation
    pending = area
    let job = PageTextJob(pixels: crop, includeCharacters: includeCharacters, recognition: recognition)
    Self.queue.async { [weak self] in
      let capture = job.recognize()
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          guard let self, read == self.generation else { return }
          self.pending = nil
          self.done = (area, capture.value)
          if !self.image.isMoving { self.refresh() } else { self.image.markUnsettled() }
        }
      }
    }
  }

  private func publish(_ next: PageTextStatus, _ capture: TextCapture?) {
    // Only a placed read brings news while the status stays the same.
    if next == status && next != .ready { return }
    let statusChanged = next != status
    status = next
    if statusChanged { syncReadingBox(forStatus: next, animated: false) }
    let box = next == .off ? nil : (activeBox ?? region)
    report(next, capture, box)
  }

  /// The shown image's pixels under the active box, grown by `margin` of the box's height on each
  /// side, clipped to the image; nil when too small to read.
  private func area(margin: CGFloat) -> PageTextArea? {
    guard let pixels = image.image, let box = activeBox ?? region else { return nil }
    let size = image.bounds.size
    let shown = image.shownRect
    guard size.width > 0, size.height > 0, !shown.isEmpty else { return nil }
    let pad = box.height * size.height * margin
    let view = CGRect(x: box.x * size.width - pad, y: box.y * size.height - pad, width: box.width * size.width + 2 * pad,
                      height: box.height * size.height + 2 * pad).intersection(shown)
    guard !view.isNull, !view.isEmpty else { return nil }
    let scaleX = CGFloat(pixels.width) / shown.width
    let scaleY = CGFloat(pixels.height) / shown.height
    func clamp(_ value: CGFloat, _ low: Int, _ high: Int) -> Int { min(max(Int(value.rounded()), low), high) }
    let left = clamp((view.minX - shown.minX) * scaleX, 0, pixels.width)
    let top = clamp((view.minY - shown.minY) * scaleY, 0, pixels.height)
    let right = clamp((view.maxX - shown.minX) * scaleX, left, pixels.width)
    let bottom = clamp((view.maxY - shown.minY) * scaleY, top, pixels.height)
    guard right - left >= Self.minSide, bottom - top >= Self.minSide else { return nil }
    return PageTextArea(pixels: pixels, left: left, top: top, right: right, bottom: bottom)
  }

  /// `capture` with its region where `area` shows now, in fractions of the view; measured
  /// from the rounded pixels, so a selection laid over it lines up with the page under it.
  private func placed(_ capture: TextCapture?, _ area: PageTextArea) -> TextCapture? {
    guard let capture else { return nil }
    let size = image.bounds.size
    let shown = image.shownRect
    let scaleX = CGFloat(area.pixels.width) / shown.width
    let scaleY = CGFloat(area.pixels.height) / shown.height
    let region = TextRegion(
      x: Double((shown.minX + CGFloat(area.left) / scaleX) / size.width),
      y: Double((shown.minY + CGFloat(area.top) / scaleY) / size.height),
      width: Double(CGFloat(area.right - area.left) / scaleX / size.width),
      height: Double(CGFloat(area.bottom - area.top) / scaleY / size.height))
    return TextCapture(uri: capture.uri, width: capture.width, height: capture.height, region: region, words: capture.words)
  }
}

/// A rectangle of `pixels`, in its pixels.
private struct PageTextArea {
  let pixels: CGImage
  let left: Int
  let top: Int
  let right: Int
  let bottom: Int

  func covers(_ other: PageTextArea) -> Bool {
    pixels === other.pixels && left <= other.left && top <= other.top && right >= other.right && bottom >= other.bottom
  }
}

/// One read, handed to the reading queue.
private final class PageTextJob: @unchecked Sendable {
  let pixels: CGImage
  let includeCharacters: Bool
  let recognition: TextRecognitionConfig

  init(pixels: CGImage, includeCharacters: Bool, recognition: TextRecognitionConfig) {
    self.pixels = pixels
    self.includeCharacters = includeCharacters
    self.recognition = recognition
  }

  /// The crop's words and a JPEG of it, its region set where it is placed; nil when it
  /// cannot be read or encoded.
  func recognize() -> PageTextResult {
    guard let lines = try? readTextLines(pixels, includeCharacters: includeCharacters, recognition: recognition),
          let uri = jpegDataURI(pixels) else { return PageTextResult(value: nil) }
    let width = Double(pixels.width)
    let height = Double(pixels.height)
    return PageTextResult(value: TextCapture(uri: uri, width: width, height: height,
                                             region: TextRegion(x: 0, y: 0, width: 1, height: 1),
                                             words: textWords(lines, width: width, height: height,
                                                              includeCharacters: includeCharacters)))
  }
}

/// A read's capture, carried back to the main thread.
private struct PageTextResult: @unchecked Sendable {
  let value: TextCapture?
}
