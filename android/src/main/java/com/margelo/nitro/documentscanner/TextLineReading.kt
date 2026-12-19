package com.margelo.nitro.documentscanner

import kotlin.math.roundToInt

/**
 * One recognized character inside a word: its text, horizontal extent in the upright crop's pixels, [confidence],
 * 0 when the recognizer gives none, and [corners], its box turned with the text; null when not given.
 */
internal data class RecognizedCharacter(
  val text: String,
  val left: Float,
  val right: Float,
  val confidence: Float,
  val corners: FloatArray? = null,
)

/**
 * One recognized word: its text and horizontal extent in the upright crop's pixels, [corners], its box as the
 * recognizer gives it, top left, top right, bottom right, bottom left as x, y pairs, turned with the text; null when
 * the recognizer gives none; and its individual [characters] when available.
 */
internal data class RecognizedWord(
  val text: String,
  val left: Float,
  val right: Float,
  val corners: FloatArray? = null,
  val characters: List<RecognizedCharacter> = emptyList(),
)

/** Linearly interpolates a sub-quadrilateral from fraction [start] to [end] along [quad]'s top and bottom edges. */
internal fun subdivideQuad(quad: FloatArray, start: Float, end: Float): FloatArray {
  val t0 = start.coerceIn(0f, 1f)
  val t1 = end.coerceIn(t0, 1f)
  fun lerp(a: Float, b: Float, t: Float) = a + (b - a) * t
  return floatArrayOf(
    lerp(quad[0], quad[2], t0), lerp(quad[1], quad[3], t0),
    lerp(quad[0], quad[2], t1), lerp(quad[1], quad[3], t1),
    lerp(quad[6], quad[4], t1), lerp(quad[7], quad[5], t1),
    lerp(quad[6], quad[4], t0), lerp(quad[7], quad[5], t0),
  )
}

/**
 * One recognized line in the upright crop's pixels: its words, its vertical extent, [confidence], 0 when the
 * recognizer gives none, and [corners], its box turned with the text as for [RecognizedWord]; null when not given.
 */
internal data class RecognizedLine(
  val words: List<RecognizedWord>,
  val top: Float,
  val bottom: Float,
  val confidence: Float,
  val corners: FloatArray? = null,
)

/** The lines ML Kit recognized in [text], in its image's pixels; a line without words of its own is one word. */
internal fun recognizedLines(text: com.google.mlkit.vision.text.Text, crop: LumaCrop? = null): List<RecognizedLine> =
  text.textBlocks.flatMap { it.lines }.mapNotNull { line ->
    val bounds = line.boundingBox ?: return@mapNotNull null
    // Corner points follow the text's slant, where the bounding boxes only frame it upright.
    val words = line.elements.mapNotNull { element ->
      element.boundingBox?.let { elementBounds ->
        val chars = element.symbols.mapNotNull { symbol ->
          symbol.boundingBox?.let { sb ->
            RecognizedCharacter(symbol.text, sb.left.toFloat(), sb.right.toFloat(), symbol.confidence, quad(symbol.cornerPoints))
          }
        }
        RecognizedWord(element.text, elementBounds.left.toFloat(), elementBounds.right.toFloat(), quad(element.cornerPoints), chars)
      }
    }.ifEmpty { listOf(RecognizedWord(line.text, bounds.left.toFloat(), bounds.right.toFloat(), quad(line.cornerPoints))) }
    mergeAdjacentWords(RecognizedLine(words, bounds.top.toFloat(), bounds.bottom.toFloat(), line.confidence, quad(line.cornerPoints)), crop)
  }

/** The recognizer's four corner points as x, y pairs; null unless it gave all four. */
private fun quad(points: Array<android.graphics.Point>?): FloatArray? =
  points?.takeIf { it.size == 4 }?.let { p -> FloatArray(8) { i -> (if (i % 2 == 0) p[i / 2].x else p[i / 2].y).toFloat() } }

