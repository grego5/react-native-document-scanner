# 02 — Consolidate document filter buffers, passes, and SIMD field kernels

[Back to task index](../TASKS.md)

Status: Completed (host C++ verified; Android device tests pending)
Complexity: High
Dependencies: [01](01-eliminate-render-geometry-mask-and-optimize-page-edges.md)

## Objective

Eliminate redundant 48–64 MB full-resolution allocations (`rgba.clone()`, `page`, `cv::merge` + `cvtColor`) and unfused full-resolution memory sweeps (`cv::LUT`, `cv::calcHist`, scalar `Field::row`, triple `paperRow` round-trips) across `DocumentFilters.cpp`, `FieldKernels.cpp`, and `NativeRenderGeometry.cpp`.

## Non-goals

Do not alter Android's existing JNI signatures in `android/src/main/cpp/FieldKernels.cpp`, do not alter iOS `ScannerDocumentRender.mm` (Task 10), and do not widen existing filter parity tolerances (`<= 1` intensity level against fixtures/references).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/engine.md` — shared filter and render contracts
- `cpp/src/DocumentFilters.cpp` — `shadows` (`L26-L56`), `evenLighting` (`L61-L117`), `quantile` (`L118-L135`), `measure` (`L143-L212`), `toneCurve` (`L213-L220`), `finish` (`L221-L234`), `filterDocument` (`L250-L303`)
- `cpp/src/internal/Kernels.hpp` — internal kernel signatures
- `cpp/src/FieldKernels.cpp` — `Field::row` (`L26-L34`), `paperRow` (`L61-L71`), `ink` (`L92-L135`), `divide` (`L163-L194`), `grayDivide`
- `android/src/main/cpp/FieldKernels.cpp` — JNI test wrappers (`L34-L72`)
- `android/src/main/cpp/NativeRenderGeometry.cpp` — `renderNative` (`L44-L51`)
- `cpp/tests/DocumentFiltersTest.cpp` — filter and sharpness regression tests

## Current behavior and invariants

- `DocumentFilters::measure()` keeps `smooth` (`CV_8U`), `signedEdges` (`CV_16S`), and `edges` (`CV_8U`) as independently owned `cv::Mat` instances (do **not** alias a single `Mat` across depth changes).
- `FieldKernels.cpp` and `DocumentFilters.cpp` compile with `-ffp-contract=off`; rounding order in `ink` (`x + a*(x - blur) - k*ink` rounded once) and `paperRow` must match existing parity tests (`DocumentFiltersTest.cpp`, Android `FilterParityTest`, `FieldKernelsTest`, `ShadowRemovalTest`).
- `PixelLease` passed to `filterDocument` is read-only; mutating caller pixels in place is only valid when the caller explicitly owns a mutable buffer (such as via `removeDocumentShadows` in-place allocator).
- `android/src/main/cpp/FieldKernels.cpp` calls `internal::ink`, `internal::gain`, `internal::divide`, and `internal::grayDivide` directly for instrumentation tests.

## Implementation steps

1. **Eliminate 64 MB `rgba.clone()` on Android filtered + shadow-removed renders (`android/src/main/cpp/NativeRenderGeometry.cpp`):**
   - When `filter >= 0 && shadows`, allocate a local `cv::Mat warped` via `matAllocator(warped)` in `renderGeometry(...)`, run `removeDocumentShadows(warpedLease, matAllocator(warped))` in place (noting `DocumentFilters.cpp:240` already skips `copyTo` when `corrected.data == rgba.data`), and call `filterDocument(warpedLease, static_cast<DocumentFilter>(filter), false, PixelFormat::bgr8, matAllocator(into))`.
2. **Eliminate 48 MB `page` + 16.7 MP `cvtColor(RGBA2BGR)` (`cpp/src/DocumentFilters.cpp`, `cpp/src/internal/Kernels.hpp`, `cpp/src/FieldKernels.cpp`):**
   - Update `evenLighting` to accept RGBA (`CV_8UC4`) or BGR (`CV_8UC3`): resize the source directly to the 400 px `small` image first, then convert only the tiny 400 px `small` image to 3-channel BGR float (`CV_32FC3`).
   - Support 4-channel RGBA input in `internal::divide` and `internal::grayDivide` (using OpenCV HAL `v_load_deinterleave` for 4 channels, mapping `R/G/B` in BGR order to match the existing `scales`/`weights` channel order without allocating `page`). Keep 3-channel and 1-channel support intact for existing `FieldKernels.cpp` JNI callers.
3. **Eliminate full-res `cv::merge` + `cvtColor` in `enhance` (`cpp/src/DocumentFilters.cpp`, `cpp/src/internal/Kernels.hpp`, `cpp/src/FieldKernels.cpp`):**
   - Add an optional defaulted parameter `cv::Mat* outGray = nullptr` to `internal::divide(...)`.
   - When `outGray != nullptr`, compute OpenCV's fixed-point BT.601 grayscale `(4899 * R + 9617 * G + 1868 * B + 8192) >> 14` directly from the divided `B, G, R` bytes while still in registers/L1, removing `cv::merge(channels, page)` and `cv::cvtColor(page, gray, COLOR_BGR2GRAY)` in `DocumentFilters.cpp:283-285`.
