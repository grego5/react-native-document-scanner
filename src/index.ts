import { Platform } from 'react-native';
import { nativeProcessor } from './Processor';
import { ScannerError, scannerOperation, scannerValue, unwrapScannerResult } from './ScannerError';
import { createScanSession } from './ScanSession';
import { createTextSession as createTextSessionStore } from './TextSession';
import type { TextRecognitionLevel, TextScript, TextSessionOptions } from './TextSession.nitro';
export type { ImportImageOptions, SessionPdfOptions } from './ScanSession.nitro';
export type { ImportImageOutcome, LibraryImportOptions, ScanSession, ScanSessionSnapshot, ScanPageMetadata } from './ScanSession';

export { ScannerError, ScannerCancellation } from './ScannerError';
export type { ScannerErrorCode } from './ScannerFailure';

export { Camera } from './DocumentScanner';
export { TextCamera, DEFAULT_TEXT_REGION } from './TextCamera';
export type { TextCameraProps, TextGuide, TextGuideLabelStyle } from './TextCamera';
export type { TextCaptureOptions, TextSession, TextSessionSnapshot } from './TextSession';
export type { TextRecognitionOptions, TextScript, TextSessionOptions } from './TextSession.nitro';
export type {
  TextCapture,
  TextCharacter,
  TextGuideFontWeight,
  TextGuideFrame,
  TextGuideLabelPlacement,
  TextGuideLabels,
  TextGuideLayout,
  TextGuideState,
  TextRegion,
  TextScanStatus,
  TextTorchMode,
  TextWord,
} from './TextCamera.nitro';
export { TextSelection, selectedText } from './TextSelection';
export type { TextSelectionProps } from './TextSelection';
export { CameraPermission, useCameraPermission } from './CameraPermission';
export type { CameraPermissionStatus } from './CameraPermission.nitro';
export { CropEditor } from './DocumentCropEditor';
export type { CropEditorProps, CropEditorRef } from './DocumentCropEditor';
export type { CropPreset, CropDraftPreset } from './DocumentCropEditor.nitro';
export { ImageViewer } from './ImageViewer';
export type { ImageViewerProps, ImageViewerRef } from './ImageViewer';
export { PageThumbnail } from './PageThumbnail';
export type { PageThumbnailProps } from './PageThumbnail';
export type { PageThumbnailResizeMode } from './PageThumbnail.nitro';
export { ImagePager } from './ImagePager';
export type { ImagePagerProps } from './ImagePager';
export type { ImagePagerDirection } from './ImagePager.nitro';
export type { CameraMode, CameraProps, CameraRef } from './DocumentScanner';
export type { CameraFeatureSupport } from './DocumentScannerCamera.nitro';
export type { ImageCorrectionOptions, ImageOutputOptions } from './DocumentScannerCamera.nitro';
export type {
  AutofocusState,
  CameraState,
  CaptureMode,
  DocumentState,
  CameraCaptureState,
  TakePhotoOptions,
  LowQualityControl,
  TorchMode,
  CaptureStage,
  CaptureWaitReason,
} from './DocumentScannerCamera.nitro';
export type {
  DocumentAnalysis,
  DocumentCandidate,
  DocumentFilter,
  DocumentImageFormat,
  DocumentPoint,
  DocumentCorners,
  DocumentRenderOptions,
  PaperSize,
  ImageFit,
  SampleFolder,
} from './DocumentScannerProcessor.nitro';

/** Creates an explicitly owned session with a stable frame-batched metadata store. */
function createSession() {
  return scannerValue(
    () => createScanSession(unwrapScannerResult(nativeProcessor.createSessionResult())),
    'processor/unavailable',
  );
}
const VALID_TEXT_SCRIPTS: Record<TextScript, true> = {
  latin: true,
  chinese: true,
  devanagari: true,
  japanese: true,
  korean: true,
};
const VALID_TEXT_RECOGNITION_LEVELS: Record<TextRecognitionLevel, true> = {
  fast: true,
  accurate: true,
};

function validateTextSessionOptions(options?: TextSessionOptions): void {
  const script = options?.recognition?.android?.script;
  if (script !== undefined && (typeof script !== 'string' || !Object.prototype.hasOwnProperty.call(VALID_TEXT_SCRIPTS, script))) {
    throw new ScannerError('input/invalid');
  }
  const level = options?.recognition?.ios?.recognitionLevel;
  if (level !== undefined && (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(VALID_TEXT_RECOGNITION_LEVELS, level))) {
    throw new ScannerError('input/invalid');
  }
}

/** A text scan for `TextCamera`, created when the scan starts, outside render, and closed when it ends. */
function createTextSession(options?: TextSessionOptions) {
  return scannerValue(
    () => {
      validateTextSessionOptions(options);
      return createTextSessionStore(unwrapScannerResult(nativeProcessor.createTextSessionResult(options)));
    },
    'processor/unavailable',
  );
}
/** Public operations reject with ScannerError or ScannerCancellation; native failure payloads stay behind this facade. */
export const DocumentScanner = {
  createSession,
  createTextSession,
  /** See `DocumentScannerProcessor.waitForCornerDetectionModelResult`. */
  waitForCornerDetectionModel: () =>
    scannerOperation(() => nativeProcessor.waitForCornerDetectionModelResult(), 'model/load-failed'),
  /** See `DocumentScannerProcessor.pickSampleFolderResult`. */
  pickSampleFolder: () =>
    scannerOperation(() => nativeProcessor.pickSampleFolderResult(), 'permission/request-failed'),
  getSampleFolder: () =>
    scannerValue(() => nativeProcessor.getSampleFolder(), 'processor/unavailable'),
  clearSampleFolder: () =>
    scannerValue(() => nativeProcessor.clearSampleFolder(), 'processor/unavailable'),
  setSampleFolder: (uri: string) =>
    scannerValue(() => {
      requireSampleCollection();
      nativeProcessor.setSampleFolder(uri);
    }, 'input/invalid'),
  /** Puts plain text on the system clipboard, such as text picked from a `TextCamera` capture. */
  copyText: (text: string) =>
    scannerValue(() => nativeProcessor.copyText(text), 'processor/unavailable'),
  setSampleCollection: (on: boolean) =>
    scannerValue(() => {
      if (on) requireSampleCollection();
      nativeProcessor.setSampleCollection(on);
    }, 'processor/unavailable'),
  /** See `DocumentScannerProcessor.setDiagnosticsEnabled`. */
  setDiagnosticsEnabled: (on: boolean) =>
    scannerValue(() => {
      if (on && Platform.OS === 'ios') throw new ScannerError('feature/unsupported');
      nativeProcessor.setDiagnosticsEnabled(on);
    }, 'processor/unavailable'),
  /** See `DocumentScannerProcessor.exportDiagnosticsResult`. */
  exportDiagnostics: () =>
    scannerOperation(() => nativeProcessor.exportDiagnosticsResult(), 'processor/unavailable'),
};

/** iOS defers sample collection; void native setters cannot carry its typed failure. */
function requireSampleCollection() {
  if (Platform.OS === 'ios') throw new ScannerError('feature/unsupported');
}