/**
 * Merges adjacent Latin/ASCII elements on [line] that ML Kit split with no real whitespace gap between them, keeping
 * contiguous tokens (such as long serial numbers) together as one word with their combined characters and union quad.
 * When [crop] is supplied, a 1D ink profile along the line also catches splits where ML Kit left a wide box gap over
 * actual ink, and snaps clipped outer word edges back to the ink boundary.
 */
internal fun mergeAdjacentWords(line: RecognizedLine, crop: LumaCrop? = null): RecognizedLine {
  if (line.words.isEmpty()) return line
  fun upright(left: Float, top: Float, right: Float, bottom: Float) =
    floatArrayOf(left, top, right, top, right, bottom, left, bottom)
  val (ux, uy) = line.corners?.let { q ->
    val dx = (q[2] - q[0] + q[4] - q[6]) / 2f
    val dy = (q[3] - q[1] + q[5] - q[7]) / 2f
    val len = kotlin.math.hypot(dx.toDouble(), dy.toDouble()).toFloat()
    if (len > 0f) dx / len to dy / len else 1f to 0f
  } ?: (1f to 0f)
  val vx = -uy
  val vy = ux

  fun makeQuad(uMin: Float, uMax: Float, vMin: Float, vMax: Float) = floatArrayOf(
    uMin * ux + vMin * vx, uMin * uy + vMin * vy,
    uMax * ux + vMin * vx, uMax * uy + vMin * vy,
    uMax * ux + vMax * vx, uMax * uy + vMax * vy,
    uMin * ux + vMax * vx, uMin * uy + vMax * vy,
  )

  class Projected(val word: RecognizedWord, val uMin: Float, val uMax: Float, val vMin: Float, val vMax: Float)

  fun projectQuad(q: FloatArray): FloatArray {
    var uMin = Float.POSITIVE_INFINITY
    var uMax = Float.NEGATIVE_INFINITY
    var vMin = Float.POSITIVE_INFINITY
    var vMax = Float.NEGATIVE_INFINITY
    for (i in 0 until 4) {
      val x = q[2 * i]
      val y = q[2 * i + 1]
      val u = x * ux + y * uy
      val v = x * vx + y * vy
      if (u < uMin) uMin = u
      if (u > uMax) uMax = u
      if (v < vMin) vMin = v
      if (v > vMax) vMax = v
    }
    return floatArrayOf(uMin, uMax, vMin, vMax)
  }

  fun project(word: RecognizedWord): Projected {
    val q = word.corners ?: upright(word.left, line.top, word.right, line.bottom)
    val uv = projectQuad(q)
    return Projected(word, uv[0], uv[1], uv[2], uv[3])
  }

  fun isLatinOrAsciiPrintable(ch: Char): Boolean =
    ch.code in 0x21..0x7E || Character.UnicodeScript.of(ch.code) == Character.UnicodeScript.LATIN

  fun ensureChars(word: RecognizedWord): List<RecognizedCharacter> {
    if (word.characters.isNotEmpty()) return word.characters
    val q = word.corners ?: upright(word.left, line.top, word.right, line.bottom)
    val len = word.text.length
    return List(len) { i ->
      val cq = subdivideQuad(q, i.toFloat() / len, (i + 1).toFloat() / len)
      val cLeft = minOf(cq[0], cq[2], cq[4], cq[6])
      val cRight = maxOf(cq[0], cq[2], cq[4], cq[6])
      RecognizedCharacter(word.text.substring(i, i + 1), cLeft, cRight, line.confidence, cq)
    }
  }

  val sorted = line.words.map(::project).sortedBy { (it.uMin + it.uMax) / 2f }
  val totalChars = sorted.sumOf { it.word.text.length }.coerceAtLeast(1)
  val totalSpan = sorted.sumOf { (it.uMax - it.uMin).toDouble() }.toFloat()
  val lineCharWidth = totalSpan / totalChars
  val lineVMin = sorted.minOf { it.vMin }
  val lineVMax = sorted.maxOf { it.vMax }
  val lineHeight = (lineVMax - lineVMin).coerceAtLeast(0f)
  val lineUnit = minOf(lineCharWidth, lineHeight).coerceAtLeast(0f)

  val inkProfile = crop?.let {
    val pad = (lineUnit * EDGE_SNAP_MAX_RATIO).coerceAtLeast(4f)
    buildLineInkProfile(
      crop = it,
      uStart = (sorted.first().uMin - pad).roundToInt(),
      uEnd = (sorted.last().uMax + pad).roundToInt(),
      vMin = lineVMin,
      vMax = lineVMax,
      ux = ux,
      uy = uy,
      vx = vx,
      vy = vy,
    )
  }

  val merged = ArrayList<Projected>(sorted.size)
  for (next in sorted) {
    val prev = merged.lastOrNull()
    val shouldMerge = if (prev != null && prev.word.text.isNotBlank() && next.word.text.isNotBlank() &&
      isLatinOrAsciiPrintable(prev.word.text.last()) && isLatinOrAsciiPrintable(next.word.text.first())
    ) {
      val gap = next.uMin - prev.uMax
      val pairChars = prev.word.text.length + next.word.text.length
      val pairCharWidth = ((prev.uMax - prev.uMin) + (next.uMax - next.uMin)) / pairChars
      val pairHeight = maxOf(prev.vMax - prev.vMin, next.vMax - next.vMin)
      val unit = maxOf(minOf(pairCharWidth, pairHeight), lineUnit).coerceAtLeast(0f)
      if (gap <= unit * ADJACENT_MERGE_GAP_RATIO) {
        true
      } else if (inkProfile != null && unit > 0f && gap <= unit * INK_MERGE_MAX_GAP_RATIO) {
        inkProfile.maxBlankRun(prev.uMax.roundToInt(), next.uMin.roundToInt()) <= unit * WORD_SPACE_BLANK_RATIO
      } else {
        false
      }
    } else {
      false
    }
    if (!shouldMerge) {
      merged.add(next)
    } else {
      val uMin = minOf(prev!!.uMin, next.uMin)
      val uMax = maxOf(prev.uMax, next.uMax)
      val vMin = minOf(prev.vMin, next.vMin)
      val vMax = maxOf(prev.vMax, next.vMax)
      val corners = if (prev.word.corners != null || next.word.corners != null) {
        makeQuad(uMin, uMax, vMin, vMax)
      } else {
        null
      }
      val chars = if (prev.word.characters.isEmpty() && next.word.characters.isEmpty()) {
        emptyList()
      } else {
        ensureChars(prev.word) + ensureChars(next.word)
      }
      val combined = RecognizedWord(
        text = prev.word.text + next.word.text,
        left = minOf(prev.word.left, next.word.left),
        right = maxOf(prev.word.right, next.word.right),
        corners = corners,
        characters = chars,
      )
      merged[merged.lastIndex] = Projected(combined, uMin, uMax, vMin, vMax)
    }
  }

  var changed = merged.size != line.words.size
  if (inkProfile != null && lineUnit > 0f) {
    val maxSnap = (lineUnit * EDGE_SNAP_MAX_RATIO).roundToInt()
    val spaceThreshold = lineUnit * WORD_SPACE_BLANK_RATIO
    for (i in merged.indices) {
      val item = merged[i]
      if (item.word.text.isBlank()) continue
      val prevLimit = if (i > 0) (merged[i - 1].uMax + 1f).roundToInt() else Int.MIN_VALUE
      val nextLimit = if (i + 1 < merged.size) (merged[i + 1].uMin - 1f).roundToInt() else Int.MAX_VALUE
      val snappedMin = if (isLatinOrAsciiPrintable(item.word.text.first())) {
        inkProfile.expandLeft(item.uMin.roundToInt(), maxOf(prevLimit, item.uMin.roundToInt() - maxSnap), spaceThreshold)
          ?.toFloat()?.coerceAtMost(item.uMin) ?: item.uMin
      } else {
        item.uMin
      }
      val snappedMax = if (isLatinOrAsciiPrintable(item.word.text.last())) {
        inkProfile.expandRight(item.uMax.roundToInt(), minOf(nextLimit, item.uMax.roundToInt() + maxSnap), spaceThreshold)
          ?.toFloat()?.coerceAtLeast(item.uMax) ?: item.uMax
      } else {
        item.uMax
      }
      if (snappedMin < item.uMin || snappedMax > item.uMax) {
        changed = true
        val corners = if (item.word.corners != null) makeQuad(snappedMin, snappedMax, item.vMin, item.vMax) else null
        val left = corners?.let { minOf(it[0], it[2], it[4], it[6]) } ?: minOf(item.word.left, snappedMin)
        val right = corners?.let { maxOf(it[0], it[2], it[4], it[6]) } ?: maxOf(item.word.right, snappedMax)
        val chars = if (item.word.characters.isEmpty()) {
          emptyList()
        } else {
          item.word.characters.mapIndexed { idx, ch ->
            val needLeft = idx == 0 && snappedMin < item.uMin
            val needRight = idx == item.word.characters.lastIndex && snappedMax > item.uMax
            if (!needLeft && !needRight) {
              ch
            } else {
              val cq = ch.corners ?: upright(ch.left, line.top, ch.right, line.bottom)
              val cuv = projectQuad(cq)
              val cuMin = if (needLeft) minOf(cuv[0], snappedMin) else cuv[0]
              val cuMax = if (needRight) maxOf(cuv[1], snappedMax) else cuv[1]
              val nextQuad = if (ch.corners != null) makeQuad(cuMin, cuMax, cuv[2], cuv[3]) else null
              val cLeft = nextQuad?.let { minOf(it[0], it[2], it[4], it[6]) } ?: minOf(ch.left, cuMin)
              val cRight = nextQuad?.let { maxOf(it[0], it[2], it[4], it[6]) } ?: maxOf(ch.right, cuMax)
              ch.copy(left = cLeft, right = cRight, corners = nextQuad)
            }
          }
        }
        val updated = item.word.copy(left = left, right = right, corners = corners, characters = chars)
        merged[i] = Projected(updated, snappedMin, snappedMax, item.vMin, item.vMax)
      }
    }
  }

  return if (!changed) line else line.copy(words = merged.map { it.word })
}

