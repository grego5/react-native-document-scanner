# 05 — Eliminate Android JNI array copies and split FastCores worker verification

[Back to task index](../TASKS.md)

Status: In Progress (JNI & Kotlin copy removals completed & Android JVM verified; FastCores split out for device verification)
Complexity: Medium
Dependencies: None

## Objective

Eliminate per-frame JNI double-copies, vector reallocations, and single-executor Kotlin scratch allocations across `NativeMotion`, `NativeLiveGuide`, `NativeGeometry`, `GuideStabilizer`, and `DocCornerSession`, and fix `FastCores`'s per-range spin-barrier stall in a separate commit gated on device affinity/timing verification.

## Non-goals

Do not alter `GyroHistory.kt` locking or sensor queries (Task 07), do not modify `PrintSpot.kt` (Task 06), and do not alter public Nitro or portable C++ interfaces.

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/android/camera.md` — Android live pipeline threading
- `android/src/main/cpp/FastCores.cpp` — `collectWorkers` (`L97-L114`), `applyToWorkers` (`L117-L126`), `pinNative` (`L155-L170`)
- `android/src/main/cpp/NativeMotion.cpp` — `values` (`L13-L18`), `fitNative` (`L39-L42`), `gyroNative` (`L55-L59`), `rotationWarpNative` (`L93-L96`), `updateNative` (`L167-L195`)
- `android/src/main/cpp/NativeLiveGuide.cpp` — `L10-L35`
- `android/src/main/cpp/NativeGeometry.cpp` — `L28-L44`, `L81-L85`
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/NativeMotion.kt` — `NativeFlowEstimator.update` (`L42-L44`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/GuideStabilizer.kt` — `call` (`L54-L58`)
- `android/src/main/java/com/margelo/nitro/documentscanner/processing/DocCornerSession.kt` — `decodeOutput` (`L92`)

## Current behavior and invariants

- `FastCores.pinNative(true)` pins the calling thread and OpenCV's persistent worker pool to fast cores while `pinned > 0`, and releases them when `pinned` drops back to `0`. `applyToWorkers` prunes exited worker TIDs on `ESRCH`.
- `NativeMotion`, `NativeLiveGuide`, and `NativeGeometry` preserve all existing null/length/NaN validation and exception types.
- `NativeFlowEstimator` and `GuideStabilizer` are used exclusively on the single-threaded `DocumentScannerLive` executor (except isolated unit tests).

## Implementation steps

1. **Split `FastCores.cpp` into its own follow-up commit (`android/src/main/cpp/FastCores.cpp`):**
   - **Correctness fix (land independently):** In `collectWorkers()`, register `self = gettid()` and increment `arrived.fetch_add(range.end - range.start, std::memory_order_relaxed)` **once per `parallel_for_` callback invocation** (not inside `for (int task = range.start; task < range.end; ++task)`), so a worker assigned `range.size() >= 2` cannot block itself from incrementing `arrived` for its own remaining tasks. Check `arrived.load(std::memory_order_relaxed) < threads` before calling `steady_clock::now()`.
   - **Do not skip `collectWorkers()` based on `workers.size()` alone:** A cached TID count cannot prove those TIDs are the current OpenCV worker pool threads. Measure affinity and wait time on a physical device (`-Measure`) before introducing any discovery skip.
2. **Eliminate JNI heap double-copies and reallocations (`android/src/main/cpp/NativeMotion.cpp`, `NativeLiveGuide.cpp`, `NativeGeometry.cpp`):**
   - Add a small helper template `template <size_t N> std::array<jdouble, N> readFixed(alias_ref<JArrayDouble> a)` using 3-arg `a->getRegion(0, N, buf.data())` (and similarly for `JArrayLong`), replacing 2-arg heap `getRegion` + `std::vector` copies for all fixed-size inputs (`corners`, `transform`, `frame`, `rotation`, `optics`, `speed`, `gyro`, `NativeLiveGuide`, `NativeGeometry`).
   - In `NativeMotion.cpp` `fitNative` and `gyroNative`, `reserve()` `tracks` and `samples` before populating, and copy directly from a single `getRegion` buffer (eliminating the second `std::vector<double>` copy).
   - In `NativeFlowEstimator::updateNative`, write into a stack `double v[14]` and `const size_t len = r.transform ? 14 : 6`, matching `NativeLiveGuide.cpp:29`, eliminating the guaranteed `v.insert(...)` reallocation on every 30 fps frame.
3. **Reuse single-executor scratch arrays in Kotlin (`NativeMotion.kt`, `GuideStabilizer.kt`, `DocCornerSession.kt`):**
   - In `NativeFlowEstimator` (`NativeMotion.kt`), store reusable `private val frameScratch = LongArray(2)` and `private val regionScratch = DoubleArray(8)` populated in place instead of allocating `longArrayOf(...)` and `region.motionValues()` per frame.
   - In `GuideStabilizer` (`GuideStabilizer.kt`), store reusable `private val timingScratch = LongArray(2)` and `private val cornerScratch = DoubleArray(8)`, and add an offset parameter (`offset: Int = 0`) to `motionCorners(v, offset)` so `GuideStabilizer.call` reads `v[4..11]` directly without `v.copyOfRange(4, 12)`.
   - In `DocCornerSession.kt:92` (`decodeOutput`), construct the 4 `DocumentPoint`s directly (`DocumentCorners(DocumentPoint(v[0], v[1]), ...)`) instead of `(0..3).map { ... }`.

## Ownership and boundary rules

- Do not remove `make_global(plane)` `PixelLease` retention unless you explicitly verify via `use_count()` assertion that synchronous non-escape holds; prefer leaving `PixelLease` lifetime safe if unsure, or document the synchronous non-escape invariant explicitly.
- Keep `FastCores::workersLock` and `pinLock` lock ordering strict (`pinLock` outer, `workersLock` inner) to prevent lock-order inversions.

## Tests and expected results

- `FastCoresTest` passes on Android, including repeated `FastCores.run` calls without stalling when another thread exercises OpenCV concurrently.
- `FlowMotionEstimatorTest`, `GuideStabilizerTest`, `NativeGeometryTest`, `GateMotionTest`, and `DocCornerNetRuntimeTest` pass unchanged.
- Add a focused test in `FastCoresTest` verifying consecutive `FastCores.run` calls do not re-trigger the 20 ms wait once workers are collected.

## Validation commands

- Android JVM: `npm run test:native -- -Test '*NativeCornerGeometryTest'` (and any JVM motion/guide tests).
- Android device (when reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.FastCoresTest,com.margelo.nitro.documentscanner.processing.FlowMotionEstimatorTest,com.margelo.nitro.documentscanner.processing.GuideStabilizerTest,com.margelo.nitro.documentscanner.processing.NativeGeometryTest,com.margelo.nitro.documentscanner.processing.GateMotionTest'`.
- `git diff --check`.
- Report any unavailable device/SDK explicitly.

## Completion criteria

- `FastCores` skips `collectWorkers()` when all OpenCV workers are already tracked and increments `arrived` by `range.end - range.start` outside any per-task loop.
- Fixed-size JNI array reads in `NativeMotion.cpp`, `NativeLiveGuide.cpp`, and `NativeGeometry.cpp` use stack `std::array`s without heap double-copies, and `updateNative` uses a stack `double[14]`.
- `NativeFlowEstimator`, `GuideStabilizer`, and `DocCornerSession` avoid per-frame scratch allocations.
- All applicable Android tests pass.

## Proposed commit title

perf(android): fix FastCores worker barrier and eliminate per-frame JNI copies
