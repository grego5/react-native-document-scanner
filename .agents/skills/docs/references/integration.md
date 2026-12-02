# Host integration

Install `react-native-document-scanner` and `react-native-nitro-modules` and rebuild the host. Expo requires a development build. See [iOS setup](ios/setup.md) for native dependencies and permissions. Public types are exported from `src/index.ts`.

## Document workflow

- Create a session with `DocumentScanner.createSession()` at a host lifetime boundary and close it when replaced or unmounted. Share it among `Camera`, `ImagePager`, `PageThumbnail` and `CropEditor`. The host owns navigation, selected page and permission UI via `useCameraPermission()`.
- `Camera` uses one native view. Document mode enables managed focus by default on Android. Photo mode disables live guidance and auto-crop. `active` controls camera use independently of session lifetime.
- `takePhoto()` returns an admitted page ID. On Android a document capture's page carries `capture`: `focusUnconfirmed` when the focus cycle ended without confirming focus and the photo used what the lens held, and `soft` when the photo's own print measured soft at the print spot. `soft` is measured after `takePhoto()` resolves, so it is absent at first and arrives in a later session change. Offer a retake on either; imports and iOS pages have none. Read order and readiness with `useSyncExternalStore(session.subscribe, session.getSession)`. Camera and import options apply to future pages. Edit admitted pages through session commands or a submitted crop draft. Export with `createPdf()` or `exportImages()` to a host destination. See [Session architecture](architecture.md).
- `importFromLibrary()` validates options before opening the system picker and admits readable picks in picked order. No library permission is required. Cancellation or no readable picks returns `[]`. A write failure rejects and keeps already admitted pages. A second picker rejects with `capture/busy`. Android's document-picker fallback takes the first `maxCount` results in picker order.
- Closing a session rejects a pending import with `processor/disposed` and waits for its picker slot to clear. iOS dismisses its picker. Android drops the eventual result. Android Activity destruction cancels with `AbortError`.
- For existing files, use `importImage` or `importImages`. Both platforms accept `file://`, and Android also accepts `content://`. Each file has its own admission outcome. Use the camera's `imageCorrection`, `outputOptions` and `autoCrop` defaults for matching output. Model readiness and crop precedence follow [session admission](architecture.md#admission-and-revisions).
- `camera/analysis-slow` is a non-blocking warning about delivered analysis frames. A healthy window or a new run rearms it. See [Android validation](android/validation.md) for diagnostics.

## Text reading

- Create `DocumentScanner.createTextSession(options?)` when the scan starts, outside render. Pass it to one `TextCamera` at a time. A second attachment reports `input/invalid`. The host closes the session when the scan ends. The camera owns preview frames. The session owns the capture, recognizer configuration and status, so the capture survives a view remount.
- Read immutable snapshots with `useSyncExternalStore(session.subscribe, session.getSnapshot)`. The store ignores older versions. A snapshot keeps the published capture object while the still is unchanged, so a status change does not reset a selection. Capture publishes its result before resolving, and resolves with its own snapshot even if a listener clears it meanwhile. `clearCapture()` supports retake. `close()` clears the capture, rejects pending requests with `processor/disposed` and publishes the terminal snapshot.
- `textRegion` is normalized to the view from the top left. `session.capture({ timeout?, includeCharacters? })` puts a region crop and recognized words into the snapshot; passing `includeCharacters: true` populates each word's `characters` with per-character boxes and confidences. The image is a grayscale JPEG data URI with no file to clean up. Word and character bounds and corners are normalized to that image. See [Android capture selection](android/text-camera.md#capture-selection) and the [iOS text camera](ios/camera.md#text-camera) for timeout and fallback rules.
- `status` drives the guide and host hints. Android precedence is `off → starting → capturing → blurred → focusing → ready`, highest first. iOS publishes `off`, `starting`, `capturing` and `ready`. Android also supports `zoom` and managed `focusLock`, enabled by the wrapper.
- `guide` styles the region box and label. Missing colors and labels use `ready` values, with amber as the default blur color. An empty label hides it. `off` and `starting` show no label. `guide={false}` hides native drawing. `onGuideLayout` still reports the clamped box in view points and includes the label when shown.
- `TextSelection` fits the image inside `imageInsets` at `imagePosition`. Gestures use view coordinates without RTL mirroring. There is no selection box or finger offset. The first word a touch reaches, slanted words included, decides whether it adds or removes; that word and each word passed after it change once, and gaps change nothing. A double tap on a word selects every word, or clears the selection when that word was selected before the first tap; a tap's travel is measured at the lift, since some platforms report no move before their own drag threshold. A slide takes the words it enters from outside and the word under the finger, so starting beside a neighbour leaves it unchanged. `onSelectionChange` fires on lift, measured at the lift point, with the words and their text grouped by line when the selection changed, emptied included, and not for a touch that changed nothing; an interrupted touch restores the last reported selection, and replacing `capture` ends a touch in progress without a report. `DocumentScanner.copyText()` writes to the clipboard.

