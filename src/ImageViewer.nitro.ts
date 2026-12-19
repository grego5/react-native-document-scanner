import type {
  HybridView,
  HybridViewMethods,
  HybridViewProps,
} from 'react-native-nitro-modules'
import type { ScanSession } from './ScanSession.nitro'
import type { ScannerFailure } from './ScannerFailure'
import type { TextCapture, TextRegion } from './TextCamera.nitro'
import type { TextRecognitionOptions } from './TextSession.nitro'

/**
 * What reading text from a page is doing: `off` until a long press or `startTextReading()` starts it, and again after
 * a double tap, a page change or `stopTextReading()`; `reading` while the page moves or the platform recognizer reads
 * it; `ready` once the text under the box is read, or found empty.
 */
export type PageTextStatus = 'off' | 'reading' | 'ready'

/**
 * A change in reading text from `pageId`. While `ready`, `capture` holds the page's pixels under the box and a margin
 * around it, at the shown image's resolution, with every word recognized in them; its `region` is where those pixels
 * show now, as fractions of the view, so a selection laid over it lines up with the page. The region can reach past
 * the box and the view: a selection is clipped to the box. After a pan or pinch that keeps the box within pixels
 * already read, the same capture, same `uri`, comes back with its new `region`. Without pixels under the box it is
 * absent.
 */
export interface PageTextRead {
  pageId: string
  status: PageTextStatus
  capture?: TextCapture
  /** Current position of the reading box in normalized 0..1 view coordinates; shifts toward page edges when panning hits a boundary. */
  box?: TextRegion
}

/** Phase of a continuous long-press drag gesture over the viewer. */
export type LongPressDragPhase = 'start' | 'move' | 'end' | 'cancel'

/** Where the rendered image currently sits inside the viewer, in view points (dp on Android, pt on iOS). */
export interface ImageFrame {
  x: number
  y: number
  width: number
  height: number
}

/** ARGB reading-box colours per status; a missing `reading` colour falls back to `ready`. */
export interface PageTextBoxColors {
  ready?: number
  reading?: number
}

/** Native reading-box outline style. */
export interface PageTextBoxStyle {
  /** Draws nothing natively when true. */
  hidden?: boolean
  colors?: PageTextBoxColors
  /** The box's stroke width, in points; defaults to 2. */
  strokeWidth?: number
  /** The box's corner radius, in points; defaults to 8. */
  radius?: number
}

/** How a page reads text; see `ImageViewerViewProps.textReading`. */
export interface TextReadingOptions {
  /** The box text is read from, as fractions of the view; clamped to it. */
  region: TextRegion
  /** Whether a long press starts reading; default true. */
  longPress?: boolean
  /** When true, each recognized word includes per-character boxes and confidences; default false. */
  includeCharacters?: boolean
  /**
   * The recognizer to read with, as for `createTextSession`; default Latin on Android and Vision's defaults on iOS.
   * Options the platform cannot meet report `input/unsupported` through `onError` each time reading would start, and
   * it does not start.
   */
  recognition?: TextRecognitionOptions
  /** Styling for the native reading-box outline; defaults to a 2pt white rounded outline. */
  box?: PageTextBoxStyle
}

/**
 * Native image viewing: an upright image contain-fitted to the view. Two fingers pinch and pan it up to 5x, one finger
 * pans a zoomed image, and a double tap zooms to 2.5x around the tapped point or back to fit. The pan stops at the
 * image's edges. Pan, pinch and double-tap zoom stay native on the main thread; text-selection taps and word drags
 * forward to JavaScript when `textReading` is active.
 *
 * With `textReading`, the page reads text under a box with the platform recognizer (ML Kit on Android, Vision on iOS).
 * A long press zooms in as a double tap does, unless the image is already zoomed, bringing the pressed point into the
 * box, and reads; `startTextReading()` zooms around the box's center at fit and keeps an existing zoom. A pan or pinch that comes to rest reads again only when the box
 * shows pixels the last read did not cover. A double tap, a page change or `stopTextReading()` stops reading.
 *
 * In a pager, host one per page: a zoomed image keeps one-finger drags from a natively scrolling parent, and
 * `onZoomChange` lets the pager also disable swiping while zoomed. The view holds an image only while attached to a
 * window: a page the pager moves out of its window (react-native-pager-view's `offscreenPageLimit`, a Compose pager's
 * window, a recycling list) lets go of its images and fits again, and shows its thumbnail again once attached.
 * Thumbnails are shared by uri across views, so that is a memory hit unless the cache dropped it. A failed load is
 * retried when the view becomes visible again.
 */
export interface ImageViewerViewProps extends HybridViewProps {
  /**
   * Native session page to show; original EXIF orientation is applied. Native originals are Android JPEG or
   * iOS TIFF/JPEG/PNG; rendered pages use JPEG/PNG. Paths remain session-private. It shows as a thumbnail at the live frame's
   * size; zooming past 1.1x loads the full image, up to 4096 pixels on its long side, which replaces it in place while
   * still zoomed. A newly published render fades the new thumbnail in at the fit over the previous image; the previous image remains visible while
   * loading.
   */
  session: ScanSession
  pageId: string
  /** Called when the image cannot be loaded; any previously displayed image remains visible. */
  onError?: (failure: ScannerFailure) => void
  /** The current page's thumbnail has been installed in the native view. */
  onLoad?: (pageId: string) => void
  /** The image was zoomed past the fit, or returned to it. */
  onZoomChange?: (zoomed: boolean) => void
  /** Turns reading text on; without it a long press does nothing and `startTextReading()` is ignored. */
  textReading?: TextReadingOptions
  /** Reading text changed; see `PageTextRead`. Fires on change only. */
  onTextRead?: (read: PageTextRead) => void
  /** Single tap on the view, as normalized 0..1 view coordinates. */
  onTap?: (x: number, y: number) => void
  /** Continuous long-press-and-drag inside the reading box, as normalized 0..1 view coordinates. */
  onLongPressDrag?: (phase: LongPressDragPhase, x: number, y: number) => void
}

export interface ImageViewerViewMethods extends HybridViewMethods {
  /** Whether the image is zoomed past the fit, as last reported by `onZoomChange`. */
  isZoomed(): boolean
  /** Returns the image to the fit, as for a page the pager has left. */
  resetZoom(): void
  /** Starts reading under the box, zooming in at fit and keeping an existing zoom; ignored without `textReading`. */
  startTextReading(): void
  /** Stops reading text. */
  stopTextReading(): void
  /** Smoothly pans and zooms so [region] (normalized 0..1 page coordinates) is centered in the view or reading box. */
  focusRegion(region: TextRegion): void
  /** Where the page is currently drawn inside the viewer, in view points (dp on Android, pt on iOS); undefined before laid out. */
  getImageFrame(): ImageFrame | undefined
}

export type ImageViewerView = HybridView<
  ImageViewerViewProps,
  ImageViewerViewMethods,
  { ios: 'swift'; android: 'kotlin' }
>
