package com.margelo.nitro.documentscanner

import android.os.Handler
import android.os.Looper
import android.view.View
import com.facebook.react.uimanager.ThemedReactContext

/** Native paging between zoomable images; swipes and zoom never cross into JavaScript. */
open class HybridImagePagerView(
  themedContext: ThemedReactContext,
) : HybridImagePagerViewSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var boundState: ScanSessionState? = null
  private var unsubscribe: (() -> Unit)? = null
  private var displayedPageIds: List<String> = emptyList()
  private var displayedPageIdSet: HashSet<String> = HashSet()
  private val pager = ImagePagerView(
    themedContext,
    onPageSettled = { index -> displayedPageIds.getOrNull(index)?.let { onPageChange?.invoke(it) } },
    onImageLoaded = { onLoad?.invoke(it) },
    onImageFailed = { onError?.invoke(scannerFailure(it, it.code)) },
    onTextRead = { pageId, status, capture, box -> onTextRead?.invoke(PageTextRead(pageId, status, capture, box)) },
    onTextFailed = { onError?.invoke(it) },
    onTap = { x, y -> onTap?.invoke(x, y) },
    onLongPressDrag = { phase, x, y -> onLongPressDrag?.invoke(phase, x, y) },
  )

  override val view: View
    get() = pager

  override lateinit var session: HybridScanSessionSpec
  override var direction: ImagePagerDirection? = null
  override var selectedPageId: String = ""
  override var swipeEnabled: Boolean? = null
  override var onPageChange: ((pageId: String) -> Unit)? = null
  override var onLoad: ((uri: String) -> Unit)? = null
  override var onError: ((failure: ScannerFailure) -> Unit)? = null
  override var textReading: TextReadingOptions? = null
  override var onTextRead: ((read: PageTextRead) -> Unit)? = null
  override var onTap: ((x: Double, y: Double) -> Unit)? = null
  override var onLongPressDrag: ((phase: LongPressDragPhase, x: Double, y: Double) -> Unit)? = null

  override fun afterUpdate() {
    pager.swipeEnabled = swipeEnabled ?: true
    pager.textReading = textReading
    pager.setDirection(direction ?: ImagePagerDirection.AUTO)
    val state = (session as? HybridScanSession)?.state
    if (state !== boundState) {
      unsubscribe?.invoke()
      boundState = state
      unsubscribe = state?.takeUnless { it.isClosed }?.observe { change ->
        if (change.closed || change.pageIds != null || change.removedPageIds.isNotEmpty() ||
          change.updatedPages.keys.any { it !in displayedPageIdSet }) refreshPages()
      }?.unsubscribe
    }
    if (state == null) {
      displayedPageIds = emptyList()
      displayedPageIdSet = HashSet()
      pager.setPages(emptyList(), null)
      onError?.invoke(
        scannerFailure(IllegalArgumentException("Session must be a native scan session."), ScannerErrorCode.INPUT_INVALID),
      )
      return
    }
    refreshPages()
  }

  private fun refreshPages() {
    val state = boundState
    val snapshot = state?.snapshot()
    if (snapshot == null || snapshot.closed) {
      displayedPageIds = emptyList()
      displayedPageIdSet = HashSet()
      pager.setPages(emptyList(), null)
      return
    }
    displayedPageIds = snapshot.pageIds.asList()
    displayedPageIdSet = HashSet(displayedPageIds)
    pager.setPages(displayedPageIds, state)
    val selected = displayedPageIds.indexOf(selectedPageId)
    if (selected >= 0) pager.show(selected)

  }

  override fun startTextReading() {
    mainHandler.post(pager::startTextReading)
  }

  override fun stopTextReading() {
    mainHandler.post(pager::stopTextReading)
  }

  override fun focusRegion(region: TextRegion) {
    mainHandler.post { pager.focusRegion(region) }
  }

  override fun getImageFrame(): ImageFrame? = pager.imageFrame

  override fun onDropView() {
    onTextRead = null; onTap = null; onLongPressDrag = null
    unsubscribe?.invoke(); unsubscribe = null
    pager.release()
  }
}
