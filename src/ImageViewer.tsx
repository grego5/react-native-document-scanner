import { getNativeScanSession, type ScanSession } from './ScanSession'
import { callback, getHostComponent } from 'react-native-nitro-modules'
import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react'
import { StyleSheet, View, type ViewProps } from 'react-native'
import type { ImageFrame, ImageViewerViewMethods, ImageViewerViewProps } from './ImageViewer.nitro'
import type { PageTextProps, TextReadingOptions } from './PageTextOverlay'
import type { TextRegion } from './TextCamera.nitro'
import type { ScannerFailure } from './ScannerFailure'
import { ScannerError } from './ScannerError'
import { usePageTextReading } from './usePageTextReading'
import ImageViewerViewConfig from '../nitrogen/generated/shared/json/ImageViewerViewConfig.json'

const NativeImageViewer = getHostComponent<
  ImageViewerViewProps,
  ImageViewerViewMethods
>('ImageViewerView', () => ImageViewerViewConfig)

export interface ImageViewerProps
  extends Omit<ImageViewerViewProps, 'hybridRef' | 'onError' | 'session' | 'textReading' | 'onTap' | 'onLongPressDrag'>,
    PageTextProps,
    ViewProps {
  session: ScanSession
  textReading?: TextReadingOptions
  onError?: (error: ScannerError) => void
}

/** A mounted `ImageViewer`; every call is safe before the native view exists or after it is gone. */
export interface ImageViewerRef {
  /** Whether the image is zoomed past the fit. */
  isZoomed(): boolean
  /** Returns the image to the fit. */
  resetZoom(): void
  /** Starts reading text under the box, zooming in at fit and keeping an existing zoom; ignored without `textReading`. */
  startTextReading(): void
  /** Stops reading text. */
  stopTextReading(): void
  /** Smoothly pans and zooms so [region] (normalized 0..1 page coordinates) is centered in the view or reading box. */
  focusRegion(region: TextRegion): void
  /** Where the page is currently drawn inside the viewer, in view points (dp on Android, pt on iOS); undefined before laid out. */
  getImageFrame(): ImageFrame | undefined
}

/**
 * Native pinch, pan and double-tap zoom over an image; see `ImageViewerViewProps`. With `textReading`, the page reads
 * its text under the box and lays a `TextSelection` over it; each selection is also kept as the session's
 * `getSelectedText()`.
 */
export const ImageViewer = forwardRef<ImageViewerRef, ImageViewerProps>(function ImageViewer(
  {
    session, pageId, onError, onLoad, onZoomChange, onTextRead, textReading, textSelectionColor,
    textWordColor, onTextSelectionChange, style, ...props
  },
  forwardedRef,
) {
  const reading = usePageTextReading({
    session,
    textReading,
    onTextRead,
    textSelectionColor,
    textWordColor,
    onTextSelectionChange,
  })
  // A stable wrapper calling the latest handler, so a new handler each render does not reach native.
  const handlers = useRef<{
    onError?: ImageViewerProps['onError']
    onLoad?: ImageViewerProps['onLoad']
    onZoomChange?: ImageViewerProps['onZoomChange']
  } | null>(null)
  if (handlers.current === null) {
    handlers.current = { onError, onLoad, onZoomChange }
  }
  useLayoutEffect(() => {
    const current = handlers.current!
    current.onError = onError
    current.onLoad = onLoad
    current.onZoomChange = onZoomChange
  })
  const nativeRef = useRef<ImageViewerViewMethods | null>(null)
  const native = useMemo(
    () => ({
      onLoad: callback((loadedUri: string) => handlers.current?.onLoad?.(loadedUri)),
      onError: callback((failure: ScannerFailure) => handlers.current?.onError?.(new ScannerError(failure.code))),
      onZoomChange: callback((zoomed: boolean) => handlers.current?.onZoomChange?.(zoomed)),
      hybridRef: callback((view: ImageViewerViewMethods | null) => {
        nativeRef.current = view
      }),
    }),
    [],
  )
  useImperativeHandle(
    forwardedRef,
    () => ({
      isZoomed: () => nativeRef.current?.isZoomed() ?? false,
      resetZoom: () => nativeRef.current?.resetZoom(),
      startTextReading: () => nativeRef.current?.startTextReading(),
      stopTextReading: () => nativeRef.current?.stopTextReading(),
      focusRegion: (region: TextRegion) => nativeRef.current?.focusRegion(region),
      getImageFrame: () => nativeRef.current?.getImageFrame(),
    }),
    [],
  )

  // The viewer sits in a view of its own, so turning reading on or off never remounts it.
  return (
    <View style={style} pointerEvents="box-none">
      <NativeImageViewer
        {...props}
        style={StyleSheet.absoluteFill}
        session={getNativeScanSession(session)}
        pageId={pageId}
        textReading={reading.textReading}
        onError={native.onError}
        onLoad={native.onLoad}
        onZoomChange={native.onZoomChange}
        onTextRead={reading.native.onTextRead}
        onTap={reading.native.onTap}
        onLongPressDrag={reading.native.onLongPressDrag}
        hybridRef={native.hybridRef}
      />
      {reading.overlay}
    </View>
  )
})
