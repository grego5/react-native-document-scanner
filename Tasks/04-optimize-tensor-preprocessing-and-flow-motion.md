# 04 — Optimize tensor preprocessing, optical flow, and motion RANSAC

[Back to task index](../TASKS.md)

Status: In Progress (Pass A completed & host C++ verified; Pass B pending)
Complexity: High
Dependencies: None

## Objective

Eliminate per-tap `PixelView::at()` calls, double switches, and portrait cache thrashing in `TensorPreprocessor::prepare`; eliminate full-res luma copies, 5 redundant float passes, and ~18 per-frame vector allocations in `FlowEstimator::update`; and remove per-pair RANSAC vector allocations and ~3,200 `std::hypot` calls in `motion::similarity`.

## Non-goals

Do not modify Android JNI wrappers (Task 05) or iOS ObjC++ bridges (Task 09), and do not change model normalization constants, triangle-filter tap weights, LK pyramid parameters, or flow/motion acceptance thresholds.

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/engine.md` — corner model preprocessing and live flow contracts
- `cpp/include/document_scanner/Tensor.hpp` — `TensorPreprocessor`, `Weights` (`L28-L39`)
- `cpp/src/Tensor.cpp` — `weights` (`L65-L87`), `prepare` (`L89-L185`)
- `cpp/src/Pixels.cpp` — `PixelView::at` (`L38-L50`)
- `cpp/src/FlowEstimator.cpp` — `FlowEstimator::State` (`L17-L145`), `update` (`L153-L226`)
- `cpp/src/Motion.cpp` — `residual` (`L29-L31`), `similarity` (`L81-L120`), `projected` (`L185-L188`), `peakRate` (`L322-L330`)
- `cpp/tests/TensorTest.cpp`, `cpp/tests/MotionTest.cpp`, `tests/fixtures/parity/corners.tsv`

## Current behavior and invariants

- `TensorPreprocessor::prepare` must produce bit-exact float32 NHWC outputs matching `corners.tsv` and Pillow reference goldens (preserving horizontal-first 8-bit fixed-point rounding with `kPrecision = 1<<22`, `kRounding = 1<<21`, and `-ffp-contract=off`), and must throw `std::invalid_argument` if any RGBA/BGRA tap inside the crop has `alpha != 255`.
- `FlowEstimator::update` uses exact integer luma `(77 * p[red] + 150 * p[1] + 29 * p[blue]) >> 8` (do **not** replace with `cv::cvtColor`, whose rounding differs) and exact light normalization `level[i] * 40.f / (sqrt(spread[i]) + 8.f) + 128.f` with `cv::saturate_cast<uchar>` under `-ffp-contract=off`.
- `motion::similarity` preserves first-tie wins (`>` strict inequality) across the deterministic `(i, j)` pair schedule.

## Implementation steps

Ship in two explicit passes with before-and-after measurements:

**Pass A (safe copy/allocation removals):**
1. **Borrow unit-stride `gray8` crop and reuse scratch vectors in `cpp/src/FlowEstimator.cpp`:**
   - When `gray && l.pixelStride == 1`, wrap the crop pointer directly in a local read-only `cv::Mat srcCrop(int(crop.height), int(crop.width), CV_8UC1, const_cast<uint8_t*>(cropPtr), l.rowStride)` (never escaping `update()`, keeping `s.previous` owned) and pass it directly to `cv::resize(srcCrop, s.current, ...)` (or `srcCrop.copyTo(s.current)` if unscaled), skipping `s.full` allocation and row-by-row `memcpy`.
   - For non-unit-stride or RGBA/BGRA inputs, hoist `if (gray)` outside the `x` loop (and swap `s.full`/`s.current` when unscaled instead of `s.full.copyTo(s.current)`).
   - Move `from`, `to`, `back`, `ok`, `backOk`, `error`, `backError`, `speeds`, `speedsIn`, and `tracks` onto `FlowEstimator::State` as reusable member vectors (calling `.clear()` per frame) and use a stack `cv::Point polygon[4]` in `selectRegion()`.
   - Hoist `invW = 3.0 / (bounds[2] - bounds[0])` and `invH = 3.0 / (bounds[3] - bounds[1])` out of the `for (int i = 0; i < detected; ++i)` loop, and replace `std::sort` on `speeds` and `speedsIn[i]` (`L126, L130`) with `std::nth_element`.
2. **Materialize winning RANSAC inliers once in `cpp/src/Motion.cpp`:**
   - Inside `similarity()`'s `(i, j)` loop (`L84-L101`), count matching inliers in an `int count` without allocating `std::vector<Track> inliers`; when `count > bestCount`, store `bestCount = count; bestModel = m;`. After the loop, if `bestCount < required`, return `{}`; otherwise reserve and materialize `best` once from `bestModel`.

**Pass B (benchmarked numerical/tiling changes — require bit-exact / boundary equivalence checks):**
3. **Hoist orientation/format, flatten weights, and benchmark transposed tiling in `cpp/include/document_scanner/Tensor.hpp` and `cpp/src/Tensor.cpp`:**
   - Replace `std::vector<Weights>` with flat `FlatWeights` storage, resolve `(orientation, crop, format, rowStride, pixelStride)` once before the loops, and run a contiguous vertical accumulation pass with reusable `rowSums`.
   - Benchmark transposed-orientation tiling (`rotate90`, `rotate270`, `transpose`, `transverse`) independently and require **bit-exact** parity with `corners.tsv` and the naive reference formula.
4. **Numerical changes in `FlowEstimator.cpp` and `Motion.cpp`:**
   - Treat fused light normalization in `FlowEstimator.cpp` (`L209-L215`) and squared threshold comparisons (`residualSq`, `scaleSq`, `bx*bx + by*by > 1.0`, `peakSq`) in `Motion.cpp` / `FlowEstimator.cpp` as numerical changes; land only after boundary tests demonstrate equivalent tracking decisions and before/after timing confirms a real win (`-Measure` on Android `EngineParityTimingTest`).

## Ownership and boundary rules

- Zero-copy `cv::Mat srcCrop` in `FlowEstimator::update` must remain strictly local to `update()` and never be swapped into `s.previous` or `s.current`.
- `TensorPreprocessor` remains single-owner/serialized by platform inference queues (`DocCornerSession` / `CornerInference`).
- Public C++ headers keep binary/API compatibility (only private members of `TensorPreprocessor` change).

## Tests and expected results

- `cpp/tests/TensorTest.cpp` (`tensor_contracts`) must pass bit-for-bit against `tests/fixtures/parity/corners.tsv` for all 8 orientations, crops, pixel formats (`rgba8`, `bgra8`, `rgb8`, `bgr8`, `gray8`), and transparent-alpha rejection.
- `cpp/tests/MotionTest.cpp` (`motion_contracts`) and `cpp/tests/LiveGuideTest.cpp` (`live_guide_contracts`) must pass unchanged.
- Add a focused test in `cpp/tests/TensorTest.cpp` verifying `rotate90` and `rotate270` with odd/non-tile-multiple crop dimensions match the exact naive reference formula, and a test in `cpp/tests/MotionTest.cpp` exercising repeated `FlowEstimator::update` calls with changing region/geometry to verify reused scratch vectors never leak stale tracks across frames.

## Validation commands

- Portable C++ core: build `cpp/CMakeLists.txt` with `-DDOCUMENT_SCANNER_BUILD_TESTS=ON` (Release) and run `ctest --test-dir <build-dir> -C Release -R "tensor_contracts|motion_contracts|live_guide_contracts" --output-on-failure`.
- Android (when device reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.NativeTensorPreprocessorTest,com.margelo.nitro.documentscanner.processing.FlowMotionEstimatorTest,com.margelo.nitro.documentscanner.processing.FlowDocumentMotionTest,com.margelo.nitro.documentscanner.processing.LiveDocumentMotionTest,com.margelo.nitro.documentscanner.processing.EngineParityTimingTest'`.
- `git diff --check`.
- Report any unavailable toolchain/device explicitly.

## Completion criteria

- `TensorPreprocessor::prepare` performs zero `PixelView::at()` calls in inner loops, uses flat weight storage, tiles transposed orientations, and runs a contiguous vertical accumulation pass while matching `corners.tsv` bit-for-bit.
- `FlowEstimator::update` avoids full-res luma copies on `gray8` stride-1, fuses light normalization to 2 loops, reuses scratch vectors, and uses `std::nth_element`.
- `motion::similarity` allocates zero vectors inside the `(i, j)` RANSAC search and replaces inner-loop `std::hypot` with squared norms.
- All portable C++ and available device tests pass.

## Proposed commit title

perf(cpp): optimize tensor preprocessing, optical flow, and motion RANSAC
