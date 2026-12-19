package com.margelo.nitro.documentscanner

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Corner-derived axis-aligned span of a recognized line in full-page pixel coordinates. */
internal data class BandLineSpan(val minX: Float, val maxX: Float, val minY: Float, val maxY: Float) {
  val height: Float get() = max(1f, maxY - minY)
}

/** Result of planning one horizontal OCR band and advancing to the next. */
internal data class BandStep(
  val keptIndices: List<Int>,
  val nextTop: Int,
  val nextHeight: Int,
  val done: Boolean,
)

/**
 * Splits a full page into overlapping horizontal bands for progressive OCR. Each band defers every line reaching into
 * its last ~1.2 line heights, in any column, and the next band starts above the highest deferred line, so a line cut
 * at the edge, read or missed, is read whole next. Re-reads of kept lines, whole or cut at the next band's top, are
 * dropped by their bottom edge. Later bands are sized from the median observed line height (~15 lines).
 */
internal class PageTextBandPlanner(private val pageHeight: Int) {
  private val observedHeights = ArrayList<Float>()
  private val previousBandSpans = ArrayList<BandLineSpan>()

  fun initialBandHeight(): Int {
    val minH = min(pageHeight, MIN_BAND_PX)
    return (pageHeight * INITIAL_BAND_FRACTION).roundToInt().coerceIn(minH, pageHeight)
  }

  fun step(bandTop: Int, bandBottom: Int, spans: List<BandLineSpan>): BandStep {
    if (bandBottom >= pageHeight) {
      val kept = spans.indices.filter { !isDuplicate(spans[it]) }
      record(kept, spans)
      return BandStep(kept, pageHeight, initialBandHeight(), done = true)
    }

    val lineHeight = medianHeight() ?: medianOf(spans.map { it.height }) ?: (pageHeight * DEFAULT_LINE_FRACTION)
    val overlap = (lineHeight * LINE_OVERLAP_RATIO).roundToInt().coerceIn(8, max(8, (bandBottom - bandTop) / 3))
    val edge = (bandBottom - overlap).toFloat()
    val deferred = spans.indices.filterTo(HashSet()) { spans[it].maxY > edge + SEAM_TOLERANCE_PX }
    val kept = spans.indices.filter { it !in deferred && !isDuplicate(spans[it]) }
    val cutoff = deferred.minOfOrNull { spans[it].minY }?.let { min(it, edge) } ?: edge
    val rawNextTop = floor(cutoff - SEAM_TOLERANCE_PX).toInt()

    val minAdvance = max(MIN_ADVANCE_PX, ((bandBottom - bandTop) * MIN_ADVANCE_RATIO).roundToInt())
    val nextTop = if (rawNextTop <= bandTop || (kept.isEmpty() && rawNextTop < bandTop + minAdvance)) {
      min(pageHeight, bandTop + minAdvance)
    } else {
      rawNextTop.coerceIn(bandTop + 1, pageHeight)
    }

    record(kept, spans)
    val nextHeight = nextBandHeight()
    val minFinalBand = min(pageHeight, MIN_BAND_PX)
    val adjustedTop = if (nextTop < pageHeight && pageHeight - nextTop < minFinalBand) {
      max(bandTop + 1, pageHeight - minFinalBand)
    } else {
      nextTop
    }
    return BandStep(kept, adjustedTop, nextHeight, done = adjustedTop >= pageHeight)
  }

  private fun record(kept: List<Int>, spans: List<BandLineSpan>) {
    previousBandSpans.clear()
    for (idx in kept) {
      val span = spans[idx]
      observedHeights.add(span.height)
      previousBandSpans.add(span)
    }
  }

  // Bottoms match because a re-read cut by the band's top keeps its bottom edge.
  private fun isDuplicate(span: BandLineSpan): Boolean = previousBandSpans.any { prev ->
    val verticalClose = abs(span.maxY - prev.maxY) <= 0.5f * prev.height
    if (!verticalClose) return@any false
    val overlap = min(span.maxX, prev.maxX) - max(span.minX, prev.minX)
    val minWidth = max(1f, min(span.maxX - span.minX, prev.maxX - prev.minX))
    overlap / minWidth >= 0.5f
  }

  private fun nextBandHeight(): Int {
    val med = medianHeight()
    val target = if (med != null) (med * TARGET_LINES_PER_BAND).roundToInt() else initialBandHeight()
    val minH = max(min(pageHeight, MIN_BAND_PX), (pageHeight * MIN_BAND_FRACTION).roundToInt())
    val maxH = max(minH, (pageHeight * MAX_BAND_FRACTION).roundToInt())
    return target.coerceIn(minH, min(maxH, pageHeight))
  }

  private fun medianHeight(): Float? = medianOf(observedHeights)

  private fun medianOf(values: List<Float>): Float? {
    if (values.isEmpty()) return null
    val sorted = values.sorted()
    return sorted[sorted.size / 2]
  }

  private companion object {
    const val INITIAL_BAND_FRACTION = 0.22f
    const val MIN_BAND_FRACTION = 0.15f
    const val MAX_BAND_FRACTION = 0.35f
    const val DEFAULT_LINE_FRACTION = 0.03f
    const val LINE_OVERLAP_RATIO = 1.2f
    const val TARGET_LINES_PER_BAND = 15f
    const val SEAM_TOLERANCE_PX = 2f
    const val MIN_BAND_PX = 256
    const val MIN_ADVANCE_PX = 16
    const val MIN_ADVANCE_RATIO = 0.25f
  }
}
