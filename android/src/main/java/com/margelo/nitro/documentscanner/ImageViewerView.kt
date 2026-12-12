package com.margelo.nitro.documentscanner

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.view.GestureDetector
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewConfiguration
import android.view.animation.DecelerateInterpolator
import kotlin.math.hypot

/**
 * Draws a contain-fitted upright image that pinches and pans up to [MAX_ZOOM]; a double tap zooms to
 * [DOUBLE_TAP_ZOOM] around the tapped point, or back to the fit. The pan stops at the image's edges. A new image can
 * fade in over the shown one, each drawn in its own layout. A long press is reported, not acted on, and so is a double
 * tap; [onTransform] and [onSettle] tell when the image moves and when it comes to rest. Main thread only.
 */
internal class ImageViewerView(context: Context) : View(context) {
  /** The upright image; the caller owns it and must clear it before recycling. */
  var bitmap: Bitmap? = null
    set(value) {
      field = value
      relayout()
      invalidate()
      pixelsChanged()
    }

  /** Whether the image is scaled past the fit. */
  val isZoomed: Boolean
    get() = zoom.state.zoom > 1f

  /** The scale over the fit, from 1. */
  val zoomScale: Float
    get() = zoom.state.zoom

  /** Called when [zoomScale] changes, by a gesture, an animation or a reset. */
  var onZoom: ((scale: Float) -> Unit)? = null

  /** Called on a long press at ([x], [y]), in view pixels. */
  var onLongPress: ((x: Float, y: Float) -> Unit)? = null

  /** Called on a single tap at ([x], [y]), in normalized 0..1 view coordinates. */
  var onTap: ((x: Double, y: Double) -> Unit)? = null

  /** Whether ([x], [y]), in view pixels, hits a detected word; touches on words drag-select instead of panning. */
  var isPointOnWord: ((x: Float, y: Float) -> Boolean)? = null

  /** Continuous word drag-selection events in normalized 0..1 view coordinates. */
  var onLongPressDrag: ((phase: LongPressDragPhase, x: Double, y: Double) -> Unit)? = null

  /** Called before panning vertically; returns remaining [dy] after any consumer (like an edge-shifted reading box) uses it. */
  var onBeforePan: ((dy: Float) -> Float)? = null

  /** Called after panning when vertical drag could not be consumed because the image hit its top or bottom edge. */
  var onAfterPan: ((unconsumedDy: Float) -> Unit)? = null

  /** Called on a double tap, before its zoom starts. */
  var onDoubleTap: (() -> Unit)? = null

  /** Called when the zoom or pan changes, by a gesture, an animation or a reset. */
  var onTransform: (() -> Unit)? = null

  /**
   * Called when the image comes to rest after moving: the touch that moved it lifts, or its animation ends without a
   * new touch; and when its pixels or the view's size change while at rest.
   */
  var onSettle: (() -> Unit)? = null

  /** Whether a finger is down or a zoom animation runs. */
  val isMoving: Boolean
    get() = touching || animator?.isStarted == true

  /** The zoom and pan now. */
  val zoomState: ZoomState
    get() = zoom.state

  /** Where the image is drawn at [at], in view pixels; empty before the image and the view have a size. */
  fun shownRect(at: ZoomState = zoom.state): RectF =
    if (!laidOut) RectF() else RectF(zoom.leftAt(at), zoom.topAt(at), zoom.leftAt(at) + zoom.widthAt(at), zoom.topAt(at) + zoom.heightAt(at))

  /** Thread-safe snapshot of where the image is currently drawn inside this view, in dp. */
  @Volatile var imageFrame: ImageFrame? = null
    private set

  /** Called on the main thread whenever [imageFrame] changes. */
  var onImageFrame: ((ImageFrame?) -> Unit)? = null

  /**
   * [scale], with the image point under ([x], [y]) moved to ([toX], [toY]) as far as the image's edges allow; null
   * before the image and the view have a size.
   */
  fun moveTarget(x: Float, y: Float, toX: Float, toY: Float, scale: Float): ZoomState? =
    if (laidOut) zoom.moveTarget(x, y, toX, toY, scale) else null

  /** Animates to [target]; it settles once there. */
  fun moveTo(target: ZoomState) = animateTo(target)

  /** Updates the native reading-box outline stroke width and corner radius, in dp. */
  fun setReadingBoxStyle(strokeWidthDp: Float, radiusDp: Float) {
    val density = resources.displayMetrics.density
    val nextStroke = strokeWidthDp.coerceAtLeast(0f) * density
    val nextRadius = radiusDp.coerceAtLeast(0f) * density
    if (boxPaint.strokeWidth == nextStroke && boxRadius == nextRadius) return
    boxPaint.strokeWidth = nextStroke
    boxRadius = nextRadius
    if (readingBox != null) invalidate()
  }

