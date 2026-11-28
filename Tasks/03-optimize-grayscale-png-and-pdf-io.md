# 03 — Optimize grayscale PNG packing and buffered PDF I/O

[Back to task index](../TASKS.md)

Status: Completed (host C++ verified; Android device tests pending)
Complexity: Medium
Dependencies: None

## Objective

Eliminate multi-copy row transfers, per-row JNI heap allocations, per-pixel `/ 17` division, and redundant PNG filter work in `GrayscalePng`, and eliminate 1–8 byte unbuffered reads, per-token unbuffered writes, and `std::ostringstream`+`locale` formatting churn in `PdfWriter`.

## Non-goals

Do not change the public `GrayscalePng.hpp` or `PdfWriter.hpp` interfaces, do not alter PNG compression settings or PDF object layout, and do not modify iOS `ScannerPdfWriter` (Task 10) or Android `SessionExportSnapshot` (Task 08).

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/engine.md` — grayscale PNG and PDF writer contracts
- `cpp/src/GrayscalePng.cpp` — `encode` (`L88-L133`), `fromPixels` (`L134-L144`), `fromRows` (`L145-L160`)
- `android/src/main/cpp/NativeGrayscalePng.cpp` — `writeNative` (`L56-L67`)
- `cpp/src/PdfWriter.cpp` — `number` (`L25-L35`), `Reader` (`L42-L52`), `copy` (`L53-L64`), `probe` (`L185-L274`), `Output` / `writePdf` (`L287-L357`)
- `cpp/tests/GrayscalePngTest.cpp` and `tests/fixtures/parity/gray-png.tsv`
- `cpp/tests/PdfWriterTest.cpp` and `tests/fixtures/parity/pdf-placement.tsv`

## Current behavior and invariants

- `GrayscalePng` outputs 4-bit grayscale PNGs (or raw zlib streams for PDF embed) that must be **100% bit-for-bit identical** to `tests/fixtures/parity/gray-png.tsv`, preserving first-minimum tie-breaking among PNG filters 0..4 and `((v + 8) / 17)` quantization.
- `PdfWriter` emits exact C-locale decimal numbers (up to 4 fractional digits with trailing zeros and trailing `.` stripped) and 10-digit xref offsets matching `PdfWriterTest.cpp`.
- `ByteSource::read(offset, span)` may be backed by a JNI/file seek callback on Android or `NSFileHandle` on iOS, so small 1–8 byte reads are expensive.

## Implementation steps

1. **Zero-copy row input and fast 4-bit packing in `cpp/src/GrayscalePng.cpp`:**
   - Change the internal `encode()` row callback to return/provide `std::span<const std::byte>` (rather than copying into a `gray` scratch vector). In `fromPixels()`, pass `view.bytes().subspan(size_t(y) * l.rowStride, l.size.width)` directly with zero copy; in `fromRows()`, pass the leased row's `view.bytes().first(size.width)` directly while keeping the row's `PixelLease` alive for that iteration.
   - Replace per-pixel `std::fill` + `(v + 8) / 17` + branch + `|=` RMW (`L90-L94`) with a 256-byte `constexpr` quantization LUT (`kQuantize4[v] = (v + 8) / 17`) packing pixel pairs `(2*i, 2*i+1)` in a single byte store `(kQuantize4[p0] << 4) | kQuantize4[p1]`, handling an odd trailing pixel once after the loop.
   - Store a leading filter-type `0` byte in `packed` (`size = rowBytes + 1`) so `packed` itself is candidate 0 (PNG Filter None), eliminating the byte-for-byte copy into `candidates[0]` and computing only filters 1–4 into `candidates[1..4]` (plus scoring filter 0 from `packed[1..]`).
   - Carry `left` and `upperLeft` in local `int` variables across `x` instead of reloading `packed[x - 1]` / `previous[x - 1]` with `x ?` branches; compute residual absolute value via `std::abs(int(static_cast<int8_t>(residual)))`.
   - Replace `std::copy(packed.begin(), packed.end(), previous.begin())` (`L120`) with `std::swap(packed, previous)` (remembering to reset `packed[0] = std::byte{0}` or keep `previous[0] = std::byte{0}`).
2. **Eliminate per-row JNI heap allocations in `android/src/main/cpp/NativeGrayscalePng.cpp`:**
   - Allocate a single reusable `std::vector<std::byte>` row buffer once before `writeGrayscalePng4` / `writeCompressedGray4` (sized `width`) and populate it using 3-arg `input->getRegion(0, width, reinterpret_cast<jbyte*>(buffer.data()))` instead of 2-arg heap-allocating `getRegion(0, width)` + `memcpy` on every row.
3. **Add buffered sequential read-ahead and output buffering in `cpp/src/PdfWriter.cpp`:**
   - Enhance `Reader` with a 4 KB internal buffer (`std::array<std::byte, 4096>`, `bufOffset`, `bufSize`) and stack-span `readInto(offset, span)` / `readByte(offset)` / `readU16(offset)` / `readU32(offset)` helpers so `probe()` serves sequential JPEG markers/lengths and PNG chunk headers from the buffer without heap `std::vector` allocations or 1-byte `ByteSource::read` calls (bypassing or refilling on skips past the buffer window).
   - Replace `const std::string type(...)` (`L244`) with `std::string_view` (`std::memcmp` or `std::string_view(reinterpret_cast<const char *>(header.data() + 4), 4)`).
   - Add a 4–8 KB staging buffer to `PdfWriter::Output` so `ascii()` appends to the buffer and flushes to `sink()` only when full, immediately before raw image `copy()` streams, and before `writePdf` returns.
   - Replace `std::ostringstream` + `imbue(std::locale::classic())` in `number()` (`L25-L35`) with `std::to_chars(buf, buf + sizeof(buf), value, std::chars_format::fixed, 4)` (preserving exact IEEE-754 binary-to-decimal 4-decimal rounding, e.g. `1.23445 -> "1.2345"`, without touching `std::locale`), and format 10-digit xref offsets directly into a stack `char[21]` buffer.

## Ownership and boundary rules

- `fromRows` must hold each row's `PixelLease` only for the duration of packing that row; never retain pixel pointers past the row callback.
- `PdfWriter::Output` must flush buffered header bytes *before* streaming raw image bytes to `sink()`, preserving exact PDF byte offsets recorded for xref.
- Keep decimal formatting strictly locale-independent (never depend on `LC_NUMERIC` decimal comma).

## Tests and expected results

- `cpp/tests/GrayscalePngTest.cpp` (`gray_png_contracts`) must pass bit-for-bit against `tests/fixtures/parity/gray-png.tsv` (covering even and odd widths, all 5 PNG filter predictors, and raw compressed gray4 streams).
- `cpp/tests/PdfWriterTest.cpp` (`pdf_contracts`) must pass unchanged against `tests/fixtures/parity/pdf-placement.tsv`.
- Add a focused test in `cpp/tests/PdfWriterTest.cpp` counting `ByteSource::read` invocations during `probe()` on a multi-segment JPEG (e.g., APP/EXIF + DQT + DHT + SOF0) and a multi-IDAT PNG to verify buffered read-ahead reduces read calls to O(chunks/4KB) instead of per-byte, and a test verifying `number()` formatting matches for negative/zero/fractional/whole values.

## Validation commands

- Portable C++ core: build `cpp/CMakeLists.txt` with `-DDOCUMENT_SCANNER_BUILD_TESTS=ON` (Release) and run `ctest --test-dir <build-dir> -C Release -R "gray_png_contracts|pdf_contracts" --output-on-failure`.
- Android (when device reachable): `npm run test:device -- -Device <serial> -Class 'com.margelo.nitro.documentscanner.processing.GrayscalePngRuntimeTest,com.margelo.nitro.documentscanner.processing.PdfWriterTest'`.
- `git diff --check`.
- Report any unavailable toolchain/device explicitly.

## Completion criteria

- `GrayscalePng` performs zero-copy `PixelLease` reads, LUT-based paired 4-bit packing, `std::swap` row cycling, and zero per-row JNI heap allocations while matching `gray-png.tsv` bit-for-bit.
- `PdfWriter` uses buffered read-ahead in `probe()`, buffered ASCII output, and locale-independent stack number/xref formatting.
- All portable C++ PNG/PDF tests (and available Android device tests) pass.

## Proposed commit title

perf(cpp): optimize grayscale PNG packing and buffer PDF probe and write I/O
