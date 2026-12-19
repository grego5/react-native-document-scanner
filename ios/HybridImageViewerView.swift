import Foundation
import NitroModules
import UIKit

/// A native zoomable session page; pan and zoom stay native while text-selection taps and drags forward to JavaScript. Nitro sets
/// props and mounts the view on the main thread; methods may come from JavaScript's.
final class HybridImageViewerView: HybridImageViewerViewSpec, @unchecked Sendable {
  private let lock = NSLock()
  /// Written on main, read from JavaScript.
  private var zoomed = false

  private lazy var parts: (view: ImageViewerView, loader: ImageViewerLoader, reading: PageTextReading) = MainActor.assumeIsolated {
    let image = ImageViewerView()
    let loader = ImageViewerLoader(image: image, onLoaded: { [weak self] in self?.onLoad?($0) },
      onFailed: { [weak self] in self?.onError?(ScannerFailure(code: $0.code)) },
      onZoomChanged: { [weak self] zoomed in
        guard let self else { return }
        lock.lock(); self.zoomed = zoomed; lock.unlock()
        onZoomChange?(zoomed)
      })
    let reading = PageTextReading(image: image, report: { [weak self, weak loader] status, capture, box in
      guard let self else { return }
      onTextRead?(PageTextRead(pageId: loader?.boundPageId ?? pageId, status: status, capture: capture, box: box))
    }, failed: { [weak self] in self?.onError?($0) })
    loader.onBeforeUnbind = { [weak reading] in reading?.stop() }
    image.onTap = { [weak self] x, y in self?.onTap?(x, y) }
    image.onLongPressDrag = { [weak self] phase, x, y in self?.onLongPressDrag?(phase, x, y) }
    return (image, loader, reading)
  }

  var view: UIView { parts.view }
  var session: (any HybridScanSessionSpec) = HybridScanSession.placeholder()
  var pageId: String = ""
  var onError: ((_ failure: ScannerFailure) -> Void)? = nil
  var onLoad: ((_ pageId: String) -> Void)? = nil
  var onZoomChange: ((_ zoomed: Bool) -> Void)? = nil
  var textReading: TextReadingOptions? = nil
  var onTextRead: ((_ read: PageTextRead) -> Void)? = nil
  var onTap: ((_ x: Double, _ y: Double) -> Void)? = nil
  var onLongPressDrag: ((_ phase: LongPressDragPhase, _ x: Double, _ y: Double) -> Void)? = nil

  func afterUpdate() {
    MainActor.assumeIsolated {
      guard let state = (session as? HybridScanSession)?.state else {
        parts.loader.clear()
        parts.reading.setOptions(textReading)
        onError?(ScannerFailure(code: .inputInvalid))
        return
      }
      parts.loader.bind(state, pageId)
      parts.reading.setOptions(textReading)
    }
  }

  // Explicit unmount detaches observation and invalidates even already queued decodes; loader.clear stops reading via onBeforeUnbind.
  func onDropView() {
    onLoad = nil; onError = nil; onZoomChange = nil; onTextRead = nil; onTap = nil; onLongPressDrag = nil
    MainActor.assumeIsolated {
      parts.loader.clear()
    }
  }

  func isZoomed() throws -> Bool {
    lock.lock(); defer { lock.unlock() }
    return zoomed
  }

  func resetZoom() throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.parts.view.resetZoom(animated: false) }
    }
  }

  func startTextReading() throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.parts.reading.start() }
    }
  }

  func stopTextReading() throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.parts.reading.stop() }
    }
  }

  func focusRegion(region: TextRegion) throws {
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.parts.view.focusRegion(region) }
    }
  }

  func getImageFrame() throws -> ImageFrame? {
    parts.view.currentImageFrame()
  }
}
