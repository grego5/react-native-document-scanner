import Foundation

/// Normalized upright TL/TR/BR/BL edits through the shared crop geometry; the view keeps
/// the gesture state.
enum CropCornerEditing {
  static let fullFrame = SessionCorners.fullFrame

  /// Inside the photo, clockwise and not collapsed: what an edited crop must be.
  static func isValid(_ corners: CornerCoordinates) -> Bool {
    guard let value = ScannerCorners(corners) else { return false }
    return ScannerCropGeometry.validCrop(value)
  }

  static func clampToFrame(_ corners: CornerCoordinates) -> CornerCoordinates {
    guard let value = ScannerCorners(corners) else { return corners }
    return ScannerCropGeometry.clamp(value).array
  }

  /// Corner `index` moved to (x, y), clamped to the photo; nil when the result is invalid.
  static func moveCorner(_ corners: CornerCoordinates, _ index: Int, x: Double, y: Double) -> CornerCoordinates? {
    guard let value = ScannerCorners(corners) else { return nil }
    var out = ScannerCorners()
    guard ScannerCropGeometry.move(value, index: index, x: x, y: y, edge: false, out: &out) else { return nil }
    return out.array
  }

  /// Every corner moved by (dx, dy), shortened along each axis so the crop stays in the
  /// photo; the shape is kept.
  static func translate(_ corners: CornerCoordinates, dx: Double, dy: Double) -> CornerCoordinates {
    let xs = [corners[0], corners[2], corners[4], corners[6]], ys = [corners[1], corners[3], corners[5], corners[7]]
    // A crop already past an edge may not move further out, but is never pulled in.
    let x = min(max(dx, min(0, -xs.min()!)), max(0, 1 - xs.max()!))
    let y = min(max(dy, min(0, -ys.min()!)), max(0, 1 - ys.max()!))
    return corners.enumerated().map { $0.element + ($0.offset % 2 == 0 ? x : y) }
  }

  /// The narrowest a rectangle crop gets along either axis, of the photo's side.
  static let minRectangleSide = 0.02

  /// The upright rectangle bounding `corners`, clamped to the photo.
  static func boundingRectangle(_ corners: CornerCoordinates) -> CornerCoordinates {
    let xs = [corners[0], corners[2], corners[4], corners[6]].map { min(max($0, 0), 1) }
    let ys = [corners[1], corners[3], corners[5], corners[7]].map { min(max($0, 0), 1) }
    return rectangle(left: xs.min()!, top: ys.min()!, right: xs.max()!, bottom: ys.max()!)
  }

  /// Corner `index` of an upright rectangle moved to (x, y), clamped to the photo, with the
  /// opposite corner fixed and the other two following; nil when it would turn inside out or
  /// get narrower than `minRectangleSide`.
  static func moveRectangleCorner(_ corners: CornerCoordinates, _ index: Int, x: Double, y: Double) -> CornerCoordinates? {
    let opposite = (index + 2) % 4
    let cx = min(max(x, 0), 1), cy = min(max(y, 0), 1)
    let ox = corners[opposite * 2], oy = corners[opposite * 2 + 1]
    let leftSide = index == 0 || index == 3, topSide = index == 0 || index == 1
    let left = leftSide ? cx : ox, right = leftSide ? ox : cx
    let top = topSide ? cy : oy, bottom = topSide ? oy : cy
    guard right - left >= minRectangleSide, bottom - top >= minRectangleSide else { return nil }
    return rectangle(left: left, top: top, right: right, bottom: bottom)
  }

  private static func rectangle(left: Double, top: Double, right: Double, bottom: Double) -> CornerCoordinates {
    [left, top, right, top, right, bottom, left, bottom]
  }

  /// Edge `index` moved by (dx, dy), shortened at the photo's bounds; nil when the result is invalid.
  static func moveEdge(_ corners: CornerCoordinates, _ index: Int, dx: Double, dy: Double) -> CornerCoordinates? {
    guard let value = ScannerCorners(corners) else { return nil }
    var out = ScannerCorners()
    guard ScannerCropGeometry.move(value, index: index, x: dx, y: dy, edge: true, out: &out) else { return nil }
    return out.array
  }
}
