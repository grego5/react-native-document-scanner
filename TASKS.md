# Document scanner hot-path efficiency plan

Status: In Progress (Tasks 01–03 & 04 Pass A host C++ verified; Tasks 05 JNI, 06, 07 safe cut & 08 Android JVM verified; Tasks 11–12 JS/TS checks verified; iOS 09–10 and device/Pass-B follow-ups pending)

Optimize verified hot paths across the document scanner workflow—shared C++20 engine, Android Kotlin/JNI, iOS Swift/ObjC++, and TypeScript/React—by consolidating passes and array chains, hoisting reusable derivatives upstream, replacing linear scans with indexed lookups, and eliminating redundant buffers, allocations, and lock contention.

## Required constraints

- Preserve all public Nitro specs, generated bindings, coordinate contracts (normalized upright TL/TR/BR/BL), session lifecycle guarantees, and parity fixture tolerances (`tests/fixtures/parity/`). Do not hand-edit `nitrogen/generated/`.
- Preserve bit-exact outputs where fixtures require them (`TensorPreprocessor::prepare` against `corners.tsv`, `GrayscalePng` against `gray-png.tsv`, `PdfWriter` against `pdf-placement.tsv`, and `-ffp-contract=off` floating-point rounding rules).
- Keep platform handles out of `cpp/include/document_scanner/`; pixels remain borrowed synchronously through `PixelLease` without escaping.
- Keep existing JNI kernel test entry points (`android/src/main/cpp/FieldKernels.cpp`) working via defaulted parameters or overloads so Android instrumentation tests remain intact.
- Keep private photos, recordings, and benchmark reports under ignored `.local/`. Hardware camera validation requires a human shutter tap.
- Separate executed checks from unavailable environments (e.g., no reachable Android device, no Mac/Xcode simulator) and report exact commands, counts, and skips before marking any task `Completed`.
- Capture before-and-after measurements on the targeted hot path for each performance change (on Android, pass `-Measure` to `npm run test:device` for timing, parity, and trace recording suites).
- Read `AGENTS.md` and the owning reference under `.agents/skills/docs/SKILL.md` before editing a subsystem.

## Execution order

Tasks are grouped by subsystem with only real technical dependencies enforced, so low-risk copy/allocation wins can ship independently ahead of behavior-sensitive tracking, sensor-timing, and batching changes:

- **Stage 1 — Shared C++ render, filter & export core** (`01`–`03`): eliminate full-resolution mask warps (while always witnessing a valid sample before `allocate`), 48–64 MB buffer clones, unfused filter/kernel passes, and redundant PNG/PDF copies.
- **Stage 2 — Shared C++ live inference & motion core** (`04`): split into safe copy/allocation removals first (unit-stride luma crop borrow, single RANSAC inlier materialization) and separately benchmarked numerical/tiling changes (tensor tiling, fused normalization, squared thresholds).
- **Stage 3 — Android native hot paths** (`05`–`08`): eliminate fixed-size JNI copies (`05`, with `FastCores` worker discovery split out for device affinity/timing verification), eliminate per-frame boxing/sorts in `PrintSpot`/`FocusEvidence`/`PhotoSharpness` (`06` — ready as a whole), move `GyroHistory` JNI outside its lock and carefully validate sensor-history changes against recorded traces (`07`), and optimize export thumbnails/loaders/resource cleanup/overlays (`08`).
- **Stage 4 — iOS native hot paths** (`09`–`10`): unlock `CVPixelBuffer` before `invoke()`, benchmark direct tensor writes, and preserve both `preview.freeze` and `StillShot.save` shutter-frame consumers (`09`); split `SessionResources` cleanup and capture-state reporting from render/import copy removals and 60–120 fps view fixes (`10`).
- **Stage 5 — TypeScript / React Native session & example UI** (`11`–`12`): keep `pending` on equal `sourceVersion` in `ScanSession.synchronize()` first and gate in-place COW batching on explicit edge-case tests (`11`); stabilize example review/camera renders including memoizing `useScanReview`'s returned `session` object (`12`).

## Task index

| # | Task | Stage | Complexity | Dependencies | Status |
| --- | --- | --- | --- | --- | --- |
| 01 | [Eliminate render-geometry mask warp and optimize page-edge remapping](Tasks/01-eliminate-render-geometry-mask-and-optimize-page-edges.md) | 1 — Shared C++ | Medium | None | Completed (host C++ verified) |
| 02 | [Consolidate document filter buffers, passes, and SIMD field kernels](Tasks/02-consolidate-document-filter-passes-and-kernels.md) | 1 — Shared C++ | High | [01](Tasks/01-eliminate-render-geometry-mask-and-optimize-page-edges.md) | Completed (host C++ verified) |
| 03 | [Optimize grayscale PNG packing and buffered PDF I/O](Tasks/03-optimize-grayscale-png-and-pdf-io.md) | 1 — Shared C++ | Medium | None | Completed (host C++ verified) |
| 04 | [Optimize tensor preprocessing, optical flow, and motion RANSAC](Tasks/04-optimize-tensor-preprocessing-and-flow-motion.md) | 2 — Shared C++ | High | None | In Progress (Pass A host C++ verified; Pass B pending) |
| 05 | [Eliminate Android JNI array copies and split FastCores worker verification](Tasks/05-optimize-android-jni-bridges-and-fastcores.md) | 3 — Android | Medium | None | In Progress (JNI/Kotlin copies JVM verified; FastCores split out) |
| 06 | [Eliminate Android PrintSpot, FocusEvidence, and PhotoSharpness allocations](Tasks/06-optimize-android-print-sharpness-and-focus-evidence.md) | 3 — Android | Medium | None | Completed (Android JVM verified) |
| 07 | [Consolidate Android sensor history queries and per-frame detector work](Tasks/07-consolidate-android-sensor-history-and-camera-frame-work.md) | 3 — Android | High | None | In Progress (safe first cut JVM verified; upstream sensor derivatives gated on trace replay) |
| 08 | [Optimize Android session exports, image loaders, resource cleanup, and overlays](Tasks/08-optimize-android-session-exports-loaders-and-views.md) | 3 — Android | Medium | [02](Tasks/02-consolidate-document-filter-passes-and-kernels.md) | Completed (Android JVM verified; device tests pending) |
| 09 | [Optimize iOS live tracking, inference bridge, and capture frame pipelines](Tasks/09-optimize-ios-live-tracking-and-inference-bridge.md) | 4 — iOS | High | None | Planned |
| 10 | [Optimize iOS session snapshots, rendering/imports, and 60–120 fps views](Tasks/10-optimize-ios-session-rendering-imports-and-views.md) | 4 — iOS | Medium | [02](Tasks/02-consolidate-document-filter-passes-and-kernels.md), [03](Tasks/03-optimize-grayscale-png-and-pdf-io.md) | Planned |
| 11 | [Optimize JS ScanSession synchronization, delta coalescing, and view wrappers](Tasks/11-optimize-js-scan-session-sync-and-view-wrappers.md) | 5 — TypeScript | Medium | None | Completed (`npm run check` verified) |
| 12 | [Stabilize example scanner and review renders, modals, and lookups](Tasks/12-stabilize-example-scanner-and-review-renders.md) | 5 — TypeScript | Low | None | Completed (`npm run check` verified) |
