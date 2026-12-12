import type {
  HybridView,
  HybridViewMethods,
  HybridViewProps,
} from 'react-native-nitro-modules'
import type { ScanSession } from './ScanSession.nitro'
import type { ScannerFailure } from './ScannerFailure'
import type { ImageFrame, LongPressDragPhase, PageTextRead, TextReadingOptions } from './ImageViewer.nitro'
import type { TextRegion } from './TextCamera.nitro'

export type ImagePagerDirection = 'auto' | 'ltr' | 'rtl'

/**
 * Native horizontal paging over images, one page per view width, each zoomable as `ImageViewer`. Paging is blocked
 * while the shown page is zoomed, so its drags pan it; at the fit they swipe between pages. A page leaving the view,
 * by a swipe or an `selectedPageId` change, fits again. Pages show their thumbnails as `ImageViewer` does, and only the zoomed page
 * decodes its full image. Paging, pan and zoom stay native on the main thread; text-selection taps and word drags
 * forward to JavaScript when `textReading` is active. With `textReading`, the shown
 * page reads its text as `ImageViewer` does.
 */
export interface ImagePagerViewProps extends HybridViewProps {
  /** Native session pages in logical input order. Originals use the native ImageViewer source formats
   * (Android JPEG; iOS TIFF/JPEG/PNG); renders use JPEG/PNG. Paths stay session-private.
   * New renders retain the previous image until replacement decodes. */
  session: ScanSession
  /** Optional complete order to apply to the session. Omit to follow its stored order. */
  pageIds?: string[]
  /** Inherit Android direction, or override it for this pager. */
  direction?: ImagePagerDirection
  /** Selected logical page ID; empty selects no page. */
  selectedPageId: string
  /** Whether a swipe may move to another page; default true. */
  swipeEnabled?: boolean
  /** A swipe settled on another page ID. The pager shows it even if `selectedPageId` is not updated. */
  onPageChange?: (pageId: string) => void
  /** A page's thumbnail is shown. */
  onLoad?: (pageId: string) => void
  /** Turns reading text on; see `ImageViewerViewProps.textReading`. */
  textReading?: TextReadingOptions
  /** Reading text on a page changed; see `PageTextRead`. Fires on change only. */
  onTextRead?: (read: PageTextRead) => void
  /** Single tap on the shown page, as normalized 0..1 view coordinates. */
  onTap?: (x: number, y: number) => void
  /** Continuous long-press-and-drag inside the reading box on the shown page, as normalized 0..1 view coordinates. */
  onLongPressDrag?: (phase: LongPressDragPhase, x: number, y: number) => void
  /** The shown page could not be loaded; its previous image, if any, remains visible. A neighbour that failed loads again, and reports, once shown. */
  onError?: (failure: ScannerFailure) => void
}

export interface ImagePagerViewMethods extends HybridViewMethods {
  /** Starts reading under the box on the shown page, zooming in at fit and keeping an existing zoom; ignored without `textReading`. */
  startTextReading(): void
  /** Stops reading text on every page. */
  stopTextReading(): void
  /** Smoothly pans and zooms the shown page so [region] (normalized 0..1 page coordinates) is centered in the view or reading box. */
  focusRegion(region: TextRegion): void
  /** Where the shown page is currently drawn inside the viewer, in view points (dp on Android, pt on iOS); undefined before laid out. */
  getImageFrame(): ImageFrame | undefined
}

export type ImagePagerView = HybridView<
  ImagePagerViewProps,
  ImagePagerViewMethods,
  { ios: 'swift'; android: 'kotlin' }
>
