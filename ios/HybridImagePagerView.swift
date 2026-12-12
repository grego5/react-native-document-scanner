import Foundation
import NitroModules
import UIKit

/// Native paging between zoomable session pages; swipes and zoom never cross into
/// JavaScript. Nitro sets props and mounts the view on the main thread, where session
/// changes are also delivered.
final class HybridImagePagerView: HybridImagePagerViewSpec, @unchecked Sendable {
  private var boundState: ScanSessionState?
  private var previousSelection: String?
  private var previousInput: [String]?
  private var unsubscribe: (() -> Void)?
  private var displayedPageIds: [String] = []
  private var displayedPageIndex: [String: Int] = [:]

  private lazy var pager: ImagePagerView = MainActor.assumeIsolated {
    ImagePagerView(
      onPageSettled: { [weak self] index in
        guard let self, displayedPageIds.indices.contains(index) else { return }
        onPageChange?(displayedPageIds[index])
      },
      onImageLoaded: { [weak self] in self?.onLoad?($0) },
      onImageFailed: { [weak self] in self?.onError?(ScannerFailure(code: $0.code)) },
      onTextRead: { [weak self] pageId, status, capture, box in
        self?.onTextRead?(PageTextRead(pageId: pageId, status: status, capture: capture, box: box))
      },
      onTextFailed: { [weak self] in self?.onError?($0) },
      onTap: { [weak self] x, y in self?.onTap?(x, y) },
      onLongPressDrag: { [weak self] phase, x, y in self?.onLongPressDrag?(phase, x, y) })
  }

  var view: UIView { pager }
  var session: (any HybridScanSessionSpec) = HybridScanSession.placeholder()
  var pageIds: [String]? = nil
  var direction: ImagePagerDirection? = nil
  var selectedPageId: String = ""
  var swipeEnabled: Bool? = nil
  var onPageChange: ((_ pageId: String) -> Void)? = nil
  var onLoad: ((_ pageId: String) -> Void)? = nil
  var onError: ((_ failure: ScannerFailure) -> Void)? = nil
  var textReading: TextReadingOptions? = nil
  var onTextRead: ((_ read: PageTextRead) -> Void)? = nil
  var onTap: ((_ x: Double, _ y: Double) -> Void)? = nil
  var onLongPressDrag: ((_ phase: LongPressDragPhase, _ x: Double, _ y: Double) -> Void)? = nil

  func afterUpdate() {
    MainActor.assumeIsolated {
      pager.swipeEnabled = swipeEnabled ?? true
      pager.textReading = textReading
      pager.setDirection(direction ?? .auto)
      let state = (session as? HybridScanSession)?.state
      if state !== boundState { bind(state) }
      guard let state else { return reject(ScannerCodeError.inputInvalid) }
      do {
        if let input = pageIds, input != previousInput, !state.isClosed {
          try state.setPageOrder(input)
        }
        previousInput = pageIds
        if selectedPageId != previousSelection, !selectedPageId.isEmpty, !state.isClosed,
           !state.hasPage(selectedPageId) {
          throw ScannerCodeError.inputInvalid
        }
        previousSelection = selectedPageId
        refreshPages()
      } catch {
        reject(error)
      }
    }
  }

  @MainActor
  private func bind(_ state: ScanSessionState?) {
    unsubscribe?(); unsubscribe = nil
    boundState = state
    previousInput = nil
    previousSelection = nil
    // A closed session refuses observation; it shows no pages.
    unsubscribe = (try? state?.observe { [weak self] change in
      guard let self else { return }
      if change.closed || change.pageIds != nil || !change.removedPageIds.isEmpty ||
         change.updatedPages.keys.contains(where: { self.displayedPageIndex[$0] == nil }) {
        MainActor.assumeIsolated { self.refreshPages() }
      }
    })?.unsubscribe
  }

  @MainActor
  private func refreshPages() {
    guard let state = boundState else { return show([], nil) }
    let snapshot = state.snapshot()
    if snapshot.closed { return show([], nil) }
    show(snapshot.pageIds, state)
    if let selected = displayedPageIndex[selectedPageId] { pager.show(selected) }
  }

  @MainActor
  private func show(_ ids: [String], _ state: ScanSessionState?) {
    displayedPageIds = ids
    displayedPageIndex.removeAll(keepingCapacity: true)
    for (index, id) in ids.enumerated() { displayedPageIndex[id] = index }
    pager.setPages(ids, state: state)
  }

  @MainActor
  private func reject(_ error: Error) {
    show([], nil)
    onError?(ScannerFailure(code: ScannerCodeError.code(error, fallback: .inputInvalid)))
  }

  func startTextReading() throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.pager.startTextReading() }
    }
  }

  func stopTextReading() throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.pager.stopTextReading() }
    }
  }

  func focusRegion(region: TextRegion) throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.pager.focusRegion(region) }
    }
  }

  func getImageFrame() throws -> ImageFrame? {
    pager.currentImageFrame()
  }

  // Explicit unmount detaches observation and invalidates even already queued decodes.
  func onDropView() {
    onPageChange = nil; onLoad = nil; onError = nil; onTextRead = nil; onTap = nil; onLongPressDrag = nil
    MainActor.assumeIsolated {
      unsubscribe?(); unsubscribe = nil
      boundState = nil
      pager.release()
    }
  }
}
