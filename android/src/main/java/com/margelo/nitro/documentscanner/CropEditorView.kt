package com.margelo.nitro.documentscanner

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.os.SystemClock
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import kotlin.math.atan2
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.min

/**
 * Draws a contain-fitted upright photo with its crop, and edits the crop by touch: corners move alone, edges move both
 * of their corners, and one finger inside the crop, away from the handles, moves the whole crop once it passes the touch
 * slop or is held for a long press. While a corner is dragged, a magnifier floats above the finger, or beside it on the side away from the nearer
 * left or right edge when there is no room above, gliding between the two. Two fingers away from the handles pinch and
 * pan the photo, up to [MAX_ZOOM], a second finger abandoning a whole-crop move, and a double tap fits it again; handles
 * keep their size on screen. The edges and corners a drag moves are drawn in [activeEdgeColor] when set. Main thread
 * only.
 */
internal class CropEditorView(context: Context) : View(context) {
  /** Called with the edited corners when a drag that changed it ends. */
  var onCornersEdited: ((DoubleArray) -> Unit)? = null

  /**
   * The upright photo; the caller owns it and must clear it before recycling. A replacement keeps the zoom, so a
   * filtered copy of the same photo can take its place; call [resetZoom] for a different photo.
   */
  var bitmap: Bitmap? = null
    set(value) {
      field = value
      invalidate()
    }

  /** Fits the whole photo in the view again. */
  fun resetZoom() {
    zoom = 1f
    panX = 0f
    panY = 0f
    invalidate()
  }

  /**
   * Keeps the crop an upright rectangle: its corners move with the opposite corner fixed, and the whole crop moves, with
   * no edge handles and no pinch, pan or double-tap zoom. Turning it on fits the photo and squares the crop to its
   * bounding rectangle.
   */
  var rectangle = false
    set(value) {
      if (field == value) return
      field = value
      drag = null
      if (value) {
        corners = CropCornerEditing.boundingRectangle(corners)
        resetZoom()
      }
      invalidate()
    }

  /** ARGB color of the edges and handles. */
  var edgeColor = DEFAULT_COLOR
    set(value) {
      if (field == value) return
      field = value
      linePaint.color = value
      handlePaint.color = value
      gripPaint.color = value
      invalidate()
    }

  /** ARGB color of the edges and corner handles a drag moves; null keeps [edgeColor]. */
  var activeEdgeColor: Int? = null
    set(value) {
      if (field == value) return
      field = value
      if (value != null) {
        activeLinePaint.color = value
        activeGripPaint.color = value
        activeHandlePaint.color = value
      }
      invalidate()
    }

  /** The crop in normalized upright coordinates. */
  var corners: DoubleArray = CropCornerEditing.FULL_FRAME
    private set

  /** Replaces a validated in-frame crop and cancels a drag in progress. */
  fun replaceCorners(value: DoubleArray) {
    requireInput(NativeCornerGeometry.editor(value)) { "Crop corners must form a valid in-frame document outline." }
    corners = if (rectangle) CropCornerEditing.boundingRectangle(value) else value.copyOf()
    drag = null
    invalidate()
  }

  /** What a drag moves: one corner, one edge, or the whole crop. */
  private enum class Target { CORNER, EDGE, CROP }

  /**
   * [start] is the corners before the touch, [base] the corners after snapping the handle under the finger. A whole-crop
   * drag moves once the finger passes the touch slop or is held for a long press.
   */
  private class Drag(
    val target: Target,
    val index: Int,
    val pointerId: Int,
    val downX: Float,
    val downY: Float,
    val start: DoubleArray,
    val base: DoubleArray,
  ) {
    var moving = target != Target.CROP
    /** The sequence's second tap landed on this drag; it fits the photo if the crop never moved. */
    var doubleTapped = false
  }

  /** What the current touch sequence does, chosen by where its first finger lands. */
  private enum class Gesture { HANDLE, VIEW }

  private var gesture = Gesture.HANDLE
  private var drag: Drag? = null
  // The photo's scale over its contain fit, and its center's offset from the view's center, in pixels.
  private var zoom = 1f
  private var panX = 0f
  private var panY = 0f
  // The last multi-touch centroid, independent of whether a pinch has started. NaN with fewer than two fingers.
  private var focusX = Float.NaN
  private var focusY = Float.NaN
  private val scaleDetector = ScaleGestureDetector(
    context,
    object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
      override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
        parent?.requestDisallowInterceptTouchEvent(true)
        return true
      }

