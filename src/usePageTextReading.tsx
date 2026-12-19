import { callback } from 'react-native-nitro-modules'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { LongPressDragPhase, PageTextRead } from './ImageViewer.nitro'
import {
  nativeTextReading,
  PageTextOverlay,
  type PageTextGestureHandle,
  type PageTextProps,
  type TextReadingOptions,
} from './PageTextOverlay'
import type { ScanSession } from './ScanSession'
import type { TextWord } from './TextCamera.nitro'
import { validateTextRecognition } from './TextRecognition'

export interface UsePageTextReadingOptions extends PageTextProps {
  session: ScanSession
  textReading: TextReadingOptions | undefined
  onTextRead?: (read: PageTextRead) => void
  reconcileRead?: (previous: PageTextRead | undefined, next: PageTextRead) => PageTextRead | undefined
}

/** Shared native text-reading callbacks, state, option conversion and overlay wiring for `ImageViewer` and `ImagePager`. */
export function usePageTextReading({
  session,
  textReading,
  onTextRead,
  reconcileRead,
  textSelectionColor,
  textWordColor,
  onTextSelectionChange,
}: UsePageTextReadingOptions) {
  validateTextRecognition(textReading?.recognition)
  const [read, setRead] = useState<PageTextRead>()
  const overlayGesture = useRef<PageTextGestureHandle | null>(null)
  const handlers = useRef<{
    onTextRead?: (read: PageTextRead) => void
    reconcileRead?: UsePageTextReadingOptions['reconcileRead']
  } | null>(null)
  if (handlers.current === null) {
    handlers.current = { onTextRead, reconcileRead }
  }
  useLayoutEffect(() => {
    const current = handlers.current!
    current.onTextRead = onTextRead
    current.reconcileRead = reconcileRead
  })

  const native = useMemo(
    () => ({
      onTextRead: callback((next: PageTextRead) => {
        const reconcile = handlers.current?.reconcileRead
        if (reconcile) setRead((previous) => reconcile(previous, next))
        else setRead(next)
        handlers.current?.onTextRead?.(next)
      }),
      onTap: callback((x: number, y: number) => {
        overlayGesture.current?.tap(x, y)
      }),
      onLongPressDrag: callback((phase: LongPressDragPhase, x: number, y: number) => {
        overlayGesture.current?.drag(phase, x, y)
      }),
    }),
    [],
  )

  const resolvedTextReading = useMemo(() => nativeTextReading(textReading), [textReading])
  const selectionChanged = (words: TextWord[], text: string) => {
    session.setSelectedText(text)
    onTextSelectionChange?.(words, text)
  }

  const overlay = textReading && (
    <PageTextOverlay
      region={textReading.region}
      read={read}
      gestureRef={overlayGesture}
      textSelectionColor={textSelectionColor}
      textWordColor={textWordColor}
      onTextSelectionChange={selectionChanged}
    />
  )

  return { textReading: resolvedTextReading, native, overlay }
}
