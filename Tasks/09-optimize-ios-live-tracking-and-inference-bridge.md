# 09 — Optimize iOS live tracking, inference bridge, and capture frame pipelines

[Back to task index](../TASKS.md)

Status: Planned
Complexity: High
Dependencies: None

## Objective

Eliminate redundant `from == to` warps, per-frame `NSArray<NSNumber *>` boxing/unboxing, duplicate float32 tensor `memcpy`, double `CVPixelBuffer` locking held across TFLite `invoke()`, per-frame EXIF `[String: Any]` dictionary bridging, `FrameHistory` array shifting, per-capture `CIContext` creation, and per-frame capture timer churn on the iOS live camera path.

## Non-goals

Do not alter `ScanSessionEvents`, `SessionResources`, `ScannerDocumentRender`, `ImageImport`, or UI views (`CropEditorView`, `LiveGuideOverlay`, `ImagePagerView`) (Task 10), and do not change public Nitro specs or adaptive/capture gate policies.

## Read before editing

This is a lookup map. Read only the ranges needed for the next implementation decision.

- `.agents/skills/docs/references/ios/camera.md` and `.agents/skills/docs/references/ios/processing.md`
- `ios/ScannerLiveTracking.h`, `ios/ScannerLiveTracking.mm` (`L11-L21`, `L57-L78`, `L106-L154`)
- `ios/ScannerCornerRuntime.h`, `ios/ScannerCornerRuntime.mm` (`L23`, `L65-L82`, `L113-L120`, `L177-L277`)
- `ios/LiveDocumentDetector.swift` (`L398-L409`, `L433-L601`)
- `ios/CornerInference.swift` (`L45-L53`)
- `ios/CameraDeviceControl.swift` — `exposure` (`L184-L198`)
- `ios/CaptureGate.swift` — `FrameHistory` (`L56-L83`)
- `ios/StillCapture.swift` — `StillProcessor.writeFrame` (`L160`), `ShutterFrame` (`L174-L193`), `ShutterFrameSlot.fill` (`L245-L251`)
- `ios/HybridDocumentScannerCameraView.swift` — `evaluateCapture` (`L900-L909`), `shoot` (`L991-L1001`)

## Current behavior and invariants

- `AVCameraSession.frameQueue` delivers camera frames serially at 30 fps; `CornerInference.queue` serializes TFLite runtime access.
- `LiveDocumentDetector.guideFrame` resets tracking when `adaptive && (cadenceGeneration != generation || cadenceFraming != framing)` (`L433-L437`), which must clear `carried = nil`.
- `retainTracked` mutates `_stabilizer` state even when `flowHeld.accepted` is not read by `guideFrame` (`L529-L535`); preserve the call while avoiding unnecessary ObjC/Swift array bridging.
- `TfLiteTensorData(in)` remains valid until `TfLiteInterpreterAllocateTensors` or interpreter destruction; `CornerInferenceTests` also exercises `analyzePixelBuffer` and `predictTensor` standalone.
- `FrameHistory.clear()` preserves monotonic `nextSequence` so stale cursors continue to report `missed = true`.

## Implementation steps

1. **Remove redundant no-op `warp()` and replace `NSArray<NSNumber *>` with a C value struct (`ScannerLiveTracking.h/.mm`, `ScannerCornerRuntime.h/.mm`, `LiveDocumentDetector.swift`, `CornerInference.swift`):**
   - Define a shared C struct (e.g., `typedef struct { double v[8]; } ScannerCorners;` in `ScannerLiveTracking.h` or a tiny shared internal header imported by `ScannerLiveTracking.h`, `ScannerCornerRuntime.h`, and `ScannerDocumentRender.h`—remember to keep the podspec header list valid).
   - Update `ScannerFlowTracker`, `ScannerLiveGuide`, and `ScannerCornerResult` / `ScannerCornerRuntime` ObjC interfaces to pass `const ScannerCorners * _Nullable` (or `ScannerCorners` + `BOOL hasCorners`) and primitive `double` + `BOOL` for `score`/`speed` instead of `NSArray<NSNumber *>` and `NSNumber *`. Keep internal Swift representations as value types (or convert at the edge only when publishing `LiveGuideResult`).
   - In `LiveDocumentDetector.swift:447`, remove the redundant `flowRegion.flatMap { warp($0, to: sensorNs) }` round-trip: after the adaptive reset check (`L433-L437`), derive `carried` directly as `framing == flowRegionFraming && trackedRegionSensorNs == sensorNs ? flowRegion : nil` (since `updateFlow` already warped `flowRegion` to `sensorNs` when possible, and a failed warp cannot succeed with unchanged `_history`).
   - Keep `guide.retainTracked(...)` called at `L529-L532` for its stabilizer side effect without bridging unused `accepted` coordinates.
