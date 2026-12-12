import { getNativeScanSession, type ScanSession } from './ScanSession'
import { callback, getHostComponent } from 'react-native-nitro-modules'
import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react'
import { StyleSheet, View, type ViewProps } from 'react-native'
import type { ImagePagerViewMethods, ImagePagerViewProps } from './ImagePager.nitro'
import type { ImageFrame } from './ImageViewer.nitro'
import { nextPageTextRead, type PageTextProps, type TextReadingOptions } from './PageTextOverlay'
import type { TextRegion } from './TextCamera.nitro'
import type { ScannerFailure } from './ScannerFailure'
import { ScannerError } from './ScannerError'
import { usePageTextReading } from './usePageTextReading'
import ImagePagerViewConfig from '../nitrogen/generated/shared/json/ImagePagerViewConfig.json'

const NativeImagePager = getHostComponent<
  ImagePagerViewProps,
  ImagePagerViewMethods
>('ImagePagerView', () => ImagePagerViewConfig)

export interface ImagePagerProps
  extends Omit<ImagePagerViewProps, 'hybridRef' | 'onError' | 'session' | 'pageIds' | 'textReading' | 'onTap' | 'onLongPressDrag'>,
    PageTextProps,
    ViewProps {
  session: ScanSession
  pageIds?: readonly string[]
  textReading?: TextReadingOptions
  onError?: (error: ScannerError) => void
}

/** A mounted `ImagePager`; every call is safe before the native view exists or after it is gone. */
export interface ImagePagerRef {
  /** Starts reading text under the box on the shown page, zooming in at fit and keeping an existing zoom; ignored without `textReading`. */
  startTextReading(): void
  /** Stops reading text. */
  stopTextReading(): void
  /** Smoothly pans and zooms the shown page so [region] (normalized 0..1 page coordinates) is centered. */
  focusRegion(region: TextRegion): void
  /** Where the shown page is currently drawn inside the viewer, in view points (dp on Android, pt on iOS); undefined before laid out. */
  getImageFrame(): ImageFrame | undefined
}

/**
 * Native swiping between zoomable images; see `ImagePagerViewProps`. With `textReading`, the shown page reads its text
 * under the box and lays a `TextSelection` over it; each selection is also kept as the session's `getSelectedText()`.
 */
export const ImagePager = forwardRef<ImagePagerRef, ImagePagerProps>(function ImagePager({
  session, pageIds, direction = 'auto', swipeEnabled = true, onPageChange, onError, onLoad, onTextRead, textReading,
  textSelectionColor, textWordColor, onTextSelectionChange, style, ...props
}, forwardedRef) {
  const reading = usePageTextReading({
    session,
    textReading,
    onTextRead,
    reconcileRead: nextPageTextRead,
    textSelectionColor,
    textWordColor,
    onTextSelectionChange,
  })
  const nativePageIds = useMemo(() => pageIds === undefined ? undefined : [...pageIds], [pageIds])
  // A stable wrapper calling the latest handler, so a new handler each render does not reach native.
  const handlers = useRef<{
    onPageChange?: ImagePagerProps['onPageChange']
    onError?: ImagePagerProps['onError']
    onLoad?: ImagePagerProps['onLoad']
  } | null>(null)
  if (handlers.current === null) {
    handlers.current = { onPageChange, onError, onLoad }
  }
  useLayoutEffect(() => {
    const current = handlers.current!
    current.onPageChange = onPageChange
    current.onError = onError
    current.onLoad = onLoad
  })
  const nativeRef = useRef<ImagePagerViewMethods | null>(null)
  const native = useMemo(
    () => ({
      onPageChange: callback((pageId: string) => handlers.current?.onPageChange?.(pageId)),
      onLoad: callback((pageId: string) => handlers.current?.onLoad?.(pageId)),
      onError: callback((failure: ScannerFailure) => handlers.current?.onError?.(new ScannerError(failure.code))),
      hybridRef: callback((view: ImagePagerViewMethods | null) => {
        nativeRef.current = view
      }),
    }),
    [],
  )
  useImperativeHandle(
    forwardedRef,
    () => ({
      startTextReading: () => nativeRef.current?.startTextReading(),
      stopTextReading: () => nativeRef.current?.stopTextReading(),
      focusRegion: (region: TextRegion) => nativeRef.current?.focusRegion(region),
      getImageFrame: () => nativeRef.current?.getImageFrame(),
    }),
    [],
  )

  // Always set, since React sends a removed prop as null, which the native optional cannot take. The pager sits in a
  // view of its own, so turning reading on or off never remounts it.
  return (
    <View style={style} pointerEvents="box-none">
      <NativeImagePager
        {...props}
        style={StyleSheet.absoluteFill}
        pageIds={nativePageIds}
        session={getNativeScanSession(session)}
        direction={direction}
        swipeEnabled={swipeEnabled}
        textReading={reading.textReading}
        onPageChange={native.onPageChange}
        onError={native.onError}
        onLoad={native.onLoad}
        onTextRead={reading.native.onTextRead}
        onTap={reading.native.onTap}
        onLongPressDrag={reading.native.onLongPressDrag}
        hybridRef={native.hybridRef}
      />
      {reading.overlay}
    </View>
  )
})
