# 06 — Eliminate Android PrintSpot, FocusEvidence, and PhotoSharpness allocations

[Back to task index](../TASKS.md)

Status: Completed (Android JVM verified; Android device tests pending)
Complexity: Medium
Dependencies: None

## Objective

Eliminate per-frame `Double` boxing, 3× boxed TimSorts, and ~161k direct `ByteBuffer.get()` calls in `regionEdgeWidth()`, eliminate ~26k–52k allocations per `pickPrintSpot()` call, cache `FocusEvidence.floor()`, and eliminate the 5 MB full-bitmap luma allocation in `PhotoSharpness.kt`.

## Non-goals

Do not change the edge-width algorithm, sharpness thresholds (`EDGE_LINES`, `EDGE_STEP`, `EDGE_REACH`, `EDGE_RISE`, `EDGE_MIN`, `SPOT_SAMPLES`, `SPOT_BORDER`, `SPOT_TIE`, `FLOOR_SAMPLES`), or `GyroHistory` / sensor queries (Task 07).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/android/camera.md` — print focus evidence and sharpness measurement
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/PrintSpot.kt` — `luma` (`L13-L19`), `pagePoint` (`L23-L29`), `pickPrintSpot` (`L38-L77`), `regionEdgeWidth` (`L165-L229`), `pageCoordinates` (`L273-L294`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/LiveDocumentDetector.kt` — `edgeWidth` (`L651-L664`), `spot` (`L675-L688`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/FocusEvidence.kt` — `floor` (`L52-L56`), `judge` / `verdict` (`L62-L85`), `learn` (`L91-L96`)
- `android/src/main/java/com/margelo/nitro/documentscanner/PhotoSharpness.kt` — `photoSharpness` (`L20-L51`)
- `android/src/main/java/com/margelo/nitro/documentscanner/TextLineReading.kt` — `regionInBuffer` (`L26-L47`)
- `android/src/test/java/com/margelo/nitro/documentscanner/processing/PrintSpotTest.kt`, `FocusEvidenceTest.kt`, `PhotoSharpnessTest.kt`

## Current behavior and invariants

- `regionEdgeWidth()` samples up to `EDGE_LINES = 48` rows and 48 columns, returns `null` when total edges `< EDGE_MIN`, and computes `median` as `sorted[size / 2]` (exact index convention—preserve `size / 2`, not average of middle two).
- `regionEdgeWidth()` is called on `DocumentScannerLive` (30 fps), from `PhotoSharpness.kt` (on the image worker thread), and from JVM unit tests—any reusable scratch buffers must be **instance-owned / executor-confined**, never unsynchronized global state.
- `pickPrintSpot()` evaluates a 3×3 grid (`9 * 24 * 24` samples) and breaks ties within `SPOT_TIE` in favor of the cell nearest the page center.
- `FocusEvidence.floor()` returns `FLOOR_DEFAULT` while `learned < FLOOR_LEARNED`, else the `FLOOR_PERCENTILE` element of the sorted learned widths clamped to `[FLOOR_MIN, FLOOR_CAP]`.

## Implementation steps

1. **Introduce reusable primitive scratch storage for `regionEdgeWidth` (`PrintSpot.kt`):**
   - Add an internal `class EdgeWidthScratch` owning growable primitive `IntArray` (`line`), `ByteArray` (`rowBytes`), and primitive `DoubleArray`s (`rows`, `columns`, `all`) with manual integer counts (`rowCount`, `colCount`).
   - Add `regionEdgeWidth(..., scratch: EdgeWidthScratch = EdgeWidthScratch())` keeping the existing signature backward-compatible for tests/callers.
   - Replace `ArrayList<Double>` with primitive `DoubleArray` append (doubling capacity on growth) and replace `values.sorted()` with in-place `java.util.Arrays.sort(arr, 0, count)` on `rows`, `columns`, and `all` (copying `rows[0..rowCount)` + `columns[0..colCount)` into `all` via `System.arraycopy` before sorting).
   - For the row scan (`L174-L178`), bulk-read each row slice `(left..right)` into `scratch.rowBytes` using a duplicated read-only view or `buffer.position(rowStart); buffer.get(rowBytes, 0, byteLen)` (restoring or using `buffer.duplicate()` once per call) and compute luma from the `ByteArray` instead of per-channel direct `ByteBuffer.get(offset)` calls.
2. **Eliminate allocations in `pagePoint()`, `pickPrintSpot()`, and `pageCoordinates()` (`PrintSpot.kt`):**
   - In `pagePoint()`, read `corners.topLeft`, `topRight`, `bottomRight`, `bottomLeft` directly without `listOf(...)`.
   - In `pickPrintSpot()`, hoist all 8 corner coordinates (`ax, ay, bx, by, cx, cy, dx, dy`) into local `Double`s before the `cell` loop, inline the bilinear interpolation and rotation mapping into local `fx`/`fy` primitives (zero `DocumentPoint`, `List`, or `Pair` allocations inside the 5,184-iteration loop), and replace `(0 until 9).filter { ... }.minBy { ... }` (`L73-L74`) with a single 9-iteration primitive loop tracking `bestCell` and `bestDistSq`.
   - In `pageCoordinates()` (`L273-L294`), hoist the 8 corner coordinates before `repeat(20)` and compute bilinear evaluation directly without calling `pagePoint()`.
3. **Inline bounding box and buffer mapping in `LiveDocumentDetector.edgeWidth()` (`LiveDocumentDetector.kt`):**
   - Keep an executor-confined `private val edgeScratch = EdgeWidthScratch()` on `LiveDocumentDetector`.
   - In `edgeWidth()`, compute `left/top/right/bottom` directly from `area.topLeft..bottomLeft` using primitive `minOf`/`maxOf` and map directly into buffer `(x0, y0, x1, y1)` for `rotationDegrees` (`0/90/180/270`) without allocating `listOf(...)`, `TextRegion`, `Pair`, or `IntArray(4)`, and pass `edgeScratch` to `regionEdgeWidth(...)`.
4. **Cache `FocusEvidence.floor()` (`FocusEvidence.kt`):**
   - Store `private var cachedFloor = FLOOR_DEFAULT` and `private val sortScratch = DoubleArray(FLOOR_SAMPLES)` on `FocusEvidence`.
   - Update `cachedFloor` only inside `learn()` (copying `widths` via `System.arraycopy` into `sortScratch` and calling `Arrays.sort(sortScratch, 0, count)`) and reset `cachedFloor = FLOOR_DEFAULT` inside `reset()`.
   - Make `floor()` return `cachedFloor` in O(1), and replace `listOfNotNull(rows, columns).minOrNull() ?: edges.median` (`L82`) with primitive nullable branching (`when`).
5. **Sample only 48 rows + 48 columns in `PhotoSharpness.kt`:**
   - Replace the full `IntArray(bitmap.width * bitmap.height)` + `ByteArray(pixels.size)` conversion (`L38-L44`) with a `bitmapEdgeWidth(bitmap, scratch)` helper (or overload in `PrintSpot.kt` sharing `edgeWidths` and `median`) that reads only the `minOf(EDGE_LINES, height)` sampled rows via `bitmap.getPixels(rowBuf, 0, width, 0, y, width, 1)` and `minOf(EDGE_LINES, width)` sampled columns via `bitmap.getPixels(colBuf, 0, 1, x, 0, 1, height)` using reusable `IntArray(maxOf(width, height))` buffers.

## Ownership and boundary rules

- `EdgeWidthScratch` on `LiveDocumentDetector` is strictly confined to the `DocumentScannerLive` executor; `PhotoSharpness.kt` runs on the image worker and uses its own local/worker-scoped scratch.
- Do not mutate the caller's `ByteBuffer` `position`/`limit` in `regionEdgeWidth` (use `buffer.duplicate()` once before the row loop).
- Keep `edgeWidths()` and `median` outputs bit-identical to the original implementation for identical pixel inputs.

## Tests and expected results

- Existing JVM tests `PrintSpotTest`, `FocusEvidenceTest`, `PhotoSharpnessTest`, and `GuideSpotTest` must pass unchanged.
- Add JVM tests verifying:
  - `regionEdgeWidth` produces identical `EdgeWidth` values across reused `EdgeWidthScratch` calls (testing both `pixelStride == 1` and `pixelStride == 4`, non-zero `left`/`top` crops, and preserving caller `ByteBuffer.position()`).
  - `PhotoSharpness` sampled row/column bitmap measurement matches full-luma `regionEdgeWidth` bit-for-bit on a synthetic `Bitmap`.
  - `FocusEvidence.floor()` updates identically on `learn()` and resets on `reset()`.

## Validation commands

- Android JVM: `npm run test:native -- -Test '*PrintSpotTest,*FocusEvidenceTest,*PhotoSharpnessTest,*GuideSpotTest'`.
- Android device (when reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.LiveDocumentDetectorTest'`.
- `git diff --check`.
- Report any unavailable SDK/device explicitly.

## Completion criteria

- `regionEdgeWidth` performs zero `Double` boxing, zero `ArrayList` allocations when given `EdgeWidthScratch`, and bulk-reads rows from `ByteBuffer`.
- `pickPrintSpot` and `pageCoordinates` perform zero heap allocations inside their sampling/Newton loops.
- `FocusEvidence.floor()` is O(1) with zero per-frame copy/sort.
- `PhotoSharpness.kt` no longer allocates full-bitmap `IntArray`/`ByteArray` buffers.
- All JVM and available device tests pass.

## Proposed commit title

perf(android): remove per-frame allocations in PrintSpot, FocusEvidence, and PhotoSharpness