4. **Cache static tone curves and fuse LUT into `internal::ink` (`cpp/src/DocumentFilters.cpp`, `cpp/src/internal/Kernels.hpp`, `cpp/src/FieldKernels.cpp`):**
   - Replace per-render `toneCurve(bool)` `std::pow` computation with two `static const std::array<uint8_t, 256>` tables initialized once (`document == true` and `document == false`).
   - Add an optional defaulted parameter `const uint8_t* lut = nullptr` to `internal::ink(...)` and apply `lut[value]` before storing each output byte, removing the separate full-resolution `cv::LUT` sweep in `finish()` (`L231-L233`).
5. **Optimize `FieldKernels.cpp` hot loops (`cpp/src/FieldKernels.cpp`):**
   - Vectorize `Field::row()` with OpenCV HAL (`v_float32`) and fuse `paperRow()` rounding directly into the bilinear blend pass (eliminating the write-then-reload round-trip).
   - In `internal::ink`: skip `k.resize(width)` when `ink == nullptr`; fuse `inkRow[x] * deepen` into a SIMD pass; hoist `if (inkRow != nullptr)` outside the channel/`x` SIMD loop.
   - In `internal::divide`: hoist `cv::v_setall_f32(scales[c])` out of the `x` loop. Keep exact `(v * scale) / paper` division order unless verified bit-compatible within `FieldKernelsTest` tolerances.
6. **Consolidate smaller multi-pass helpers in `cpp/src/DocumentFilters.cpp`:**
   - Replace `quantile()`'s `cv::calcHist` allocation (~176 calls/render) with a stack `uint32_t hist[256]{}` direct row-pointer loop using `region.total()` for `count`.
   - In `shadows()`: copy `inner` ROI rows directly into `std::vector<float> values` (removing `inner.clone()`), use `std::nth_element` instead of `std::sort`, compute max RGB directly from `small` without 4-channel `cv::split` + 2 `cv::max`, and collapse `max`/`divide`/`min`/`max`/`minMaxLoc` on `paper`/`gain` (`L47-L53`) into a single loop tracking `maximum`.
   - In `evenLighting()`: collapse the `multiply` + `cvtColor` + `split` + 6 intermediate Mat passes (`L75-L86`) into one pass over `small`, and replace the per-scale `threshold` + `convertTo` + full-image `divide` + `copyTo` (`L108-L111`) with a single `if (cov[x] > .05f) level[x] = sum[x] / cov[x]` loop.

## Ownership and boundary rules

- Preserve independent `Mat` ownership for `smooth`, `signedEdges`, and `edges` in `measure()`.
- Keep existing `internal::ink`, `internal::divide`, `internal::grayDivide` signatures backward-compatible via defaulted trailing parameters so `android/src/main/cpp/FieldKernels.cpp` needs no signature breaking changes.
- `filterDocument` must never mutate pixels belonging to its input `PixelLease`.

## Tests and expected results

- `cpp/tests/DocumentFiltersTest.cpp` (`document_filter_contracts`) must pass unchanged across all 4 filter modes (`none`, `enhance`, `grayscale`, `blackWhite`), with and without `removeShadows`, including the repeated allocation-independence sharpness regression.
- Android parity & kernel suites (`FilterParityTest`, `FieldKernelsTest`, `DocumentFiltersTest`, `ShadowRemovalTest`, `InkDetailTest`, `DocumentRendererTest`) must pass with zero tolerance widening (`<= 1` level against reference).
- Add a unit test in `cpp/tests/DocumentFiltersTest.cpp` verifying `filterDocument` with `removeShadows = true` does not mutate the input `PixelLease` bytes and that combined `removeDocumentShadows` + `filterDocument(..., false)` matches `filterDocument(..., true)` within existing parity bounds.

## Validation commands

- Portable C++ core: build `cpp/CMakeLists.txt` with `-DDOCUMENT_SCANNER_BUILD_TESTS=ON` (Release) and run `ctest --test-dir <build-dir> -C Release -R "document_filter_contracts|render_geometry_contracts" --output-on-failure`.
- Android (when device reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.DocumentFiltersTest,com.margelo.nitro.documentscanner.processing.ShadowRemovalTest,com.margelo.nitro.documentscanner.processing.FieldKernelsTest,com.margelo.nitro.documentscanner.processing.FilterParityTest,com.margelo.nitro.documentscanner.processing.InkDetailTest,com.margelo.nitro.documentscanner.processing.DocumentRendererTest'`.
- `git diff --check`.
- Report any unavailable toolchain/device explicitly.

## Completion criteria

- No 64 MB clone occurs in `NativeRenderGeometry.cpp` for shadow-removed filtered renders.
- `DocumentFilters.cpp` no longer allocates full-res `page` or runs full-res `cv::merge`+`cvtColor` for `enhance` gray, no longer runs separate `cv::LUT` or `cv::calcHist`, and caches both static tone curves.
- `FieldKernels.cpp` has vectorized `Field::row`, fused `paperRow`, hoisted `inkRow`/`scales`, and optional fused LUT/gray output.
- All portable C++ and available Android filter/kernel/parity tests pass without widening tolerances.

## Proposed commit title

perf(cpp): consolidate document filter buffers, passes, and SIMD field kernels