  /** Sets the native reading-box outline in normalized 0..1 view coordinates and ARGB color; null hides it. */
  fun setReadingBox(next: TextRegion?, color: Int = DEFAULT_BOX_COLOR, animated: Boolean = false) {
    val colorChanged = boxPaint.color != color
    boxPaint.color = color
    boxAnimator?.cancel()
    boxAnimator = null
    val start = readingBox
    if (next == null || !animated || start == null || start == next) {
      if (readingBox != next || colorChanged) {
        readingBox = next
        invalidate()
      }
      return
    }
    boxAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = ANIMATION_MS
      interpolator = DecelerateInterpolator()
      addUpdateListener {
        val t = (it.animatedValue as Float).toDouble()
        readingBox = TextRegion(
          start.x + (next.x - start.x) * t,
          start.y + (next.y - start.y) * t,
          start.width + (next.width - start.width) * t,
          start.height + (next.height - start.height) * t,
        )
        invalidate()
      }
      addListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) { boxAnimator = null }
      })
      start()
    }
  }

  /** Smoothly pans and zooms so [region] (normalized 0..1 page coordinates) is centered in the view. */
  fun focusRegion(region: TextRegion) {
    if (!laidOut) return
    val normX = (region.x + region.width / 2.0).toFloat().coerceIn(0f, 1f)
    val normY = (region.y + region.height / 2.0).toFloat().coerceIn(0f, 1f)
    val scale = maxOf(zoomScale, DOUBLE_TAP_ZOOM)
    val target = zoom.focusTarget(normX, normY, width / 2f, height / 2f, scale)
    if (target != zoom.state) animateTo(target)
  }

  /** Where the image point currently at view pixel [y] lands at [target]. */
  fun mapY(y: Float, target: ZoomState): Float = if (laidOut) zoom.mapY(y, target) else y

  /** Called when the view becomes visible: attached, shown, and in a visible window. */
  var onVisible: (() -> Unit)? = null
  var onHidden: (() -> Unit)? = null

  /** Called when the view joins a window, as when a pager or list brings its page into its window. */
  var onAttach: (() -> Unit)? = null

  /** Called when the view leaves its window, as when a pager or list moves its page out of its window. */
  var onDetach: (() -> Unit)? = null

  /** Fits the whole image in the view again. */
  fun resetZoom() {
    animator?.cancel()
    setZoom(ZoomState.FIT)
    invalidate()
  }

  /** Clears the image, with any fade under it and any zoom animation, back at the fit. */
  fun clearImage() {
    fade?.end()
    underneath = null
    bitmap = null
    resetZoom()
  }

  /**
   * Shows [next], fading it in over the shown image, which stays opaque where it is drawn now and goes once the fade
   * ends, so the page never shows through. [fit] returns the zoom to the fit. A hidden view swaps at once.
   */
  fun fadeIn(next: Bitmap, fit: Boolean, finished: () -> Unit = {}) {
    val previous = bitmap
    fade?.end()
    if (previous != null && previous !== next && laidOut && isShown) {
      underneath = previous
      underneathRect.set(zoom.left, zoom.top, zoom.left + zoom.width, zoom.top + zoom.height)
      fadeProgress = 0f
      fade = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = FADE_MS
        addUpdateListener {
          fadeProgress = it.animatedValue as Float
          invalidate()
        }
        addListener(object : AnimatorListenerAdapter() {
          override fun onAnimationEnd(animation: Animator) {
            underneath = null
            fade = null
            finished()
            invalidate()
          }
        })
        start()
      }
    } else finished()
    bitmap = next
    if (fit) resetZoom()
  }

  private val zoom = ImageZoom(MAX_ZOOM)
  private var animator: ValueAnimator? = null
  private var boxAnimator: ValueAnimator? = null
  private var readingBox: TextRegion? = null
  private val boxRect = RectF()
  private val boxPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    color = DEFAULT_BOX_COLOR
    strokeWidth = 2f * resources.displayMetrics.density
  }
  private var boxRadius = 8f * resources.displayMetrics.density
  private var fade: ValueAnimator? = null
  /** The previous image under a fade, drawn in [underneathRect]; it is no longer the caller's to recycle. */
  private var underneath: Bitmap? = null
  private val underneathRect = RectF()
  private var fadeProgress = 1f
  private var reportedScale = 1f
  /** A finger is down. */
  private var touching = false
  /** Current touch began on a detected word. */
  private var downOnWord = false
  private var downX = 0f
  private var downY = 0f
  /** A word drag-selection owns this touch until lift, cancel, or a second finger. */
  private var wordDragging = false
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  /** The image moved, or its pixels changed, since it last settled. */
  private var unsettled = false
  private val content = RectF()
  /** The fit is computed when the bitmap or the view size changes, not per frame; false while either is empty. */
  private var laidOut = false
  private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)

  private val scaleDetector = ScaleGestureDetector(
    context,
    object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
      override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
        parent?.requestDisallowInterceptTouchEvent(true)
        return true
      }

      override fun onScale(detector: ScaleGestureDetector): Boolean {
        val before = zoom.state
        zoom.scaleAround(detector.scaleFactor, detector.focusX, detector.focusY)
        zoomUpdated()
        if (zoom.state != before) transformed()
        invalidate()
        return true
      }
    },
  ).apply { isQuickScaleEnabled = false }

  private val gestureDetector = GestureDetector(
    context,
    object : GestureDetector.SimpleOnGestureListener() {
      override fun onDown(event: MotionEvent): Boolean = true

      // Follows the focus of all fingers, so two fingers also pan while they pinch.
      override fun onScroll(first: MotionEvent?, event: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
        if (downOnWord && event.pointerCount == 1) return true
        val dx = -distanceX
        val rawDy = -distanceY
        val dy = onBeforePan?.invoke(rawDy) ?: rawDy
        val before = zoom.state
        zoom.panBy(dx, dy)
        val consumedDy = zoom.state.panY - before.panY
        val unconsumedDy = dy - consumedDy
        if (zoom.state != before) transformed()
        if (unconsumedDy != 0f) onAfterPan?.invoke(unconsumedDy)
        invalidate()
        return true
      }

      override fun onDoubleTap(event: MotionEvent): Boolean {
        this@ImageViewerView.onDoubleTap?.invoke()
        animateTo(zoom.doubleTapTarget(event.x, event.y, DOUBLE_TAP_ZOOM))
        return true
      }

      override fun onSingleTapUp(event: MotionEvent): Boolean {
        if (width > 0 && height > 0) {
          this@ImageViewerView.onTap?.invoke(event.x.toDouble() / width, event.y.toDouble() / height)
        }
        return true
      }

      override fun onLongPress(event: MotionEvent) {
        if (downOnWord && width > 0 && height > 0) {
          wordDragging = true
          parent?.requestDisallowInterceptTouchEvent(true)
          performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
          onLongPressDrag?.invoke(LongPressDragPhase.START, event.x.toDouble() / width, event.y.toDouble() / height)
          return
        }
        this@ImageViewerView.onLongPress?.invoke(event.x, event.y)
      }
    },
  )

  override fun onSizeChanged(width: Int, height: Int, oldWidth: Int, oldHeight: Int) {
    relayout()
    pixelsChanged()
  }

  override fun onDraw(canvas: Canvas) {
    val previous = underneath
    if (previous != null) {
      canvas.drawBitmap(previous, null, underneathRect, bitmapPaint)
      bitmapPaint.alpha = (fadeProgress * 255).toInt()
    }
    val source = bitmap
    if (source != null && laidOut) {
      content.set(zoom.left, zoom.top, zoom.left + zoom.width, zoom.top + zoom.height)
      canvas.drawBitmap(source, null, content, bitmapPaint)
    }
    bitmapPaint.alpha = 255
    val box = readingBox
    if (box != null && width > 0 && height > 0 && boxPaint.strokeWidth > 0f && (boxPaint.color ushr 24) != 0) {
      val inset = boxPaint.strokeWidth / 2f
      boxRect.set(
        (box.x * width).toFloat() + inset,
        (box.y * height).toFloat() + inset,
        ((box.x + box.width) * width).toFloat() - inset,
        ((box.y + box.height) * height).toFloat() - inset,
      )
      canvas.drawRoundRect(boxRect, boxRadius, boxRadius, boxPaint)
    }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
      if (wordDragging) {
        wordDragging = false
        downOnWord = false
        val nx = if (width > 0) event.x.toDouble() / width else 0.0
        val ny = if (height > 0) event.y.toDouble() / height else 0.0
        onLongPressDrag?.invoke(LongPressDragPhase.CANCEL, nx, ny)
      } else {
        downOnWord = false
      }
    }
    if (wordDragging) {
      val nx = if (width > 0) event.x.toDouble() / width else 0.0
      val ny = if (height > 0) event.y.toDouble() / height else 0.0
      when (event.actionMasked) {
        MotionEvent.ACTION_MOVE -> onLongPressDrag?.invoke(LongPressDragPhase.MOVE, nx, ny)
        MotionEvent.ACTION_UP -> {
          wordDragging = false
          downOnWord = false
          touching = false
          parent?.requestDisallowInterceptTouchEvent(false)
          onLongPressDrag?.invoke(LongPressDragPhase.END, nx, ny)
        }
        MotionEvent.ACTION_CANCEL -> {
          wordDragging = false
          downOnWord = false
          touching = false
          parent?.requestDisallowInterceptTouchEvent(false)
          onLongPressDrag?.invoke(LongPressDragPhase.CANCEL, nx, ny)
        }
      }
      return true
    }
    // A new touch stops a running zoom animation. This must come before the detectors: on a second tap, GestureDetector
    // calls onDoubleTap before onDown, so cancelling in onDown would stop the animation the double tap just started.
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      animator?.cancel()
      downOnWord = isPointOnWord?.invoke(event.x, event.y) == true
      downX = event.x
      downY = event.y
      if (downOnWord) parent?.requestDisallowInterceptTouchEvent(true)
    }
    if (downOnWord && event.actionMasked == MotionEvent.ACTION_MOVE && event.pointerCount == 1 &&
      hypot(event.x - downX, event.y - downY) > touchSlop && width > 0 && height > 0
    ) {
      wordDragging = true
      parent?.requestDisallowInterceptTouchEvent(true)
      val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
      gestureDetector.onTouchEvent(cancel)
      cancel.recycle()
      onLongPressDrag?.invoke(LongPressDragPhase.START, downX.toDouble() / width, downY.toDouble() / height)
      onLongPressDrag?.invoke(LongPressDragPhase.MOVE, event.x.toDouble() / width, event.y.toDouble() / height)
      return true
    }
    scaleDetector.onTouchEvent(event)
    gestureDetector.onTouchEvent(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        touching = true
        // A zoomed image keeps one-finger drags from a scrolling parent.
        if (isZoomed) parent?.requestDisallowInterceptTouchEvent(true)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        downOnWord = false
        touching = false
        parent?.requestDisallowInterceptTouchEvent(false)
        settle()
      }
    }
    return true
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    onAttach?.invoke()
  }

  override fun onDetachedFromWindow() {
    animator?.cancel()
    boxAnimator?.cancel()
    fade?.end()
    super.onDetachedFromWindow()
    onDetach?.invoke()
  }

  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    if (isVisible) onVisible?.invoke() else onHidden?.invoke()
  }

  private fun relayout() {
    val source = bitmap
    laidOut = source != null &&
      zoom.layout(width.toFloat(), height.toFloat(), source.width.toFloat(), source.height.toFloat())
    updateImageFrame()
  }

  private fun updateImageFrame() {
    val density = resources.displayMetrics.density
    val next = if (!laidOut || width <= 0 || height <= 0 || density <= 0f) null else {
      val r = shownRect()
      ImageFrame(
        (r.left / density).toDouble(),
        (r.top / density).toDouble(),
        (r.width() / density).toDouble(),
        (r.height() / density).toDouble(),
      )
    }
    if (next == imageFrame) return
    imageFrame = next
    onImageFrame?.invoke(next)
  }

  private fun setZoom(state: ZoomState) {
    val before = zoom.state
    zoom.set(state)
    zoomUpdated()
    if (zoom.state != before) transformed()
  }

  /** Marks the view unsettled so [onSettle] fires when the current touch lifts. */
  fun markUnsettled() {
    unsettled = true
  }

  private fun transformed() {
    updateImageFrame()
    unsettled = true
    onTransform?.invoke()
  }

  /** New pixels or a new size: whatever was read from the image is stale once it rests. */
  private fun pixelsChanged() {
    unsettled = true
    settle()
  }

  /** Reports [onSettle] once nothing moves the image: no finger down and no animation running. */
  private fun settle() {
    if (!unsettled || isMoving) return
    unsettled = false
    onSettle?.invoke()
  }

  private fun zoomUpdated() {
    if (zoomScale == reportedScale) return
    reportedScale = zoomScale
    onZoom?.invoke(reportedScale)
  }

  private fun animateTo(target: ZoomState) {
    animator?.cancel()
    val start = zoom.state
    animator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = ANIMATION_MS
      interpolator = DecelerateInterpolator()
      addUpdateListener {
        val t = it.animatedValue as Float
        setZoom(
          ZoomState(
            start.zoom + (target.zoom - start.zoom) * t,
            start.panX + (target.panX - start.panX) * t,
            start.panY + (target.panY - start.panY) * t,
          ),
        )
        invalidate()
      }
      addListener(object : AnimatorListenerAdapter() {
        private var cancelled = false
        override fun onAnimationCancel(animation: Animator) { cancelled = true }
        // A cancelled animation was stopped by a new touch, which settles when it lifts.
        override fun onAnimationEnd(animation: Animator) { if (!cancelled) post(::settle) }
      })
      start()
    }
  }

  internal companion object {
    /** Largest scale over the contain fit. */
    private const val MAX_ZOOM = 5f
    const val DOUBLE_TAP_ZOOM = 2.5f
    const val DEFAULT_BOX_COLOR = 0xE6FFFFFF.toInt()
    private const val ANIMATION_MS = 220L
    private const val FADE_MS = 180L
  }
}