/** 1D boolean ink presence per pixel column along a line's slant axis. */
private class LineInkProfile(private val uStart: Int, private val ink: BooleanArray) {
  private fun hasInk(u: Int): Boolean {
    val idx = u - uStart
    return idx in ink.indices && ink[idx]
  }

  /** Longest contiguous run of non-ink columns in `[fromU, toU]`. */
  fun maxBlankRun(fromU: Int, toU: Int): Int {
    if (toU < fromU) return 0
    var best = 0
    var run = 0
    for (u in fromU..toU) {
      if (hasInk(u)) {
        run = 0
      } else {
        run++
        if (run > best) best = run
      }
    }
    return best
  }

  /** Walks left from [startU] down to [limitU], returning one column past the leftmost ink before a word space. */
  fun expandLeft(startU: Int, limitU: Int, spaceThreshold: Float): Int? {
    if (limitU >= startU) return null
    var blankRun = 0
    var leftmostInk: Int? = null
    for (u in startU - 1 downTo limitU) {
      if (hasInk(u)) {
        leftmostInk = u
        blankRun = 0
      } else {
        blankRun++
        if (blankRun > spaceThreshold) break
      }
    }
    return leftmostInk?.let { (it - 1).coerceAtLeast(limitU) }
  }

  /** Walks right from [startU] up to [limitU], returning one column past the rightmost ink before a word space. */
  fun expandRight(startU: Int, limitU: Int, spaceThreshold: Float): Int? {
    if (limitU <= startU) return null
    var blankRun = 0
    var rightmostInk: Int? = null
    for (u in startU + 1..limitU) {
      if (hasInk(u)) {
        rightmostInk = u
        blankRun = 0
      } else {
        blankRun++
        if (blankRun > spaceThreshold) break
      }
    }
    return rightmostInk?.let { (it + 1).coerceAtMost(limitU) }
  }
}

