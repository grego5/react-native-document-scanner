package com.margelo.nitro.documentscanner

import android.graphics.Bitmap
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognizer
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Reads the text of [image]'s page under a box, the region, with ML Kit. A long press starts it: the image zooms to
 * [ImageViewerView.DOUBLE_TAP_ZOOM], or keeps its zoom, bringing the pressed point to the box's centre, and the read of
 * where it lands starts with the animation. [start] reads in place. A read covers the box and a margin around it, so
 * a pan or pinch that comes to rest reads again only when the box shows pixels the last read did not cover; otherwise
 * the same words are placed anew. New pixels, as the full image replacing the thumbnail, are read again. A double tap
 * stops it. It reads with the options' script, through [TextRecognizerFactory]; every change goes to [report], and a
 * script that cannot be read goes to [failed] each time reading starts. Main thread only, reads on a shared background
 * thread.
 */
internal class PageTextReading(
  private val image: ImageViewerView,
  private val report: (status: PageTextStatus, capture: TextCapture?, box: TextRegion?) -> Unit,
  private val failed: (failure: ScannerFailure) -> Unit,
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var region: TextRegion? = null
  /** Current reading box: starts at [region] and slides toward the top/bottom page edge when panning hits a boundary. */
  private var activeBox: TextRegion? = null
  private var boxStyle: PageTextBoxStyle? = null
  private var longPress = true
  private var includeCharacters = false
  private var script = TextScript.LATIN
  private var status = PageTextStatus.OFF
  /** A read's result is kept only while its generation is current: a newer read or a stop supersedes it. */
  private var generation = 0
  /** The pixels the read in flight covers. */
  private var pending: Area? = null
  /** The last finished read: the pixels it covered and what it found there. */
  private var done: Read? = null

  init {
    image.onLongPress = ::longPressed
    image.isPointOnWord = ::isPointOnWord
    image.onBeforePan = ::beforePan
    image.onAfterPan = ::afterPan
    image.onDoubleTap = ::stop
    image.onTransform = ::moved
    image.onSettle = ::settled
  }

  private fun isPointOnWord(x: Float, y: Float): Boolean {
    val box = activeBox ?: region ?: return false
    val last = done ?: return false
    val capture = last.capture ?: return false
    if (status != PageTextStatus.READY || image.width <= 0 || image.height <= 0) return false
    val nx = x.toDouble() / image.width
    val ny = y.toDouble() / image.height
    if (nx < box.x || nx > box.x + box.width || ny < box.y || ny > box.y + box.height) return false
    val shown = image.shownRect()
    if (shown.isEmpty) return false
    val scaleX = last.area.pixels.width / shown.width()
    val scaleY = last.area.pixels.height / shown.height()
    val fitLeft = (shown.left + last.area.left / scaleX).toDouble()
    val fitTop = (shown.top + last.area.top / scaleY).toDouble()
    val fitWidth = ((last.area.right - last.area.left) / scaleX).toDouble()
    val fitHeight = ((last.area.bottom - last.area.top) / scaleY).toDouble()
    val slop = WORD_HIT_SLOP * max(fitWidth, fitHeight)
    for (word in capture.words) {
      val c = word.corners
      val ax = fitLeft + c.topLeft.x * fitWidth
      val ay = fitTop + c.topLeft.y * fitHeight
      val bx = fitLeft + c.topRight.x * fitWidth
      val by = fitTop + c.topRight.y * fitHeight
      val cx = fitLeft + c.bottomRight.x * fitWidth
      val cy = fitTop + c.bottomRight.y * fitHeight
      val dx = fitLeft + c.bottomLeft.x * fitWidth
      val dy = fitTop + c.bottomLeft.y * fitHeight
      val alongX = (bx - ax + cx - dx) / 2.0
      val alongY = (by - ay + cy - dy) / 2.0
      val length = hypot(alongX, alongY)
      val thickness = hypot((dx - ax + cx - bx) / 2.0, (dy - ay + cy - by) / 2.0)
      val centerX = (ax + bx + cx + dx) / 4.0
      val centerY = (ay + by + cy + dy) / 4.0
      val cos = if (length > 0.0) alongX / length else 1.0
      val sin = if (length > 0.0) alongY / length else 0.0
      val px = x.toDouble() - centerX
      val py = y.toDouble() - centerY
      val along = px * cos + py * sin
      val across = -px * sin + py * cos
      val dist = hypot(max(abs(along) - length / 2.0, 0.0), max(abs(across) - thickness / 2.0, 0.0))
      if (dist <= slop) return true
    }
    return false
  }

  private fun boxBoundsY(at: ZoomState = image.zoomState): Pair<Double, Double> {
    val box = region ?: return 0.0 to 0.0
    val height = image.height.toDouble()
    if (height <= 0.0) return 0.0 to (1.0 - box.height).coerceAtLeast(0.0)
    val shown = image.shownRect(at)
    if (shown.isEmpty) return 0.0 to (1.0 - box.height).coerceAtLeast(0.0)
    val minY = (shown.top / height).coerceIn(0.0, (1.0 - box.height).coerceAtLeast(0.0))
    val maxY = (shown.bottom / height - box.height).coerceIn(minY, (1.0 - box.height).coerceAtLeast(minY))
    return minY to maxY
  }

  /** If the box is shifted off its home y, drag back toward home first before panning the page. */
  private fun beforePan(dy: Float): Float {
    val home = region ?: return dy
    val cur = activeBox ?: return dy
    if (status == PageTextStatus.OFF || image.height <= 0) return dy
    val diffPx = ((cur.y - home.y) * image.height).toFloat()
    // dy > 0 drags page down (box moves up, y decreases); dy < 0 drags page up (box moves down, y increases).
    if (diffPx > 0.5f && dy > 0f) {
      val use = minOf(dy, diffPx)
      shiftBoxBy(-use)
      return dy - use
    }
    if (diffPx < -0.5f && dy < 0f) {
      val use = maxOf(dy, diffPx)
      shiftBoxBy(-use)
      return dy - use
    }
    return dy
  }

  /** When panning hits the top or bottom page edge, slide the reading box toward that edge. */
  private fun afterPan(unconsumedDy: Float) {
    if (status == PageTextStatus.OFF || image.height <= 0 || region == null) return
    shiftBoxBy(-unconsumedDy)
  }

  private fun syncReadingBox(forStatus: PageTextStatus = status, animated: Boolean = false) {
    if (forStatus == PageTextStatus.OFF || boxStyle?.hidden == true) {
      image.setReadingBox(null, animated = false)
      return
    }
    val readyColor = boxStyle?.colors?.ready?.toLong()?.toInt() ?: ImageViewerView.DEFAULT_BOX_COLOR
    val color = if (forStatus == PageTextStatus.READING) {
      boxStyle?.colors?.reading?.toLong()?.toInt() ?: readyColor
    } else {
      readyColor
    }
    val strokeWidth = boxStyle?.strokeWidth?.toFloat() ?: DEFAULT_BOX_STROKE_DP
    val radius = boxStyle?.radius?.toFloat() ?: DEFAULT_BOX_RADIUS_DP
    image.setReadingBoxStyle(strokeWidth, radius)
    image.setReadingBox(activeBox ?: region, color, animated = animated)
  }

  private fun shiftBoxBy(deltaYPx: Float) {
    val cur = activeBox ?: region ?: return
    val height = image.height.toDouble()
    if (height <= 0.0) return
    val (minY, maxY) = boxBoundsY()
    val nextY = (cur.y + deltaYPx / height).coerceIn(minY, maxY)
    if (kotlin.math.abs(nextY - cur.y) < 1e-4) return
    activeBox = cur.copy(y = nextY)
    syncReadingBox(PageTextStatus.READING, animated = false)
    image.markUnsettled()
    publish(PageTextStatus.READING, null)
  }

  /** How to read, with the box clamped to the view; null stops reading and turns it off. */
  fun setOptions(next: TextReadingOptions?) {
    longPress = next?.longPress ?: true
    boxStyle = next?.box
    val nextIncludeCharacters = next?.includeCharacters ?: false
    val nextScript = next?.recognition?.android?.script ?: TextScript.LATIN
    val clamped = next?.region?.let(::clampedRegion)
    if (clamped == region && nextScript == script && nextIncludeCharacters == includeCharacters) {
      syncReadingBox(animated = false)
      return
    }
    if (nextScript != script || nextIncludeCharacters != includeCharacters) {
      script = nextScript
      includeCharacters = nextIncludeCharacters
      // Words read with another script or character mode are stale.
      generation++
      pending = null
      done = null
    }
    region = clamped
    activeBox = clamped
    if (clamped == null) stop() else if (status != PageTextStatus.OFF) {
      syncReadingBox(animated = false)
      if (recognizer() == null) stop() else refresh(image.zoomState)
    }
  }

  /** Reads under the box, zooming in around the box's center when at fit; nothing without a box or an image. */
  fun start() {
    val box = region ?: return
    if (image.bitmap == null || status != PageTextStatus.OFF || recognizer() == null) return
    activeBox = box
    syncReadingBox(PageTextStatus.READING, animated = false)
    publish(PageTextStatus.READING, null)
    if (!image.isZoomed) {
      val cx = ((box.x + box.width / 2) * image.width).toFloat()
      val cy = ((box.y + box.height / 2) * image.height).toFloat()
      val target = image.moveTarget(cx, cy, cx, cy, ImageViewerView.DOUBLE_TAP_ZOOM)
      if (target != null && target != image.zoomState) {
        image.moveTo(target)
        refresh(target)
        return
      }
    }
    refresh(image.zoomState)
  }

  /** Stops reading, dropping a read in flight and the last read. */
  fun stop() {
    generation++
    pending = null
    done = null
    activeBox = region
    syncReadingBox(PageTextStatus.OFF, animated = false)
    publish(PageTextStatus.OFF, null)
  }

  private fun longPressed(x: Float, y: Float) {
    val box = region ?: return
    if (!longPress || image.bitmap == null || recognizer() == null) return
    val scale = if (image.isZoomed) image.zoomScale else ImageViewerView.DOUBLE_TAP_ZOOM
    val toX = ((box.x + box.width / 2) * image.width).toFloat()
    val toY = ((box.y + box.height / 2) * image.height).toFloat()
    val target = image.moveTarget(x, y, toX, toY, scale) ?: return
    val landY = image.mapY(y, target).toDouble()
    val (minY, maxY) = boxBoundsY(target)
    val boxY = if (image.height > 0) (landY / image.height - box.height / 2).coerceIn(minY, maxY) else box.y
    val wasReading = status != PageTextStatus.OFF
    activeBox = box.copy(y = boxY)
    syncReadingBox(PageTextStatus.READING, animated = wasReading)
    image.markUnsettled()
    image.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    publish(PageTextStatus.READING, null)
    // The read of where the image lands runs while it animates there.
    if (target != image.zoomState) image.moveTo(target)
    refresh(target)
  }

  private fun moved() {
    if (status != PageTextStatus.OFF) publish(PageTextStatus.READING, null)
  }

  private fun settled() {
    if (status != PageTextStatus.OFF) refresh(image.zoomState)
  }

  /**
   * Makes the read cover the box at [at]: places the last read's words when it covers it, waits for a read in flight
   * that will, or starts one. Only an image at rest shows a result.
   */
  private fun refresh(at: ZoomState) {
    val visible = area(at, 0f)
    if (visible == null) {
      // Nothing under the box to read.
      generation++
      pending = null
      done = null
      if (!image.isMoving) publish(PageTextStatus.READY, null)
      return
    }
    val last = done
    if (last != null && last.area.covers(visible)) {
      if (!image.isMoving) publish(PageTextStatus.READY, last.placed())
      return
    }
    if (pending?.covers(visible) == true) return
    read(area(at, MARGIN) ?: visible)
  }

  /** The recognizer for [script], shared across page readers; null, reported to [failed], when it cannot start. */
  private fun recognizer(): TextRecognizer? =
    when (val created = TextRecognizerFactory.shared(script)) {
      is TextRecognizerCreation.Ready -> created.recognizer
      is TextRecognizerCreation.Failed -> null.also { failed(created.failure) }
    }

  private fun read(area: Area) {
    val client = recognizer() ?: return stop()
    val read = ++generation
    val withCharacters = includeCharacters
    pending = area
    // A crop of the whole image is the image itself, which the view still draws, so it is copied to be recycled.
    val pixels = Bitmap.createBitmap(area.pixels, area.left, area.top, area.right - area.left, area.bottom - area.top)
      .let { if (it === area.pixels) it.copy(Bitmap.Config.ARGB_8888, false) else it }
    reads.execute {
      val capture = try { runCatching { recognize(client, pixels, withCharacters) }.getOrNull() } finally { pixels.recycle() }
      mainHandler.post {
        if (read != generation) return@post
        pending = null
        done = Read(area, capture)
        if (!image.isMoving) refresh(image.zoomState) else image.markUnsettled()
      }
    }
  }

  private fun publish(next: PageTextStatus, capture: TextCapture?) {
    // Only a placed read brings news while the status stays the same.
    if (next == status && next != PageTextStatus.READY) return
    val statusChanged = next != status
    status = next
    if (statusChanged) syncReadingBox(next, animated = false)
    val box = if (next == PageTextStatus.OFF) null else activeBox ?: region
    report(next, capture, box)
  }

  /**
   * The shown image's pixels under the active box at [at], grown by [margin] of the box's height on each side, clipped
   * to the image; null when too small to read.
   */
  private fun area(at: ZoomState, margin: Float): Area? {
    val bitmap = image.bitmap ?: return null
    val box = activeBox ?: region ?: return null
    val width = image.width.toFloat()
    val height = image.height.toFloat()
    val shown = image.shownRect(at)
    if (width <= 0f || height <= 0f || shown.isEmpty) return null
    val pad = (box.height * height).toFloat() * margin
    val view = RectF((box.x * width).toFloat() - pad, (box.y * height).toFloat() - pad,
      ((box.x + box.width) * width).toFloat() + pad, ((box.y + box.height) * height).toFloat() + pad)
    if (!view.intersect(shown)) return null
    val scaleX = bitmap.width / shown.width()
    val scaleY = bitmap.height / shown.height()
    val left = ((view.left - shown.left) * scaleX).roundToInt().coerceIn(0, bitmap.width)
    val top = ((view.top - shown.top) * scaleY).roundToInt().coerceIn(0, bitmap.height)
    val right = ((view.right - shown.left) * scaleX).roundToInt().coerceIn(left, bitmap.width)
    val bottom = ((view.bottom - shown.top) * scaleY).roundToInt().coerceIn(top, bitmap.height)
    if (right - left < MIN_SIDE || bottom - top < MIN_SIDE) return null
    return Area(bitmap, left, top, right, bottom)
  }

  /** A rectangle of [pixels], in its pixels. */
  private class Area(val pixels: Bitmap, val left: Int, val top: Int, val right: Int, val bottom: Int) {
    fun covers(other: Area) = pixels === other.pixels &&
      left <= other.left && top <= other.top && right >= other.right && bottom >= other.bottom
  }

  private inner class Read(val area: Area, val capture: TextCapture?) {
    /** [capture] with its region where [area] shows now, in fractions of the view; measured from the rounded pixels, so
     * a selection laid over it lines up with the page under it. */
    fun placed(): TextCapture? {
      val capture = capture ?: return null
      val shown = image.shownRect()
      val width = image.width.toFloat()
      val height = image.height.toFloat()
      val scaleX = area.pixels.width / shown.width()
      val scaleY = area.pixels.height / shown.height()
      return capture.copy(region = TextRegion(
        ((shown.left + area.left / scaleX) / width).toDouble(), ((shown.top + area.top / scaleY) / height).toDouble(),
        ((area.right - area.left) / scaleX / width).toDouble(), ((area.bottom - area.top) / scaleY / height).toDouble(),
      ))
    }
  }

  private companion object {
    /** Smallest crop side worth reading, in pixels. */
    const val MIN_SIDE = 16
    /** How far a read reaches past the box on each side, as a fraction of the box's height. */
    const val MARGIN = 0.5f
    const val JPEG_QUALITY = 85
    const val DEFAULT_BOX_STROKE_DP = 2f
    const val DEFAULT_BOX_RADIUS_DP = 8f
    /** Matches TextSelection's TOUCH_SLOP so word-drag detection agrees with highlight hit-testing. */
    const val WORD_HIT_SLOP = 0.015

    /** One background thread for every page's reads; a read is short and only the newest matters. */
    val reads = Executors.newSingleThreadExecutor { Thread(it, "PageTextReading").apply { isDaemon = true } }

    /** Read thread: [pixels]' words read by [client] and a JPEG of them; its region is set where it is placed. */
    fun recognize(client: TextRecognizer, pixels: Bitmap, includeCharacters: Boolean): TextCapture {
      val text = Tasks.await(client.process(InputImage.fromBitmap(pixels, 0)))
      val out = java.io.ByteArrayOutputStream()
      pixels.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
      val uri = "data:image/jpeg;base64," + android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
      val words = captureWords(recognizedLines(text), pixels.width.toFloat(), pixels.height.toFloat(), includeCharacters = includeCharacters)
      return TextCapture(uri, pixels.width.toDouble(), pixels.height.toDouble(), TextRegion(0.0, 0.0, 1.0, 1.0), words)
    }
  }
}