2. **Eliminate duplicate tensor buffer `memcpy` and shrink `CVPixelBuffer` lock scope (`ScannerCornerRuntime.mm`):**
   - Remove `std::vector<float> input` from `Runtime`; in `analyzeOwner`, `analyzePixelBuffer`, and `predictTensor`, obtain `float *inputPtr = static_cast<float *>(TfLiteTensorData(TfLiteInterpreterGetInputTensor(interpreter.get(), 0)))` (validating non-null and byte size during `Runtime` init), write `preprocessor->prepare(..., std::span<float>(inputPtr, inputFloatCount))` directly into TFLite's input tensor, and remove `TfLiteTensorCopyFromBuffer` from `invoke()` (for `warmup`, zero-fill `inputPtr` directly before `invoke()`).
   - In `analyzePixelBuffer`, enclose `source` (`PixelLease` + `CVPixelBuffer` lock/retain) in a lexical block around `_runtime->preprocessor->prepare(...)` so `CVPixelBufferUnlockBaseAddress` and `CVPixelBufferRelease` execute **before** `_runtime->invoke()`.
3. **Eliminate per-frame EXIF dictionary bridging and `FrameHistory` array shifting (`CameraDeviceControl.swift`, `CaptureGate.swift`):**
   - In `CameraDeviceControl.exposure()`, cast `CMGetAttachment(sampleBuffer, key: kCGImagePropertyExifDictionary, ...)` directly to `NSDictionary` (toll-free bridge, zero entry conversion) and read `kCGImagePropertyExifExposureTime` as `NSNumber` and `kCGImagePropertyExifISOSpeedRatings` as `NSArray` -> `.firstObject as? NSNumber`.
   - In `CaptureGate.swift`, replace `FrameHistory.entries: [FrameRecord]` with a fixed-capacity ring buffer (`storage: [FrameRecord?]`, `head: Int`, `count: Int`) providing O(1) `append` (no `removeFirst` struct shifting under lock) and O(K) `since(_:)` (fast-pathing `([], false)` when `sequence >= nextSequence` and computing the start index directly from contiguous sequence numbers).
4. **Share `CIContext`, guard `ShutterFrameSlot.fill`, and deduplicate capture deadline timer (`StillCapture.swift`, `HybridDocumentScannerCameraView.swift`):**
   - Share one `static let ciContext = CIContext(options: [.cacheIntermediates: false])` across `ShutterFrame` and `StillProcessor.writeFrame` (`L160, L192`).
   - In `ShutterFrameSlot.fill(_ frame:)`, check `!taken && self.frame == nil` under the lock *before* running `ShutterFrame` Core Image rotation. Note that the shutter sample has **two consumers**: `HybridDocumentScannerCameraView.shoot()` uses `sample.image` synchronously via `preview.freeze(sample.image, ...)` on main, while `StillShot.save()` calls `frame.take()` on the capture queue without waiting. Do **not** defer rotation solely into `take()`; preserve both consumers and test late-frame and cancellation behavior on iOS.
   - In `HybridDocumentScannerCameraView.evaluateCapture()` (`L900-L909`), record `capture.deadlineUntilMs: Int64?` and only cancel/reschedule `capture.deadline` when `until != capture.deadlineUntilMs`.

## Ownership and boundary rules

- `TfLiteTensorData` is touched exclusively on the serial `CornerInference.queue`.
- Unlock and release `CVPixelBuffer` on the same worker thread that locked it, before `TfLiteInterpreterInvoke` runs.
- Keep `ReactNativeDocumentScanner.podspec` header visibility consistent if adding a shared internal C header (or declare `ScannerCorners` cleanly in an existing included header).
- Preserve all `AVCameraSession` run-ID and interruption cancellation semantics.

## Tests and expected results

- Existing iOS XCTest suites `LiveGuidanceTests`, `CornerInferenceTests`, `CaptureGateTests`, `StillCaptureTests`, `CameraControlsTests`, and `CameraSessionTests` must pass unchanged.
- Add unit tests in `ios/Tests/CaptureGateTests.swift` covering `FrameHistory` ring-buffer wrap-around, `since()` fast-path with zero new frames, and `clear()` preserving monotonic `nextSequence` (`missed == true`).
- Add a test in `ios/Tests/CornerInferenceTests.swift` verifying warmup, `analyzePixelBuffer`, and `predictTensor` produce identical predictions writing directly into `TfLiteTensorData`.

## Validation commands

- iOS host/simulator tests via the verified Mac VM (`vmac` profile `docscanner`) or `.github/workflows/ios-validation.yml`: run `LiveGuidanceTests`, `CornerInferenceTests`, `CaptureGateTests`, `StillCaptureTests`, `CameraControlsTests`, `CameraSessionTests`.
- `git diff --check`.
- On Windows without Mac/Xcode access, report iOS build and XCTest execution explicitly as pending Mac VM / CI validation (do not mark `Completed` without executed iOS test results).

## Completion criteria

- No redundant `warp()` executes at `LiveDocumentDetector.swift:447`, and `NSArray<NSNumber *>` corner boxing is removed from `ScannerLiveTracking` and `ScannerCornerRuntime`.
- `ScannerCornerRuntime` writes preprocessed floats directly into `TfLiteTensorData` and unlocks `CVPixelBuffer` before `TfLiteInterpreterInvoke`.
- EXIF lookup uses toll-free `NSDictionary`/`NSArray`, `FrameHistory` uses an O(1) ring buffer, `CIContext` is shared, `ShutterFrame` rotation is off `frameQueue`, and capture deadline timers reschedule only when `until` changes.
- All iOS XCTest suites pass.

## Proposed commit title

perf(ios): remove live NSNumber boxing, tensor copies, and per-frame camera churn