private fun buildLineInkProfile(
  crop: LumaCrop,
  uStart: Int,
  uEnd: Int,
  vMin: Float,
  vMax: Float,
  ux: Float,
  uy: Float,
  vx: Float,
  vy: Float,
): LineInkProfile? {
  val cols = uEnd - uStart + 1
  if (cols <= 2 || crop.width <= 0 || crop.height <= 0) return null
  val trim = (vMax - vMin) * 0.12f
  val v0 = vMin + trim
  val v1 = vMax - trim
  val spanV = (v1 - v0).coerceAtLeast(1f)
  val steps = (spanV.roundToInt()).coerceIn(1, 16)
  val vStep = if (steps > 1) spanV / (steps - 1) else 0f

  val minCol = IntArray(cols) { 255 }
  val maxCol = IntArray(cols) { 0 }
  val valid = BooleanArray(cols)
  var validCount = 0
  val bytes = crop.bytes
  val w = crop.width
  val h = crop.height

  for (c in 0 until cols) {
    val u = (uStart + c).toFloat()
    var lo = 255
    var hi = 0
    var seen = false
    for (s in 0 until steps) {
      val v = v0 + s * vStep
      val x = (u * ux + v * vx).roundToInt()
      val y = (u * uy + v * vy).roundToInt()
      if (x in 0 until w && y in 0 until h) {
        val luma = bytes[y * w + x].toInt() and 0xFF
        if (luma < lo) lo = luma
        if (luma > hi) hi = luma
        seen = true
      }
    }
    if (seen) {
      minCol[c] = lo
      maxCol[c] = hi
      valid[c] = true
      validCount++
    }
  }
  if (validCount < 4) return null

  val mins = IntArray(validCount)
  val maxs = IntArray(validCount)
  var k = 0
  for (c in 0 until cols) {
    if (valid[c]) {
      mins[k] = minCol[c]
      maxs[k] = maxCol[c]
      k++
    }
  }
  mins.sort()
  maxs.sort()
  val lowIdx = (validCount * 0.15f).toInt().coerceIn(0, validCount - 1)
  val highIdx = (validCount * 0.85f).toInt().coerceIn(0, validCount - 1)
  val darkContrast = mins[highIdx] - mins[lowIdx]
  val lightContrast = maxs[highIdx] - maxs[lowIdx]
  if (maxOf(darkContrast, lightContrast) < MIN_INK_CONTRAST) return null

  val darkOnLight = if (darkContrast != lightContrast) {
    darkContrast > lightContrast
  } else {
    val margin = ArrayList<Int>(6)
    var seen = 0
    for (c in 0 until cols) {
      if (valid[c]) {
        margin.add((minCol[c] + maxCol[c]) / 2)
        if (++seen == 3) break
      }
    }
    seen = 0
    for (c in cols - 1 downTo 0) {
      if (valid[c]) {
        margin.add((minCol[c] + maxCol[c]) / 2)
        if (++seen == 3) break
      }
    }
    margin.sort()
    val marginMed = margin[margin.size / 2]
    marginMed >= (mins[lowIdx] + maxs[highIdx]) / 2
  }

  val ink = BooleanArray(cols)
  if (darkOnLight) {
    val cutoff = mins[highIdx] - (darkContrast * INK_CONTRAST_FRACTION).roundToInt()
    for (c in 0 until cols) ink[c] = valid[c] && minCol[c] < cutoff
  } else {
    val cutoff = maxs[lowIdx] + (lightContrast * INK_CONTRAST_FRACTION).roundToInt()
    for (c in 0 until cols) ink[c] = valid[c] && maxCol[c] > cutoff
  }
  return LineInkProfile(uStart, ink)
}

