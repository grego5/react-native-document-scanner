# 10 — Optimize iOS session snapshots, rendering/imports, and 60–120 fps views

[Back to task index](../TASKS.md)

Status: Planned
Complexity: Medium
Dependencies: [02](02-consolidate-document-filter-passes-and-kernels.md), [03](03-optimize-grayscale-png-and-pdf-io.md)

## Objective

Eliminate O(N) `ScanSessionSnapshot` rebuilds and O(R) `SessionResources.cleanupReady()` scans on iOS, stop polling `snapshot().closed` and `AVCaptureDevice.authorizationStatus` on 15–30 fps guide frames, eliminate multi-megapixel redundant copies/rasterizations in `ScannerDocumentRender.mm` and `ImageImport.swift`, and remove 60–120 fps layout/path/color churn in `CropEditorView`, `LiveGuideOverlay`, `CaptureFeedbackOverlay`, `CameraPreviewView`, and `ImagePagerView`.

## Non-goals

Do not modify live tracking/inference bridges (Task 09), shared C++ core files (Tasks 01–04), or JS/TS files (Tasks 11–12).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/architecture.md` and `.agents/skills/docs/references/ios/processing.md`
- `ios/ScanSessionEvents.swift` (`L43-L87`), `ios/ScanSessionState.swift` (`L417-L433`)
- `ios/SessionResources.swift` (`L173-L220`), `ios/SessionPageBinding.swift` (`L89-L108`)
- `ios/HybridDocumentScannerCameraView.swift` (`L498-L510`, `L620-L630`, `L1074-L1147`)
- `ios/HybridImagePagerView.swift` (`L43-L82`), `ios/HybridDocumentCropEditorView.swift` (`L79`, `L179`)
- `ios/ScannerDocumentRender.mm` (`L166-L180`, `L245-L343`, `L347-L507`)
- `ios/PageThumbnails.swift` (`L17-L29`), `ios/SourceImageLoader.swift` (`L94-L115`), `ios/ImageImport.swift` (`L52-L96`)
- `ios/CropEditorView.swift` (`L414-L501`), `ios/CropCornerEditing.swift` (`L8-L53`)
- `ios/LiveGuideOverlay.swift` (`L39-L55`, `L114-L116`, `L221-L247`), `ios/CaptureFeedbackOverlay.swift` (`L66-L88`), `ios/CameraPreviewView.swift` (`L47-L78`), `ios/ImagePagerView.swift` (`L68-L84`, `L175-L182`)

## Current behavior and invariants

- `ScanSessionEvents` mutates `pages`, `order`, and `observers` strictly under `ScanSessionState.lock` so initial snapshot + observer registration stays atomic.
- `SessionResources.close()` must still clean every retired resource and schedule directory cleanup once `closed && workDrained && records.isEmpty()`.
- `ImageImport` produces opaque upright images on white paper at `ImportSizePolicy.target(...)` size (with `.high` interpolation when downscaling).
- `writeJpeg` outputs 3-channel RGB for grayscale JPEGs so `PdfWriter` passthrough eligibility is preserved.
- `CropEditorView` must continue gliding `magnifierCenter` smoothly when the finger moves during a corner drag.

## Implementation steps

1. **Split lifecycle/reporting changes into separate commits from render/import copy removals (`ScanSessionEvents.swift`, `ScanSessionState.swift`, `SessionResources.swift`, `SessionPageBinding.swift`, `HybridDocumentScannerCameraView.swift`, `HybridImagePagerView.swift`, `HybridDocumentCropEditorView.swift`):**
   - Safe first cut: expose O(1) `var isClosed: Bool { locked { closed } }` and targeted single-page corner/analysis accessors on `ScanSessionState` so callers only reading `.closed` or one page avoid `snapshot()`.
   - Separate commit A (capture-state reporting): narrow `HybridDocumentScannerCameraView.guideResult(_:)` publication so readiness publication and stats updates are exercised independently.
   - Separate commit B (resource cleanup): add `private func cleanupIfReady(_ resource: Resource)` in `SessionResources.swift` for `unpin(_:)`, `remove(_:)`, `Output.discard()`, and `Output.close()`, exercising `close()`, last-lease release, and directory cleanup independently.
   - Incremental `ScanSessionEvents.nitroPages`, `SessionPageBinding.refresh()` `currentKey` fast path, and `HybridImagePagerView` index map.
2. **Eliminate redundant multi-megapixel copies and double file opens (`ScannerDocumentRender.mm`, `PageThumbnails.swift`, `SourceImageLoader.swift`, `ImageImport.swift`):**
   - In `ScannerDocumentRender.mm` `filterPreview`: convert `page.bytes` to 32-bit RGBA via `cv::cvtColor` (`COLOR_RGB2RGBA` / `COLOR_GRAY2RGBA`) into a heap-owned buffer wrapped in `CGDataProviderCreateWithData` + `CGImageCreate` (with release callback), removing the second 17 MB `CGBitmapContext` and `CGContextDrawImage`.
   - In `ScannerDocumentRender.mm` `Buffer::allocator`, allocate uninitialized storage (`std::make_unique_for_overwrite` or `cv::Mat::create`) instead of zero-filling 36 MB; in `renderOwner` grayscale JPEG path (`L247-L251`), use `cv::cvtColor(..., cv::COLOR_GRAY2RGB)` instead of the scalar loop.
   - In `ScannerDocumentRender.mm` `Images` (`ScannerPdfWriter`), cache `CGImageSourceRef` and `NSDictionary *properties` for the active `open(index)` page (releasing on next `open()` and destruction), capture `NSData *data` directly in the JPEG `ByteSink` lambda (no copy into `std::vector<std::byte>`), and reserve `bytes` for `gray4`.
   - Add `SourceImageLoader.inspect(source: CGImageSource)` so `DisplayImageDecoder.decode` (`PageThumbnails.swift:19-20`) opens `CGImageSourceCreateWithURL` once.
   - Skip `context.fill` in `SourcePixels.init` (`SourceImageLoader.swift:102-103`) when `image.alphaInfo` is `.none`, `.noneSkipFirst`, or `.noneSkipLast`.
   - Eliminate the double 48 MB draw in `ImageImport.upright` + `SourceStore.publish`: pass the `CGImageSourceCreateThumbnailAtIndex` image directly into `SourceStore.publish` with target size and `.high` interpolation when `decoded` size differs from `target`, avoiding the intermediate 48 MB `CGContext`.
3. **Eliminate 60–120 fps view/overlay churn (`CropEditorView.swift`, `CropCornerEditing.swift`, `ScannerDocumentRender.mm`, `LiveGuideOverlay.swift`, `CaptureFeedbackOverlay.swift`, `CameraPreviewView.swift`, `ImagePagerView.swift`):**
   - Split `updateMagnifierGlide(now:)` (called by `frameTick()`, updating only `magnifier.center` and pausing/stopping the `CADisplayLink` once settled within `< 0.25 pt`, restarting in `touchesMoved`) from `CropEditorView.update()`. Pass `path` from `L426` into `placeMagnifier`, cache `static let gripPath = CGPath(roundedRect: ...)`, skip edge/angle computation when `rectangle == true`, compute `middle` directly from `point` and `next`, and switch `ScannerCropGeometry` to `ScannerCorners` (from Task 09).
   - In `LiveGuideOverlay`, cache resolved `CGColor`s (rebuilding only on `color`/`stateAlpha` change) and cache `viewfinderRectPath` in `layoutSubviews()`, have `tick()` update `outline.path` only, and reuse `currentGap * (1 - step)` in `GuideTransition.advance`.
   - In `CaptureFeedbackOverlay`, cache base `CGColor`, assign `shape.path`/`progress.path` only when the path changes, and skip `progress` color copies when `line == 0 && sweep == 0`.
   - In `CameraPreviewView.showStats`, run `layoutStatsPanel()` only when `statsCells.count` changes (and in `layoutSubviews()`).
   - In `ImagePagerView.setPages`, resolve `current` and apply target `contentOffset` before a single `collectionView.layoutIfNeeded()`, then call `settle(current)` (eliminating 2 extra layout passes and wrong-offset cell bindings).

## Ownership and boundary rules

- `CGDataProvider` created in `filterPreview` must own its pixel buffer through a release callback because the returned `CGImageRef` outlives the call.
- `Images` in `ScannerPdfWriter` must release its cached `CGImageSourceRef` and `CFDictionaryRef`/`NSDictionary` on `open()` transitions and in its destructor (including exception paths).
- All UIKit/Core Animation view updates remain strictly on the main thread.

## Tests and expected results

- Existing iOS XCTest suites `ScanSessionTests`, `DocumentRenderTests`, `ImageImportTests`, `SourceStoreTests`, `CropEditorTests`, `ImagePagerTests`, `ImageViewerTests`, and `CaptureFeedbackTimelineTests` must pass unchanged.
- Add tests verifying:
  - `ScanSessionEvents` incremental `nitroPages` matches `updatePage`, `removePage`, `setPageOrder`, and `close()` identically.
  - `ImageImport` still flattens transparent PNGs onto white paper while skipping redundant rasterization on opaque JPEGs.
  - `ScannerDocumentRender.filterPreview` returns a valid standalone `CGImage` that renders cleanly after the call returns across all 4 filter modes.

## Validation commands

- iOS host/simulator tests via the verified Mac VM (`vmac` profile `docscanner`) or `.github/workflows/ios-validation.yml`: run `ScanSessionTests`, `DocumentRenderTests`, `ImageImportTests`, `SourceStoreTests`, `CropEditorTests`, `ImagePagerTests`, `ImageViewerTests`, `CaptureFeedbackTimelineTests`.
- `git diff --check`.
- On Windows without Mac/Xcode access, report iOS validation explicitly as pending Mac VM / CI execution.

## Completion criteria

- `ScanSessionEvents.latest` is O(1), `SessionResources.unpin()`/`remove()` are O(1), `SessionPageBinding.refresh()` avoids pin churn on unchanged keys, and `guideResult` no longer invokes `snapshot().closed` or `authorizationStatus`.
- `ScannerDocumentRender.mm`, `DisplayImageDecoder`, `SourcePixels`, and `ImageImport` eliminate redundant 17–48 MB copies/fills and duplicate `CGImageSource` opens.
- `CropEditorView`, `LiveGuideOverlay`, `CaptureFeedbackOverlay`, `CameraPreviewView`, and `ImagePagerView` eliminate 60–120 fps layout/path/color churn.
- All iOS XCTest suites pass.

## Proposed commit title

perf(ios): optimize session snapshots, render/import copies, and 60-120fps views
