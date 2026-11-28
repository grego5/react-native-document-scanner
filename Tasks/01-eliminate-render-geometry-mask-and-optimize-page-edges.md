# 01 — Eliminate render-geometry mask warp and optimize page-edge remapping

[Back to task index](../TASKS.md)

Status: Completed (host C++ verified; Android device tests pending)
Complexity: Medium
Dependencies: None

## Objective

Remove the full-resolution (up to 32 MB) `sourceMask`/`warpedMask` `cv::warpPerspective` + `countNonZero` overlap check from `renderGeometry`, and reduce memory footprint, redundant inversions, allocations, and cache thrashing in `PageEdges` and `PageEdgesRemap`.

## Non-goals

Do not change `DocumentFilters.cpp` or `FieldKernels.cpp` (Task 02), do not change public `RenderGeometry.hpp` signatures or output polygon normalization, and do not relax overlap rejection for empty or sub-pixel-sliver quads.

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/engine.md` — boundary, coordinates, and processing invariants
- `cpp/src/RenderGeometry.cpp` — `renderGeometry` (`L11-L77`)
- `cpp/src/internal/PageEdges.hpp` — `findPageEdges`, `remapPageEdges`
- `cpp/src/PageEdges.cpp` — `strongestStep` (`L32-L58`), `keepInside` (`L166-L169`), `findPageEdges` (`L195-L217`)
- `cpp/src/PageEdgesRemap.cpp` — `kStripRows`, `remap` (`L6-L37`)
- `cpp/tests/RenderGeometryTest.cpp` — overlap rejection, allocator non-invocation (`L223-L232`), and curved-edge parity

## Current behavior and invariants

- `renderGeometry` rejects quads with no valid pixel overlap (`std::runtime_error`) *before* calling `allocate`.
- Both non-overlapping quads (`polygon.size() < 3`) and degenerate/sub-pixel slivers whose integer output pixels never map into `[0, size.width) × [0, size.height)` must still throw before `allocate` is called.
- `findPageEdges` runs only when `follow && inside` and inspects border strips around the 4 page sides on a blurred warped view (`sigma = 1.2`).
- `PageEdgesRemap::remap` maps output pixels `(x, y)` through edge offsets and `inverse` homography using `cv::INTER_LINEAR` and `cv::Scalar(248, 248, 248, 255)` border fill.
- `cpp/CMakeLists.txt` compiles `RenderGeometry.cpp` and `PageEdges.cpp` with `-ffp-contract=off` and `PageEdgesRemap.cpp` with `-O2`.

## Implementation steps

1. **Replace full-resolution mask warp in `cpp/src/RenderGeometry.cpp`:**
   - Compute `g::Matrix h` and `auto polygon = g::normalizedOutputPolygon(g::clipImageToCorners(q, size), h, output);` immediately after checking `inside` and before any pixel overlap test.
   - If `polygon.size() < 3`, throw `std::runtime_error("The selected document does not overlap the captured image.")`.
   - Always witness at least one integer output pixel `(x, y)` in `[0, output.width) × [0, output.height)` that maps under `inverse` (`cv::Mat` already computed at `L43`) into `0 <= cvRound(sx) < size.width && 0 <= cvRound(sy) < size.height` (do **not** skip when `inside == true`, because a valid inside quad producing a 1×1 output can still round its sole sample outside `[0, size.width) × [0, size.height)`). Probe the centroid of `polygon` (clamped to output bounds) first for O(1) success; if the centroid probe misses, clip `q` against the full nearest-neighbor sampling region `[-0.5, size.width - 0.5] × [-0.5, size.height - 0.5]`, project its bounding box through `homography`, and scan that clamped integer box (falling back to full output bounds if any projected vertex has non-positive `w`). Throw `std::runtime_error("The selected document contains no captured image pixels.")` if no pixel maps inside `source`.
2. **Pass precomputed `inverse` into `findPageEdges` (`cpp/src/internal/PageEdges.hpp`, `cpp/src/PageEdges.cpp`, `cpp/src/RenderGeometry.cpp`):**
   - Extend `internal::findPageEdges(const cv::Mat &rgba, const cv::Mat &homography, const cv::Mat &inverse, int width, int height)` so `keepInside()` reuses `inverse` instead of re-inverting `homography`.
3. **Optimize `cpp/src/PageEdges.cpp`:**
   - Restrict the warp + `GaussianBlur(sigma = 1.2)` canvas to the 4 edge strips read by `strongestStep()`, padding each strip inward by 4 px (Gaussian half-kernel for `sigma = 1.2`) so border blur values are bit-identical to the full canvas, and avoid blurring the unused alpha channel if warping 3-channel or masked strips cleanly matches `RenderGeometryTest.cpp`.
   - Reuse one pre-allocated `std::array<std::vector<int>, 3>` (or flat stack/member buffer) across all 4 sides × 31 stations instead of allocating 372 vectors per render.
   - In `strongestStep()`, compare `squared >= bestStepSq` instead of computing `std::sqrt(squared)` ~11,000 times per render, taking `std::sqrt` only when returning/thresholding the winning step if needed.
4. **Optimize `cpp/src/PageEdgesRemap.cpp`:**
   - Reduce `kStripRows` from `128` to `32` (or `16`) so each worker's `CV_32FC2` remap table fits in L2 cache (≤1 MB at `width = 4096`).
   - Hoist per-row homography linear terms outside the `x` loop: compute `const double rx0 = -l * h[0] + h[2]`, `const double dh0 = slope * h[0]` (and similarly for `h[3], h[5]` and `h[6], h[8]`) and `const double oneMinusV = 1.0 - v`, evaluating `rx0 + x * dh0` (avoiding incremental `+=` drift across 4096 columns).
   - Specialize the inner loop when `topOffsets` and `bottomOffsets` are both straight/zero (or pass null pointers from `remapPageEdges` when `!edges[0] && !edges[2]`) so `py = y` is constant for the entire row (`h[1] * y`, `h[4] * y`, `h[7] * y` hoisted out of the `x` loop).

## Ownership and boundary rules

- `source` remains strictly read-only (`PixelLease` non-escaping borrow).
- Do not invoke `allocate` until all validation and overlap checks succeed.
- Keep `cpp/include/document_scanner/RenderGeometry.hpp` ABI/API unchanged.

## Tests and expected results

- Existing `cpp/tests/RenderGeometryTest.cpp` (`render_geometry_contracts`) must pass unchanged, including non-overlapping quad rejection, sub-pixel sliver rejection without invoking `allocate`, and curved-edge geometry parity.
- Add a focused test in `cpp/tests/RenderGeometryTest.cpp` exercising: (a) an `inside == false` partially overlapping quad (verifying polygon and warped pixels match), (b) a sub-pixel edge sliver outside integer pixel centers (verifying rejection before `allocate`), and (c) curved left/right edges with straight top/bottom edges (verifying remap fast path matches general path).

## Validation commands

- Portable C++ core: build `cpp/CMakeLists.txt` with `-DDOCUMENT_SCANNER_BUILD_TESTS=ON` (Release) and run `ctest --test-dir <build-dir> -C Release -R "render_geometry_contracts|geometry_contracts" --output-on-failure`.
- Android (when device reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.GeometricRenderTest,com.margelo.nitro.documentscanner.processing.RenderBoundaryTimingTest'`.
- `git diff --check`.
- If a host OpenCV toolchain or Android device is unavailable in the execution environment, report the exact skipped command and environment reason explicitly; do not mark device validation complete without running it.

## Completion criteria

- Full-resolution `sourceMask`/`warpedMask` allocation and warp are removed from `renderGeometry`.
- `PageEdges` reuses `inverse`, avoids interior warp/blur and 372 per-station allocations, and eliminates inner-loop `std::sqrt`.
- `PageEdgesRemap` uses L2-sized strips, hoisted row-linear homography terms, and a straight top/bottom fast path.
- All portable C++ geometry/render tests (and Android device tests when available) pass with zero tolerance widening.

## Proposed commit title

perf(cpp): skip render overlap mask warp and optimize page-edge remapping