/** Maximum gap along a line, as a fraction of character width/height, to merge two Latin/ASCII elements without pixels. */
private const val ADJACENT_MERGE_GAP_RATIO = 0.22f
/** Maximum box gap, in character units, to inspect the ink profile for a missing word space. */
private const val INK_MERGE_MAX_GAP_RATIO = 2.5f
/** Longest blank-paper run, in character units, still treated as inter-character kerning rather than a word space. */
private const val WORD_SPACE_BLANK_RATIO = 0.35f
/** Maximum distance, in character units, to snap a clipped outer word edge onto adjacent ink. */
private const val EDGE_SNAP_MAX_RATIO = 1.2f
private const val MIN_INK_CONTRAST = 20
private const val INK_CONTRAST_FRACTION = 0.35f

/** Maps [region], fractions of the upright view, into an analysis buffer's pixels. The bound viewport crops every
 * use case to what the view shows, so the view is [cropRect] rotated clockwise by [rotationDegrees]. */
internal fun regionInBuffer(
  region: TextRegion, rotationDegrees: Int, cropLeft: Int, cropTop: Int, cropWidth: Int, cropHeight: Int,
): IntArray {
  val x0 = region.x.coerceIn(0.0, 1.0)
  val y0 = region.y.coerceIn(0.0, 1.0)
  val x1 = (region.x + region.width).coerceIn(x0, 1.0)
  val y1 = (region.y + region.height).coerceIn(y0, 1.0)
  // Upright (u, v) comes from buffer (bu, bv) rotated clockwise by the rotation.
  fun toBuffer(u: Double, v: Double): Pair<Double, Double> = when (rotationDegrees) {
    90 -> v to 1 - u
    180 -> 1 - u to 1 - v
    270 -> 1 - v to u
    else -> u to v
  }
  val (ax, ay) = toBuffer(x0, y0)
  val (bx, by) = toBuffer(x1, y1)
  val left = cropLeft + (minOf(ax, bx) * cropWidth).roundToInt()
  val top = cropTop + (minOf(ay, by) * cropHeight).roundToInt()
  val right = cropLeft + (maxOf(ax, bx) * cropWidth).roundToInt()
  val bottom = cropTop + (maxOf(ay, by) * cropHeight).roundToInt()
  return intArrayOf(left, top, right, bottom)
}