### Text recognition options

Pass `TextSessionOptions` (`{ recognition?: { android?, ios? } }`) to `DocumentScanner.createTextSession(options)`. Options are fixed for the session's lifetime; changing configuration requires a new session. The JS entry point validates both enum fields (`script` and `recognitionLevel`) up front, so an unknown enum value on either block throws `ScannerError('input/invalid')` on both platforms; once validated, each native platform uses only its own block and ignores the other.

| Option | Default | Valid values |
| --- | --- | --- |
| `recognition.android.script` | `'latin'` | `'latin'`, `'chinese'`, `'devanagari'`, `'japanese'`, `'korean'` |
| `recognition.ios.languages` | Unset (Vision default); `[]` counts as unset | BCP-47 tags in priority order supported by Vision for the chosen `recognitionLevel` |
| `recognition.ios.recognitionLevel` | `'accurate'` | `'fast'`, `'accurate'` |
| `recognition.ios.languageCorrection` | `false` | `boolean` (`false` reads codes and serials as printed) |

- **Android (ML Kit)**: see the [ML Kit Text Recognition v2 docs](https://developers.google.com/ml-kit/vision/text-recognition/v2/android). Latin is always bundled (`com.google.mlkit:text-recognition`). Extra scripts are opt-in via the Gradle property `documentScanner.textScripts` in the app's `gradle.properties`, for example `documentScanner.textScripts=latin,chinese`. Each bundled non-Latin script artifact adds roughly 4 MB per ABI to the app size (about 2.5–5 MB depending on script and compression). Requesting a script that is not bundled fails `createTextSession` with `input/unsupported` naming the script and property, never falling back to Latin.
- **iOS (Vision)**: see Apple's [`VNRecognizeTextRequest`](https://developer.apple.com/documentation/vision/vnrecognizetextrequest). `languages` is validated against `supportedRecognitionLanguages()` for the chosen `recognitionLevel` and revision; unknown tags fail `createTextSession` with `input/unsupported` listing the rejected tags.
- **Hebrew and Arabic**: ML Kit Text Recognition v2 has no Hebrew or Arabic model, so those scripts are iOS-only (via Vision `recognition.ios.languages`).

## Corner detection model

- The package ships no model. Supply a float32 TFLite model via `cornerDetectionModel` or the Expo plugin. See the [engine model contract](engine.md#corner-model) for tensors and normalization.
- Both platforms accept `asset:///<path>`, absolute paths and `file://`. Android also accepts `content://`, `android.resource://` and raw resource names. iOS accepts main-bundle resource names.
- The Expo option resolves relative to the app root and copies the file into both apps. Missing files fail prebuild. After removing the option, run `expo prebuild --clean` to remove the copied model.
- One model selection is active app-wide. The first document session can load the plugin model without a camera. A camera that needs a model and omits `cornerDetectionModel` requires a packaged default. It follows the current selection, including a failed explicit request. A new explicit request can retry or replace that selection.
- `waitForCornerDetectionModel()` starts the packaged default if no model was requested. It returns true when active, false without a model, or rejects on load failure or supersession.
- A camera that needs live corners or auto-crop waits for a ready model and reports loading or unavailable via document state. Missing or invalid sources can report `input/invalid`. Failed loading or validation reports `model/load-failed`. The host can explicitly switch to photo mode, which works without a model.

## Example app

The example wires shutter readiness to the camera ref, Gallery to ordered import and Text to a separate scan session. `DOCUMENT_SCANNER_CORNER_MODEL` in ignored `example/.env` overrides the model at prebuild. See [Maintainer tools](tools.md#model-export-and-private-fixtures) for the default model and fixture provenance.
