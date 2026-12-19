import CoreGraphics
import Foundation

/// Corner-derived axis-aligned span of a recognized line in full-page pixel coordinates.
struct BandLineSpan {
  let minX: CGFloat
  let maxX: CGFloat
  let minY: CGFloat
  let maxY: CGFloat

  var height: CGFloat { max(1, maxY - minY) }
}

/// Result of planning one horizontal OCR band and advancing to the next.
struct BandStep {
  let keptIndices: [Int]
  let nextTop: Int
  let nextHeight: Int
  let done: Bool
}

/// Splits a full page into overlapping horizontal bands for progressive OCR. Each band defers every
/// line reaching into its last ~1.2 line heights, in any column, and the next band starts above the
/// highest deferred line, so a line cut at the edge, read or missed, is read whole next. Re-reads of
/// kept lines, whole or cut at the next band's top, are dropped by their bottom edge. Later bands are
/// sized from the median observed line height (~15 lines).
final class PageTextBandPlanner {
  private static let initialBandFraction: CGFloat = 0.22
  private static let minBandFraction: CGFloat = 0.15
  private static let maxBandFraction: CGFloat = 0.35
  private static let defaultLineFraction: CGFloat = 0.03
  private static let lineOverlapRatio: CGFloat = 1.2
  private static let targetLinesPerBand: CGFloat = 15
  private static let seamTolerancePx: CGFloat = 2
  private static let minBandPx = 256
  private static let minAdvancePx = 16
  private static let minAdvanceRatio: CGFloat = 0.25

  private let pageHeight: Int
  private var observedHeights: [CGFloat] = []
  private var previousBandSpans: [BandLineSpan] = []

  init(pageHeight: Int) {
    self.pageHeight = pageHeight
  }

  func initialBandHeight() -> Int {
    let minH = min(pageHeight, Self.minBandPx)
    let raw = Int((CGFloat(pageHeight) * Self.initialBandFraction).rounded())
    return min(max(raw, minH), pageHeight)
  }

  func step(bandTop: Int, bandBottom: Int, spans: [BandLineSpan]) -> BandStep {
    if bandBottom >= pageHeight {
      let kept = spans.indices.filter { !isDuplicate(spans[$0]) }
      record(kept, spans: spans)
      return BandStep(keptIndices: kept, nextTop: pageHeight, nextHeight: initialBandHeight(), done: true)
    }

    let lineHeight = medianHeight() ?? medianOf(spans.map(\.height)) ?? CGFloat(pageHeight) * Self.defaultLineFraction
    let overlap = min(max(Int((lineHeight * Self.lineOverlapRatio).rounded()), 8), max(8, (bandBottom - bandTop) / 3))
    let edge = CGFloat(bandBottom - overlap)
    let deferred = Set(spans.indices.filter { spans[$0].maxY > edge + Self.seamTolerancePx })
    let kept = spans.indices.filter { !deferred.contains($0) && !isDuplicate(spans[$0]) }
    let cutoff = min(deferred.map { spans[$0].minY }.min() ?? edge, edge)
    let rawNextTop = Int(floor(cutoff - Self.seamTolerancePx))

    let minAdvance = max(Self.minAdvancePx, Int((CGFloat(bandBottom - bandTop) * Self.minAdvanceRatio).rounded()))
    let nextTop: Int
    if rawNextTop <= bandTop || (kept.isEmpty && rawNextTop < bandTop + minAdvance) {
      nextTop = min(pageHeight, bandTop + minAdvance)
    } else {
      nextTop = min(max(rawNextTop, bandTop + 1), pageHeight)
    }

    record(kept, spans: spans)
    let nextHeight = nextBandHeight()
    let minFinalBand = min(pageHeight, Self.minBandPx)
    let adjustedTop: Int
    if nextTop < pageHeight && pageHeight - nextTop < minFinalBand {
      adjustedTop = max(bandTop + 1, pageHeight - minFinalBand)
    } else {
      adjustedTop = nextTop
    }
    return BandStep(keptIndices: kept, nextTop: adjustedTop, nextHeight: nextHeight, done: adjustedTop >= pageHeight)
  }

  private func record(_ kept: [Int], spans: [BandLineSpan]) {
    previousBandSpans.removeAll(keepingCapacity: true)
    for idx in kept {
      let span = spans[idx]
      observedHeights.append(span.height)
      previousBandSpans.append(span)
    }
  }

  // Bottoms match because a re-read cut by the band's top keeps its bottom edge.
  private func isDuplicate(_ span: BandLineSpan) -> Bool {
    previousBandSpans.contains { prev in
      let verticalClose = abs(span.maxY - prev.maxY) <= 0.5 * prev.height
      guard verticalClose else { return false }
      let overlap = min(span.maxX, prev.maxX) - max(span.minX, prev.minX)
      let minWidth = max(1, min(span.maxX - span.minX, prev.maxX - prev.minX))
      return overlap / minWidth >= 0.5
    }
  }

  private func nextBandHeight() -> Int {
    let target: Int
    if let med = medianHeight() {
      target = Int((med * Self.targetLinesPerBand).rounded())
    } else {
      target = initialBandHeight()
    }
    let minH = max(min(pageHeight, Self.minBandPx), Int((CGFloat(pageHeight) * Self.minBandFraction).rounded()))
    let maxH = max(minH, Int((CGFloat(pageHeight) * Self.maxBandFraction).rounded()))
    return min(max(target, minH), min(maxH, pageHeight))
  }

  private func medianHeight() -> CGFloat? { medianOf(observedHeights) }

  private func medianOf(_ values: [CGFloat]) -> CGFloat? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    return sorted[sorted.count / 2]
  }
}
