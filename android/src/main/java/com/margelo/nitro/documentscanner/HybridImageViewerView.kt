package com.margelo.nitro.documentscanner

import android.os.Handler
import android.os.Looper
import android.view.View
import com.facebook.react.uimanager.ThemedReactContext

/** A native zoomable image; pan and zoom stay native while text-selection taps and drags forward to JavaScript. */
open class HybridImageViewerView(
  themedContext: ThemedReactContext,
) : HybridImageViewerViewSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val image = ImageViewerView(themedContext)
  /** Written on the main thread, read from JavaScript. */
  @Volatile private var zoomed = false
  private val loader = ImageLoader(
    image,
    onLoaded = { onLoad?.invoke(it) },
    onFailed = { onError?.invoke(scannerFailure(it, it.code)) },
    onZoomChanged = {
      zoomed = it
      onZoomChange?.invoke(it)
    },
  )
  private val reading = PageTextReading(
    image,
    report = { status, capture, box -> onTextRead?.invoke(PageTextRead(loader.boundPageId ?: pageId, status, capture, box)) },
    failed = { onError?.invoke(it) },
  )

  init {
    loader.onBeforeUnbind = reading::stop
    image.onTap = { x, y -> onTap?.invoke(x, y) }
    image.onLongPressDrag = { phase, x, y -> onLongPressDrag?.invoke(phase, x, y) }
  }

  override val view: View
    get() = image

  override lateinit var session: HybridScanSessionSpec
  override var pageId: String = ""
  override var onLoad: ((uri: String) -> Unit)? = null
  override var onError: ((failure: ScannerFailure) -> Unit)? = null
  override var onZoomChange: ((zoomed: Boolean) -> Unit)? = null
  override var textReading: TextReadingOptions? = null
  override var onTextRead: ((read: PageTextRead) -> Unit)? = null
  override var onTap: ((x: Double, y: Double) -> Unit)? = null
  override var onLongPressDrag: ((phase: LongPressDragPhase, x: Double, y: Double) -> Unit)? = null

  override fun isZoomed() = zoomed

  override fun resetZoom() {
    mainHandler.post(image::resetZoom)
  }

  override fun startTextReading() {
    mainHandler.post(reading::start)
  }

  override fun stopTextReading() {
    mainHandler.post(reading::stop)
  }

  override fun focusRegion(region: TextRegion) {
    mainHandler.post { image.focusRegion(region) }
  }

  override fun getImageFrame(): ImageFrame? = image.imageFrame

  override fun afterUpdate() {
    val state = (session as? HybridScanSession)?.state
    if (state == null) {
      loader.clear()
      reading.setOptions(textReading)
      onError?.invoke(scannerFailure(InvalidInputException("Expected a native scan session."), ScannerErrorCode.INPUT_INVALID))
    } else {
      loader.bind(state, pageId)
      reading.setOptions(textReading)
    }
  }

  // Explicit unmount detaches subscriptions and invalidates even already queued decodes; loader.clear stops reading via onBeforeUnbind.
  override fun onDropView() {
    onLoad = null; onError = null; onZoomChange = null; onTextRead = null; onTap = null; onLongPressDrag = null
    loader.clear()
  }
}