/** [this] region's corners, clamped to the view. */
internal fun TextRegion.corners(): DocumentCorners {
  val left = x.coerceIn(0.0, 1.0)
  val top = y.coerceIn(0.0, 1.0)
  val right = (x + width).coerceIn(left, 1.0)
  val bottom = (y + height).coerceIn(top, 1.0)
  return DocumentCorners(DocumentPoint(left, top), DocumentPoint(right, top), DocumentPoint(right, bottom), DocumentPoint(left, bottom))
}

/** [this] quadrilateral's area, in the units of its coordinates squared; its corners go around it in order. */
internal fun DocumentCorners.area(): Double {
  val p = arrayOf(topLeft, topRight, bottomRight, bottomLeft)
  var twice = 0.0
  for (i in p.indices) {
    val a = p[i]
    val b = p[(i + 1) % p.size]
    twice += a.x * b.y - b.x * a.y
  }
  return kotlin.math.abs(twice) / 2
}

internal fun clampedRegion(region: TextRegion): TextRegion {
  val x = region.x.coerceIn(0.0, 1.0)
  val y = region.y.coerceIn(0.0, 1.0)
  return TextRegion(x, y, region.width.coerceIn(0.0, 1.0 - x), region.height.coerceIn(0.0, 1.0 - y))
}
