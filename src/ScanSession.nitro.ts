import type { HybridObject } from 'react-native-nitro-modules'
import type { DocumentAnalysis, DocumentFilter, DocumentCorners, DocumentRenderOptions, ImageFit } from './DocumentScannerProcessor.nitro'
import type { ScannerFailure } from './ScannerFailure'
import type { ImageCorrectionOptions, ImageOutputOptions } from './DocumentScannerCamera.nitro'
import type { TextWord } from './TextCamera.nitro'
import type { TextRecognitionOptions } from './TextSession.nitro'

/** PDF placement/encoding options; source pages are supplied as session IDs separately. */
export interface SessionPdfOptions {
  outputPath: string
  imageFit?: ImageFit
  autoRotateExif?: boolean
  jpegQuality?: number
  targetDpi?: number
  pageWidth?: number
  pageHeight?: number
  pageAspectRatio?: number
}

/**
 * Page defaults for an imported image, frozen at admission like a capture's. The original is downscaled to the smallest
 * size that still covers `outputOptions`' paper at its dpi, or to the 4096 px render limit without a paper size.
 * Analysis uses the app-wide corner model: a page admitted while it loads shows its full image and is analyzed once
 * the model is ready.
 */
export interface ImportImageOptions {
  imageCorrection?: ImageCorrectionOptions
  outputOptions?: ImageOutputOptions
  /** Crop to the page analysis finds; defaults to true. Without a page the whole image is kept for editing. */
  autoCrop?: boolean
}

/**
 * How a camera page's photo turned out, so the app can offer a retake. Android document captures only: absent for
 * imports and on iOS.
 */
export interface CaptureQuality {
  /** Focus was unconfirmed when the photo was taken. */
  readonly focusUnconfirmed: boolean
  /**
   * The photo's own print measured soft around the page's print spot; false when too little print could be measured.
   * Measured after the page arrives, off the capture's path, and absent until then: a later session change carries it.
   */
  readonly soft?: boolean
}

/** Native metadata only. Image files and render caches remain outside transport. */
export interface ScanPageMetadata {
  readonly id: string
  readonly revision: number
  readonly readyRevision?: number
  readonly analyzing: boolean
  readonly rendering: boolean
  readonly ready: boolean
  readonly analysis?: DocumentAnalysis
  readonly corners: DocumentCorners
  readonly options: DocumentRenderOptions
  readonly analysisFailure?: ScannerFailure
  readonly renderFailure?: ScannerFailure
  /** Set at capture; `soft` follows once measured. */
  readonly capture?: CaptureQuality
}

/** Full immutable source state; sourceVersion sequences native changes, not JS frame publications. */
export interface ScanSessionSnapshot {
  readonly sourceVersion: number
  readonly closed: boolean
  /** Session-owned page order. */
  readonly pageIds: string[]
  readonly pages: Record<string, ScanPageMetadata>
}

export interface ScanSessionChange {
  readonly sourceVersion: number
  readonly closed: boolean
  readonly updatedPages: Record<string, ScanPageMetadata>
  readonly removedPageIds: string[]
  /** Present only when session order changes. */
  readonly pageIds?: string[]
}

/** Registration and initial snapshot are atomic. No eager callback; unsubscribe is idempotent. */
export interface ScanSessionObservation {
  readonly snapshot: ScanSessionSnapshot
  readonly unsubscribe: () => void
}

/** Options for banded full-page OCR via `ScanSession.readPageText`. */
export interface PageTextScanOptions {
  /** When true, each recognized word includes per-character boxes and confidences; default false. */
  includeCharacters?: boolean
  /** Recognizer options as for `createTextSession`; default Latin on Android and Vision's defaults on iOS. */
  recognition?: TextRecognitionOptions
}

/** Vertical band of a page, as fractions of page height in [0, 1]. */
export interface PageTextBand {
  readonly y: number
  readonly height: number
}

/** Progress event from a banded full-page OCR scan; emitted as each band starts and completes. */
export interface PageTextScanProgress {
  readonly pageId: string
  readonly revision: number
  /** Current band being read or just completed, for animating the scan position. */
  readonly band: PageTextBand
  /** Fraction of the page height completed so far, in [0, 1]. */
  readonly progress: number
  /** Newly finalized words from this band in normalized [0, 1] full-page coordinates; empty on band-start events. */
  readonly words: TextWord[]
  /** True on the final event, once the whole page has been scanned or the scan failed. */
  readonly done: boolean
  /** Set on the final event when the scan failed; words reported before it stay valid. */
  readonly failure?: ScannerFailure
}

/** Handle to stop an in-flight full-page OCR scan; `cancel` is idempotent. */
export interface PageTextScanHandle {
  readonly cancel: () => void
}

/** Raw result transport. Public operations translate ScannerFailure to ScannerError. */
export interface ScanSession extends HybridObject<{ ios: 'swift'; android: 'kotlin' }> {
  createPdfResult(pageIds: string[] | undefined, options: SessionPdfOptions): Promise<string | ScannerFailure>
  exportImagesResult(pageIds: string[] | undefined, outputDirectory: string): Promise<string[] | ScannerFailure>
  /** Admits a local `file://` image, or an Android `content://` image, as the last page; resolves with its page ID. */
  importImageResult(uri: string, options: ImportImageOptions): Promise<string | ScannerFailure>
  /**
   * Presents the system photo picker, without library permission, and admits each picked image in order as by
   * `importImageResult`; resolves with the admitted page IDs in picked order. Unreadable picks are skipped, and
   * cancelling or admitting none resolves `[]`. `maxCount` 0 allows the system maximum. One picker may be open at a time.
   */
  importFromLibraryResult(options: ImportImageOptions, maxCount: number): Promise<string[] | ScannerFailure>
  saveCaptureSampleResult(pageId: string): Promise<string | ScannerFailure>
  setDocumentCropResult(pageId: string, corners: DocumentCorners): Promise<boolean | ScannerFailure>
  setFilterResult(pageId: string, filter: DocumentFilter): Promise<boolean | ScannerFailure>
  setShadowRemovalResult(pageId: string, enabled: boolean): Promise<boolean | ScannerFailure>
  setPageOrderResult(pageIds: string[]): Promise<boolean | ScannerFailure>
  removePageResult(pageId: string): Promise<boolean | ScannerFailure>
  /** Rejects new mutations immediately; resolves after native work and resource cleanup drain. */
  closeResult(): Promise<boolean | ScannerFailure>
  getSession(): ScanSessionSnapshot
  observeResult(onChange: (change: ScanSessionChange) => void): ScanSessionObservation | ScannerFailure
  readPageTextResult(
    pageId: string,
    options: PageTextScanOptions | undefined,
    onProgress: (progress: PageTextScanProgress) => void,
  ): PageTextScanHandle | ScannerFailure
}
