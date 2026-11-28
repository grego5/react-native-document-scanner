# 07 — Consolidate Android sensor history queries and per-frame detector work

[Back to task index](../TASKS.md)

Status: In Progress (safe first cut completed & Android JVM verified; upstream precomputed sensor derivatives gated on recorded trace replay)
Complexity: High
Dependencies: None

## Objective

Release `GyroHistory`'s monitor lock before crossing JNI, resolve the 300 ms / 500 ms gyro turn and 300 ms peak acceleration once upstream on the analysis thread (eliminating duplicate queries and main-thread lock/JNI stalls), optimize `AccelerationHistory.peak()` and `FrameHistory.since()`, and eliminate redundant per-frame work in `LiveDocumentDetector`, `HybridDocumentScannerCameraView.frameStateCallback`, and `CaptureStability.drift()`.

## Non-goals

Do not alter sensor clock domains, steadiness or focus-lock thresholds (`DRIFT_SPAN_NS`, `QUIET_HAND_NS`, `500 ms` turn threshold, `MAX_EXTRAPOLATION_NS`), or `FocusBoxOverlay`/`ImagePagerView`/exports (Task 08).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/android/camera.md` — sensor motion, focus cycle, and trace columns
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/GyroHistory.kt` — `add`, `rotation`, `peakRate`, `blur`, `covers`, `query` (`L12-L80`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/AccelerationHistory.kt` — `peak` (`L27-L35`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/FrameRecord.kt` — `FrameRecord`, `FrameHistory.since` (`L65-L69`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/LiveDocumentDetector.kt` — `analyze` (`L375-L495`, `L636-L645`, `L727`, `L778`)
- `android/src/main/java/com/margelo/nitro/documentscanner/HandMotion.kt` — `read` (`L17-L28`)
- `android/src/main/java/com/margelo/nitro/documentscanner/HybridDocumentScannerCameraView.kt` — `frameStateCallback` (`L251-L322`), `updateSteadiness` (`L2088-L2120`), `updateFocusLock` (`L2200`), `sensedMotion` / `deviceTurned` (`L2325-L2326`)
- `android/src/main/java/com/margelo/nitro/documentscanner/CaptureGate.kt` — `CaptureStability.drift` (`L116-L148`)

## Current behavior and invariants

- `GyroscopeSource` writes `GyroHistory.add()` at ~200 Hz and `AccelerationHistory.add()` at ~100 Hz on `DocumentScannerGyro`.
- `GyroHistory.turn(fromNs, toNs)` returns `null` whenever samples do not cover `[fromNs, toNs]` within `MAX_EXTRAPOLATION_NS` (verified in C++ `motion::rotation`).
- `FrameHistory` assigns strictly contiguous monotonic sequence numbers (`nextSequence++`) into a bounded deque (capacity 32).
- `LiveDocumentDetector` records `FrameRecord` in `finally` (`L639-L643`), re-checking `frames.at(sensorTimestampNs)` if the Camera2 capture result arrived mid-frame.
- `LiveGuideTrace` columns (`drift`, `acceleration`, `blur`, `edges`, `focus`) and capture-gate steadiness semantics must remain unchanged.

## Implementation steps

1. **Release `GyroHistory` monitor lock before JNI (`GyroHistory.kt`):**
   - Extract `private fun copySlice(fromNs: Long, toNs: Long): Pair<LongArray, DoubleArray>` (or a small internal `Slice(val times: LongArray, val rates: DoubleArray)`) marked `@Synchronized` (or `synchronized(this)`). Copy the ring-buffer slice using at most two `System.arraycopy` calls (contiguous prefix + wrap-around suffix) instead of per-element modulo `index(first + i)`.
   - Remove `@Synchronized` from `rotation()`, `peakRate()`, and `blur()`, calling `NativeMotion.gyroNative(slice.times, slice.rates, fromNs, toNs, ZERO_CORRELATION, ...)` **outside** the lock with a `companion object` constant `private val ZERO_CORRELATION = longArrayOf(0L)`.
   - Add a batch helper (e.g., `fun sampleWindow(fromNs: Long, toNs: Long): Slice`) so a caller querying `blur`, `turn(300ms)`, and `turn(500ms)` for the same frame takes **one** lock acquisition and passes the same slice to native queries.
2. **Optimize `AccelerationHistory.peak()` and `FrameHistory.since()` (`AccelerationHistory.kt`, `FrameRecord.kt`):**
   - In `AccelerationHistory.peak(fromNs, toNs)`, scan backward from `i = count - 1 downTo 0` and `break` as soon as `time < fromNs`, skipping entries with `time > toNs` (touching ~4–30 samples instead of all 256).
   - In `FrameHistory.since(sequence)`, preserve `clear()` semantics where an empty buffer with `nextSequence > sequence` must still report `missed = true` (so capture steadiness resets): fast-path `if (entries.isEmpty()) return emptyList<FrameRecord>() to (nextSequence > sequence)` and `if (entries.last().sequence < sequence) return emptyList<FrameRecord>() to (nextSequence > sequence)`. Otherwise compute `val start = (sequence - entries.first().sequence).toInt().coerceAtLeast(0)` with `missed = sequence < entries.first().sequence` and copy only the tail from `start`.
3. **Gate precomputed upstream sensor derivatives on recorded trace comparison (`LiveDocumentDetector.kt`, `FrameRecord.kt`, `HandMotion.kt`, `HybridDocumentScannerCameraView.kt`):**
   - Keep `gyroBlur()`'s own exposure interval `[sensorTimestampNs - GYRO_MARGIN_NS, sensorTimestampNs + rollingShutterSkewNs + exposureNs + GYRO_MARGIN_NS]` (which extends past `sensorTimestampNs`, unlike the 300 ms / 500 ms drift windows).
   - Because reading sensor histories earlier on `DocumentScannerLive` changes which 200 Hz / 100 Hz samples have arrived relative to later main-thread reads, land Step 1 (copy-under-lock, JNI-outside-lock) first, and keep upstream sensor precomputation gated on a dedicated test that controls sample arrival order and checks focus and capture decisions (note: `LiveGuideTraceReplayTest` checks guide stabilization only).
4. **Eliminate redundant per-frame detector work (`LiveDocumentDetector.kt`, `HybridDocumentScannerCameraView.kt`, `CaptureGate.kt`):**
   - Guard `val flowMotion = if (adaptive) frame?.let { ... } else null` (`LiveDocumentDetector.kt:387`) so `flowBlur()` does not allocate `doubleArrayOf` and cross JNI when `!adaptive`.
   - Compute `val predicted` once right after `updateFlow()` (reusing `advanced` returned by `updateFlow()` when `matchingGeometry` and `trackedRegionSensorNs == sensorTimestampNs`, avoiding re-invoking `pageMotion.warp()` 2–3× at `L425, L455, L480, L490`).
   - Reuse `resolvedFrame` in `finally` to avoid a redundant `frames.at()` lookup while preserving the final `gyroBlur()` query on the late-metadata path (`frame == null`) so late in-window gyro samples are included in the capture verdict.
   - Carry `cornersInFrame: Boolean` on `LiveDetectionResult` (already validated at `L778`) so `HybridDocumentScannerCameraView.kt:233` does not re-run `NativeCornerGeometry.prediction()`.
   - In `frameStateCallback` (`HybridDocumentScannerCameraView.kt:251-322`), read `aeState`, `awbState`, `afMode`, `rollingShutterSkew`, `oisMode`, `flashState`, and `nowUptimeNs = SystemClock.uptimeMillis() * 1_000_000` once into local variables *before* `synchronized(metadataLock)`. Store raw `latestAeState: Int?` / `latestAwbState: Int?` under `metadataLock` and format `"${ae ?: "n/a"}/${awb ?: "n/a"}"` only inside `renderStatus()` when `props.showStats` is true.
   - In `CaptureStability.drift()` (`CaptureGate.kt:116-148`), cache reference `(refCx, refCy, refArea)` when `reference` is set and compute centroid/area directly from `DocumentCorners` fields without `DoubleArray(8)` or `Pair` allocations.

## Ownership and boundary rules

- `GyroHistory` and `AccelerationHistory` remain safe for concurrent 200 Hz / 100 Hz writes on `DocumentScannerGyro` and reads from `DocumentScannerLive` (and any fallback caller). Never expose internal ring-buffer arrays directly; always copy into the slice inside the lock.
- Keep `frameStateCallback` metadata updates (`latestFocusMode`, `focus.observeFrame`, `torchPolicy`, `darkScene`, `whiteBalance`, `liveDetector.frames.add`) under `metadataLock` with identical generation guard (`if (generation != metadataGeneration) return`).
- Do not change `LiveGuideTrace` schema or field semantics.

## Tests and expected results

- Existing JVM tests `AccelerationHistoryTest`, `FrameHistoryTest`, `CaptureGateTest`, `CaptureStabilityTest`, `FocusCycleTest`, `FocusPolicyTest`, and `LiveGuideTraceFormatTest` must pass unchanged.
- Add JVM tests verifying:
  - `AccelerationHistory.peak()` handles ring-buffer wrap-around, partial windows, and out-of-range queries identically to full scan.
  - `FrameHistory.since()` returns `emptyList() to false` when up to date, exact tail slices across capacity wrap-around, and `missed = true` when `sequence < first.sequence`.
  - `CaptureStability.drift()` produces identical results across repeated frames against a fixed reference and updates cleanly when reference changes.
- Device tests `LiveDocumentDetectorTest` and `LiveGuideTraceReplayTest` pass with matching guide/focus/motion verdicts.

## Validation commands

- Android JVM: `npm run test:native -- -Test '*AccelerationHistoryTest,*FrameHistoryTest,*CaptureGateTest,*CaptureStabilityTest,*FocusCycleTest,*FocusPolicyTest,*LiveGuideTraceFormatTest'`.
- Android device (when reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.LiveDocumentDetectorTest,com.margelo.nitro.documentscanner.processing.LiveGuideTraceReplayTest'`.
- `git diff --check`.
- Report any unavailable SDK/device explicitly.

## Completion criteria

- `GyroHistory` never holds its monitor lock across JNI and reuses `ZERO_CORRELATION`.
- Main-thread `updateSteadiness()` and `updateFocusLock()` consume upstream frame-recorded gyro/accel derivatives without redundant 300 ms / 500 ms lock/JNI queries.
- `AccelerationHistory.peak()` scans backward, `FrameHistory.since()` indexes directly, `frameStateCallback` does zero string formatting inside `metadataLock`, and `LiveDocumentDetector` eliminates duplicate `warp`, `flowBlur`, `gyroBlur`, and `prediction` calls.
- All JVM and available device tests pass.

## Proposed commit title

perf(android): move GyroHistory JNI out of lock and hoist per-frame sensor derivatives