      override fun onScale(detector: ScaleGestureDetector): Boolean {
        val next = (zoom * detector.scaleFactor).coerceIn(1f, MAX_ZOOM)
        // Translation is already applied by pan(); scale around the current focus without counting it twice.
        val ratio = next / zoom
        val centerX = width / 2f + panX
        val centerY = height / 2f + panY
        panX = detector.focusX - (detector.focusX - centerX) * ratio - width / 2f
        panY = detector.focusY - (detector.focusY - centerY) * ratio - height / 2f
        zoom = next
        invalidate()
        return true
      }
    },
  ).apply { isQuickScaleEnabled = false }
  private val tapDetector = GestureDetector(
    context,
    object : GestureDetector.SimpleOnGestureListener() {
      override fun onDoubleTap(event: MotionEvent): Boolean {
        // A second tap that starts a whole-crop drag fits the photo only if it lifts without moving the crop.
        val current = drag
        if (current != null) current.doubleTapped = true else resetZoom()
        return true
      }
    },
  )
  private var fingerX = 0f
  private var fingerY = 0f
  // The magnifier's drawn center, eased toward its target each frame; NaN until the first frame of a drag.
  private var magnifierX = Float.NaN
  private var magnifierY = Float.NaN
  private var lastFrameMs = 0L

  private val density = resources.displayMetrics.density
  private val grabSlop = GRAB_SLOP * density
  /** Starts a held whole-crop drag that has not moved yet. */
  private val hold = Runnable {
    val current = drag ?: return@Runnable
    if (current.target != Target.CROP || current.moving) return@Runnable
    current.moving = true
    invalidate()
  }
  private val content = RectF()
  private val path = Path()
  private val circle = Path()
  private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
  private val activePath = Path()
  private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = DEFAULT_COLOR
    style = Paint.Style.STROKE
    strokeJoin = Paint.Join.ROUND
    strokeCap = Paint.Cap.ROUND
  }
  private val activeLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeJoin = Paint.Join.ROUND
    strokeCap = Paint.Cap.ROUND
  }
  private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = DEFAULT_COLOR
    style = Paint.Style.STROKE
    strokeWidth = 2 * density
  }
  private val gripPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = DEFAULT_COLOR }
  private val activeGripPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val activeHandlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 2 * density
  }
  private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.WHITE
    style = Paint.Style.STROKE
    strokeWidth = 2 * density
  }
  private val crosshairPaint = Paint().apply {
    color = CROSSHAIR_COLOR
    strokeWidth = density
  }

  override fun onDraw(canvas: Canvas) {
    val source = bitmap ?: return
    if (!fitContent(source)) return
    canvas.drawBitmap(source, null, content, bitmapPaint)
    val active = activeEdges()
    drawOutline(canvas, 2 * density, active)
    if (!rectangle) {
      for (index in 0 until 4) drawEdgeGrip(canvas, index, if (active.covers(index)) activeGripPaint else gripPaint)
    }
    val moved = activeCorners()
    for (index in 0 until 4) {
      val paint = if (moved.covers(index)) activeHandlePaint else handlePaint
      canvas.drawCircle(viewX(index), viewY(index), CORNER_RADIUS * density, paint)
    }
    drag?.takeIf { it.target == Target.CORNER }?.let { drawMagnifier(canvas, source, it.index, active) }
  }

  /** The first edge a drag moves and how many follow it clockwise; empty without a drag or [activeEdgeColor]. */
  private fun activeEdges(): IntRange {
    val current = drag ?: return IntRange.EMPTY
    if (activeEdgeColor == null || !current.moving) return IntRange.EMPTY
    return when (current.target) {
      Target.CORNER -> (current.index + 3).let { it until it + 2 }
      Target.EDGE -> current.index..current.index
      Target.CROP -> 0 until 4
    }
  }

  /** The first corner a drag moves and how many follow it clockwise; empty without a drag or [activeEdgeColor]. */
  private fun activeCorners(): IntRange {
    val current = drag ?: return IntRange.EMPTY
    if (activeEdgeColor == null || !current.moving) return IntRange.EMPTY
    return when (current.target) {
      Target.CORNER -> current.index..current.index
      Target.EDGE -> current.index..current.index + 1
      Target.CROP -> 0 until 4
    }
  }

  /**
   * The crop's outline at [width]: the [active] edges, numbered from 0 and wrapping, in the active paint and the rest in
   * the base paint, each edge drawn once so a translucent color is not blended with the other.
   */
  private fun drawOutline(canvas: Canvas, width: Float, active: IntRange) {
    val first = if (active.isEmpty()) 0 else active.last + 1
    edgeRun(path, first, 4 - active.count())
    linePaint.strokeWidth = width
    canvas.drawPath(path, linePaint)
    if (active.isEmpty()) return
    edgeRun(activePath, active.first, active.count())
    activeLinePaint.strokeWidth = width
    canvas.drawPath(activePath, activeLinePaint)
  }

  /** Sets [target] to [count] edges clockwise from corner [first], closed when all four. */
  private fun edgeRun(target: Path, first: Int, count: Int) {
    target.rewind()
    if (count == 0) return
    target.moveTo(viewX(first % 4), viewY(first % 4))
    for (edge in first until first + count) target.lineTo(viewX((edge + 1) % 4), viewY((edge + 1) % 4))
    if (count == 4) target.close()
  }

  /** Whether this run of edges, wrapping past the last, includes [edge]. */
  private fun IntRange.covers(edge: Int) = !isEmpty() && (edge - first).mod(4) < count()

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      val source = bitmap ?: return false
      if (!fitContent(source)) return false
      gesture = if (handleAt(event.x, event.y) == null && !insideCrop(event.x, event.y)) Gesture.VIEW else Gesture.HANDLE
    }
    // A rectangle crop never zooms; a touch away from its corners and outside it does nothing.
    if (gesture == Gesture.VIEW && rectangle) return false
    if (gesture == Gesture.HANDLE && drag?.target == Target.CROP) {
      tapDetector.onTouchEvent(event)
      // A second finger turns a whole-crop move into a pinch, returning the crop; a rectangle crop has no pinch.
      if (event.actionMasked == MotionEvent.ACTION_POINTER_DOWN && !rectangle) {
        corners = drag!!.start
        drag = null
        removeCallbacks(hold)
        gesture = Gesture.VIEW
        pan(event)
        scaleDetector.onTouchEvent(event)
        invalidate()
        return true
      }
    }
    if (gesture == Gesture.VIEW) {
      pan(event)
      scaleDetector.onTouchEvent(event)
      tapDetector.onTouchEvent(event)
      return true
    }
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        val handle = handleAt(event.x, event.y)
        if (handle == null) {
          val start = corners.copyOf()
          drag = Drag(Target.CROP, 0, event.getPointerId(0), event.x, event.y, start, start)
          parent?.requestDisallowInterceptTouchEvent(true)
          removeCallbacks(hold)
          postDelayed(hold, GRAB_HOLD)
          // The whole-crop drag shares the photo's double tap.
          tapDetector.onTouchEvent(event)
          return true
        }
        // A handle press ends any tap sequence, so it never completes a double tap.
        val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
        tapDetector.onTouchEvent(cancel)
        cancel.recycle()
        val start = corners.copyOf()
        // The grabbed corner, or the middle of the grabbed edge, jumps under the finger at once.
        val (corner, index) = handle
        val snapped = when {
          corner && rectangle ->
            CropCornerEditing.moveRectangleCorner(start, index, normalizedX(event.x), normalizedY(event.y))
          corner -> CropCornerEditing.moveCorner(start, index, normalizedX(event.x), normalizedY(event.y))
          else -> CropCornerEditing.moveEdge(
            start, index,
            (event.x - midX(index)) / content.width().toDouble(),
            (event.y - midY(index)) / content.height().toDouble(),
          )
        } ?: start
        corners = snapped
        val target = if (corner) Target.CORNER else Target.EDGE
        drag = Drag(target, index, event.getPointerId(0), event.x, event.y, start, snapped)
        fingerX = event.x
        fingerY = event.y
        magnifierX = Float.NaN
        parent?.requestDisallowInterceptTouchEvent(true)
        invalidate()
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val current = drag ?: return false
        val pointer = event.findPointerIndex(current.pointerId)
        if (pointer < 0) return true
        fingerX = event.getX(pointer)
        fingerY = event.getY(pointer)
        if (!current.moving) {
          if (hypot(fingerX - current.downX, fingerY - current.downY) <= grabSlop) return true
          current.moving = true
        }
        val dx = (fingerX - current.downX) / content.width().toDouble()
        val dy = (fingerY - current.downY) / content.height().toDouble()
        val start = current.base
        val x = start[current.index * 2] + dx
        val y = start[current.index * 2 + 1] + dy
        val next = when (current.target) {
          Target.CORNER -> if (rectangle) {
            CropCornerEditing.moveRectangleCorner(start, current.index, x, y)
          } else {
            CropCornerEditing.moveCorner(start, current.index, x, y)
          }
          Target.EDGE -> CropCornerEditing.moveEdge(start, current.index, dx, dy)
          Target.CROP -> CropCornerEditing.translate(start, dx, dy)
        }
        // An invalid move keeps the last valid corners.
        if (next != null) corners = next
        invalidate()
        return true
      }
      MotionEvent.ACTION_POINTER_UP -> {
        val current = drag ?: return false
        if (event.getPointerId(event.actionIndex) == current.pointerId) endDrag(current)
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        drag?.let { endDrag(it, lifted = event.actionMasked == MotionEvent.ACTION_UP) }
        return true
      }
    }
    return drag != null
  }

  /** Pans on two-finger movement even when finger spacing stays constant; pointer changes only rebase the focus. */
  private fun pan(event: MotionEvent) {
    val action = event.actionMasked
    val leaving = if (action == MotionEvent.ACTION_POINTER_UP) event.actionIndex else -1
    val count = event.pointerCount - if (leaving >= 0) 1 else 0
    if (count < 2 || action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
      focusX = Float.NaN
      focusY = Float.NaN
      if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
        parent?.requestDisallowInterceptTouchEvent(false)
      }
      return
    }
    var x = 0f
    var y = 0f
    for (index in 0 until event.pointerCount) {
      if (index == leaving) continue
      x += event.getX(index)
      y += event.getY(index)
    }
    x /= count
    y /= count
    if (action == MotionEvent.ACTION_MOVE && !focusX.isNaN()) {
      panX += x - focusX
      panY += y - focusY
      invalidate()
    }
    focusX = x
    focusY = y
    parent?.requestDisallowInterceptTouchEvent(true)
  }

  /** Ends [current]; a [lifted] double tap that never moved the crop fits the photo, a cancelled one does not. */
  private fun endDrag(current: Drag, lifted: Boolean = true) {
    drag = null
    removeCallbacks(hold)
    if (lifted && current.doubleTapped && !current.moving) resetZoom()
    invalidate()
    if (!current.start.contentEquals(corners)) onCornersEdited?.invoke(corners.copyOf())
  }

  /** The corner within reach of the touch, nearest first, otherwise the nearest edge midpoint within reach. */
  private fun handleAt(x: Float, y: Float): Pair<Boolean, Int>? {
    val reach = TOUCH_RADIUS * density
    val corner = (0 until 4).minBy { hypot(viewX(it) - x, viewY(it) - y) }
    if (hypot(viewX(corner) - x, viewY(corner) - y) <= reach) return true to corner
    if (rectangle) return null
    val edge = (0 until 4).minBy { hypot(midX(it) - x, midY(it) - y) }
    if (hypot(midX(edge) - x, midY(edge) - y) <= reach) return false to edge
    return null
  }

  /** Whether ([x], [y]) lies inside the crop's outline. */
  private fun insideCrop(x: Float, y: Float): Boolean {
    var inside = false
    for (index in 0 until 4) {
      val next = (index + 1) % 4
      val ay = viewY(index)
      val by = viewY(next)
      if ((ay > y) != (by > y) && x < viewX(index) + (y - ay) / (by - ay) * (viewX(next) - viewX(index))) inside = !inside
    }
    return inside
  }

  private fun drawEdgeGrip(canvas: Canvas, index: Int, paint: Paint) {
    val next = (index + 1) % 4
    val angle = Math.toDegrees(atan2((viewY(next) - viewY(index)).toDouble(), (viewX(next) - viewX(index)).toDouble()))
    canvas.save()
    canvas.translate(midX(index), midY(index))
    canvas.rotate(angle.toFloat())
    val halfWidth = GRIP_LENGTH / 2 * density
    val halfHeight = GRIP_THICKNESS / 2 * density
    canvas.drawRoundRect(-halfWidth, -halfHeight, halfWidth, halfHeight, halfHeight, halfHeight, paint)
    canvas.restore()
  }

  private fun drawMagnifier(canvas: Canvas, source: Bitmap, index: Int, active: IntRange) {
    val radius = MAGNIFIER_SIZE / 2 * density
    val margin = MAGNIFIER_MARGIN * density
    val offset = (FINGER_CLEARANCE + MAGNIFIER_SIZE / 2) * density
    // Above the finger; without room there, level with it on the side away from the nearer left or right edge.
    val above = fingerY - offset >= radius + margin
    val side = if (fingerX < width / 2f) 1 else -1
    val targetX = (if (above) fingerX else fingerX + side * offset).coerceIn(radius + margin, width - radius - margin)
    val targetY = (if (above) fingerY - offset else fingerY).coerceIn(radius + margin, height - radius - margin)
    val now = SystemClock.uptimeMillis()
    if (magnifierX.isNaN()) {
      magnifierX = targetX
      magnifierY = targetY
    } else {
      val step = 1f - exp(-(now - lastFrameMs).coerceIn(0L, 100L) / GLIDE_MS).toFloat()
      magnifierX += (targetX - magnifierX) * step
      magnifierY += (targetY - magnifierY) * step
    }
    lastFrameMs = now
    if (hypot(targetX - magnifierX, targetY - magnifierY) > 0.5f) postInvalidateOnAnimation()

    val pointX = viewX(index)
    val pointY = viewY(index)
    circle.rewind()
    circle.addCircle(magnifierX, magnifierY, radius, Path.Direction.CW)
    canvas.save()
    canvas.clipPath(circle)
    canvas.drawColor(Color.BLACK)
    canvas.translate(magnifierX, magnifierY)
    // The zoom already enlarges the photo, so the magnifier adds only what keeps its total near MAGNIFICATION.
    val magnification = (MAGNIFICATION / zoom).coerceAtLeast(MIN_MAGNIFICATION)
    canvas.scale(magnification, magnification)
    canvas.translate(-pointX, -pointY)
    canvas.drawBitmap(source, null, content, bitmapPaint)
    drawOutline(canvas, 2 * density / magnification, active)
    canvas.restore()
    canvas.drawCircle(magnifierX, magnifierY, radius, borderPaint)
    val arm = CROSSHAIR / 2 * density
    canvas.drawLine(magnifierX - arm, magnifierY, magnifierX + arm, magnifierY, crosshairPaint)
    canvas.drawLine(magnifierX, magnifierY - arm, magnifierX, magnifierY + arm, crosshairPaint)
  }

  /**
   * Places the photo: contain-fitted, scaled by [zoom], and panned no further than keeps the view covered along each
   * axis the zoomed photo fills, centered along the others. False until the view and photo have a size.
   */
  private fun fitContent(source: Bitmap): Boolean {
    if (width <= 0 || height <= 0 || source.width <= 0 || source.height <= 0) return false
    val scale = min(width / source.width.toFloat(), height / source.height.toFloat()) * zoom
    val contentWidth = source.width * scale
    val contentHeight = source.height * scale
    val reachX = maxOf(0f, (contentWidth - width) / 2)
    val reachY = maxOf(0f, (contentHeight - height) / 2)
    panX = panX.coerceIn(-reachX, reachX)
    panY = panY.coerceIn(-reachY, reachY)
    val centerX = width / 2f + panX
    val centerY = height / 2f + panY
    content.set(centerX - contentWidth / 2, centerY - contentHeight / 2, centerX + contentWidth / 2, centerY + contentHeight / 2)
    return true
  }

  private fun normalizedX(x: Float) = ((x - content.left) / content.width()).toDouble()
  private fun normalizedY(y: Float) = ((y - content.top) / content.height()).toDouble()
  private fun viewX(index: Int) = content.left + corners[index * 2].toFloat() * content.width()
  private fun viewY(index: Int) = content.top + corners[index * 2 + 1].toFloat() * content.height()
  private fun midX(index: Int) = (viewX(index) + viewX((index + 1) % 4)) / 2
  private fun midY(index: Int) = (viewY(index) + viewY((index + 1) % 4)) / 2

  companion object {
    val DEFAULT_COLOR = Color.parseColor("#38D6A8")
    val CROSSHAIR_COLOR = Color.parseColor("#FF3B30")
    // Sizes in dp. Touch reach gives 44 dp targets; the visible handle stays on the actual coordinate.
    const val TOUCH_RADIUS = 22f
    const val CORNER_RADIUS = 12f
    const val GRIP_LENGTH = 26f
    const val GRIP_THICKNESS = 6f
    const val MAGNIFIER_SIZE = 120f
    const val MAGNIFIER_MARGIN = 12f
    /** Gap between the finger and the magnifier's edge. */
    const val FINGER_CLEARANCE = 40f
    const val CROSSHAIR = 24f
    /** The magnifier's scale over the contain fit. */
    const val MAGNIFICATION = 3f
    /** The least the magnifier enlarges the zoomed photo, so it still reads as a magnifier. */
    const val MIN_MAGNIFICATION = 1.5f
    /** Time constant of the magnifier's glide toward its target, in milliseconds. */
    const val GLIDE_MS = 70.0
    /** Largest scale over the contain fit. */
    const val MAX_ZOOM = 5f
    /** A finger inside the crop moves it once it travels this far, in dp, or is held for [GRAB_HOLD]. */
    const val GRAB_SLOP = 5f
    /** In milliseconds. */
    const val GRAB_HOLD = 100L
  }
}
