# 08 — Optimize Android session exports, image loaders, resource cleanup, and overlays

[Back to task index](../TASKS.md)

Status: Completed (Android JVM verified; device instrumentation tests pending)
Complexity: Medium
Dependencies: [02](02-consolidate-document-filter-passes-and-kernels.md)

## Objective

Eliminate wasted thumbnail generation, LRU cache eviction, and duplicate renders during Android exports; remove double `inspect()` calls in `SourceImageLoader.loadReduced()`; replace O(N) `SessionResources`, `PageThumbnails`, `ScanSessionState`, and `HybridImagePagerView` scans with O(1) paths; and remove 60–120 fps hidden `ValueAnimator` ticks and 30 fps main-thread allocation/layout churn in Android overlays.

## Non-goals

Do not alter export file formats, snapshot isolation guarantees, `ScanSession` public Nitro APIs, or live sensor/detector logic (Tasks 06–07).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/architecture.md` — session ownership, revisions, leases, and exports
- `android/src/main/java/com/margelo/nitro/documentscanner/SessionExportSnapshot.kt` — `files` (`L42-L55`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/DocumentRenderer.kt` — `renderTo`, `writeThumbnail` (`L135-L198`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/SourceImageLoader.kt` — `load`, `loadReduced`, `inspect` (`L25-L85`, `L137-L171`)
- `android/src/main/java/com/margelo/nitro/documentscanner/ScanSessionState.kt` — `snapshot`, `exportSnapshot` (`L108`, `L444-L462`)
- `android/src/main/java/com/margelo/nitro/documentscanner/SessionResources.kt` — `remove`, `unpin`, `cleanupReady` (`L130-L182`)
- `android/src/main/java/com/margelo/nitro/documentscanner/PageThumbnails.kt` — `forget` (`L72-L79`)
- `android/src/main/java/com/margelo/nitro/documentscanner/FocusBoxOverlay.kt` — `show`, `animateTo` (`L49-L81`)
- `android/src/main/java/com/margelo/nitro/documentscanner/CaptureFeedbackView.kt` (`L125`) and `LiveGuideOverlay.kt` (`L46`)
- `android/src/main/java/com/margelo/nitro/documentscanner/HybridDocumentScannerCameraView.kt` — `focusBox` (`L1483`, `L1536-L1558`), `renderStatus` (`L1862-L1926`), `snapshot().closed` callers (`L606, L2049, L2365`)
- `android/src/main/java/com/margelo/nitro/documentscanner/ImagePagerView.kt` (`L66-L81`, `L132-L141`) and `HybridImagePagerView.kt` (`L43-L54`)
- `android/src/main/java/com/margelo/nitro/documentscanner/HybridDocumentCropEditorView.kt` (`L73`, `L156`)

## Current behavior and invariants

- Exports freeze effective settings and page order (including duplicate page IDs), pin sources, and publish files that survive `session.close()`.
- `SessionResources.close()` must still clean every unowned zero-pin resource and trigger `directoryCleanupScheduled` once `closed && workDrained && records.isEmpty()`.
- `FocusBoxOverlay` animates the dot when `showFocusIndicator == true` (`visibility == View.VISIBLE`), and must snap cleanly without stale animation when toggled visible again.
- `ImagePagerView` handles React Native layout changes via its `relayout` runnable without dropping necessary measure/layout passes.

## Implementation steps

1. **Skip wasted thumbnails and deduplicate renders on export (`DocumentRenderer.kt`, `SessionExportSnapshot.kt`, `ScanSessionState.kt`):**
   - Add an optional `includeThumbnail: Boolean = true` (or nullable thumbnail output) to `DocumentRenderer.renderTo(...)` so `renderSnapshot()` skips `writeThumbnail()`, thumbnail JPEG encoding, `Bitmap` creation, disk commit, and `PageThumbnails.put()` (avoiding LRU eviction of active UI thumbnails). Return a nullable `thumbnail` resource on the render artifact and remove it only when non-null.
   - In `SessionExportSnapshot.files()`, maintain a local `HashMap<Pair<String, ScanPage.RenderKey>, SessionResources.Lease>` keyed by `(page.source.resource.id, key)` so duplicate page IDs in one export render once while **preserving duplicate entries** in the returned `List<File>` and keeping a live lease pinned on each page (or shared lease closed only in `SessionExportSnapshot.close()`).
   - Reusing a live cached artifact from `ScanSessionState` must perform an **atomic exact-key lookup and pin** under `ScanSessionState`'s lock so the artifact cannot be retired between lookup and lease acquisition.
2. **Eliminate double `inspect()` in `SourceImageLoader.loadReduced()` (`SourceImageLoader.kt`):**
   - Extract `private fun decode(header: SourceImageHeader, sampleSize: Int): Bitmap` shared by `load()` and `loadReduced()` so `loadReduced()` calls `inspect(uriString)` once and avoids constructing and discarding `EncodedToUprightTransform` / `UprightSourceImage`.
3. **Replace O(N) session/resource/cache scans with O(1) paths (`ScanSessionState.kt`, `SessionResources.kt`, `PageThumbnails.kt`):**
   - Add `val isClosed: Boolean get() = synchronized(lock) { closed }` and targeted single-page corner/analysis accessors (`automaticCorners(id: String)`) on `ScanSessionState`; update `HybridDocumentScannerCameraView`, `HybridImagePagerView`, and `HybridDocumentCropEditorView` to call these instead of `snapshot()`.
   - In `SessionResources.kt`, add `private fun cleanupIfReady(resource: Resource)` called by `unpin(resource)` and `remove(resource)` that checks `!resource.owned && resource.pins == 0 && !resource.cleanupScheduled` on only that single `resource` under `lock` (zero `records.filter` scan or list allocation on normal lease closes); keep full `cleanupReady()` for `close()` and a `directoryReady`-only check when `records.isEmpty()`.
   - In `PageThumbnails.kt`, maintain a reverse index (`pathToKeys: ConcurrentHashMap<String, MutableSet<String>>` or `String -> String` under `files` updates) so `forget(uris)` removes matching file mappings in O(1) per retired path instead of scanning all `files.values`.
4. **Eliminate main-thread overlay & pager churn (`FocusBoxOverlay.kt`, `CaptureFeedbackView.kt`, `LiveGuideOverlay.kt`, `HybridDocumentScannerCameraView.kt`, `ImagePagerView.kt`, `HybridImagePagerView.kt`):**
   - In `FocusBoxOverlay.kt`, short-circuit `animateTo()` when `visibility != View.VISIBLE` (update `dotX`/`dotY`/`opacity`/`toX`/`toY`/`toAlpha` directly without starting `animator`), and cancel `animator` inside `onVisibilityChanged` when hidden.
   - In `HybridDocumentScannerCameraView.focusBox()`, reuse main-thread scratch `FloatArray(16)` and `FloatArray(3)` (giving `FocusAim.fitInside` an `outlineOffset` + output scratch parameter), mutate `previewImageScale[0]`/`[1]` in place, and change `FocusBoxOverlay.show(x, y, visible)` so no 4-element `FloatArray` is allocated at 30 fps.
   - In `HybridDocumentScannerCameraView.renderStatus()`, populate `statsCells` by index without `listOf`/`zip`, and call `layoutStatsStrip()` only when `showStats` toggles or container dimensions change (not on every 30 fps text update).
   - In `LiveGuideOverlay.kt` / `CaptureFeedbackView.kt`, expose a main-thread read-only accessor (or copy-into scratch `FloatArray(8)`) so `CaptureFeedbackView.updateShape()` does not call `transition.points.copyOf()` at 60–120 fps.
   - In `ImagePagerView.kt`, guard `post(relayout)` with a `private var relayoutPending = false` flag cleared at the start of `relayout` and in `release()`. In `HybridImagePagerView.kt`, track `displayedPageIdSet: HashSet<String>` alongside `displayedPageIds` for O(1) membership checks.

## Ownership and boundary rules

- Export leases remain pinned for the lifetime of `SessionExportSnapshot` (including deduplicated duplicate pages—do not close a shared lease until `SessionExportSnapshot.close()`).
- `SessionResources.close()` completion barrier must still fire only after `closed && workDrained && records.isEmpty()` and all scheduled removals complete.
- `FocusBoxOverlay`, `CaptureFeedbackView`, `LiveGuideOverlay`, `ImagePagerView`, and `focusBox()` scratch arrays are strictly main-thread-only.

## Tests and expected results

- Existing JVM tests `ScanSessionStateTest`, `SessionResourcesTest`, and `FocusAimTest` must pass unchanged.
- Add JVM tests verifying:
  - `SessionResources` retires unowned resources on final `unpin()`, does not retire owned/pinned resources, and completes `close()` cleanly after mixed `unpin`/`remove` orders.
  - `ScanSessionState.isClosed` transitions from `false` to `true` on `close()` without mutating snapshot version.
- Device tests `ScanSessionExportTest` (including duplicate page IDs in one export and export queued behind an active render), `ScanSessionPipelineTest`, `DocumentRendererTest`, `SourceImageLoaderTest`, `ImagePagerViewTest`, and `PageThumbnailViewTest` pass.

## Validation commands

- Android JVM: `npm run test:native -- -Test '*ScanSessionStateTest,*SessionResourcesTest,*FocusAimTest'`.
- Android device (when reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.ScanSessionExportTest,com.margelo.nitro.documentscanner.ScanSessionPipelineTest,com.margelo.nitro.documentscanner.processing.DocumentRendererTest,com.margelo.nitro.documentscanner.processing.SourceImageLoaderTest,com.margelo.nitro.documentscanner.ImagePagerViewTest,com.margelo.nitro.documentscanner.PageThumbnailViewTest'`.
- `git diff --check`.
- Report any unavailable SDK/device explicitly.

## Completion criteria

- Export renders skip thumbnail generation/LRU writes, deduplicate duplicate page IDs, and reuse FIFO-completed cached renders.
- `SourceImageLoader.loadReduced()` calls `inspect()` once per decode.
- `SessionResources.unpin()`/`remove()`, `PageThumbnails.forget()`, `ScanSessionState.isClosed`, and `HybridImagePagerView` membership checks are O(1).
- `FocusBoxOverlay` does not tick `ValueAnimator` while `View.GONE`, `focusBox()` and `CaptureFeedbackView` avoid per-frame array allocations, `renderStatus()` avoids 30 fps relayout, and `ImagePagerView.requestLayout()` coalesces `relayout`.
- All JVM and available device tests pass.

## Proposed commit title

perf(android): optimize session exports, image loading, resource cleanup, and overlays
