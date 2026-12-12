import { useLayoutEffect, useRef, useState } from 'react'
import { processColor, StyleSheet, View, type LayoutChangeEvent } from 'react-native'
import type {
  LongPressDragPhase,
  PageTextBoxStyle as NativePageTextBoxStyle,
  PageTextRead,
  TextReadingOptions as NativeTextReadingOptions,
} from './ImageViewer.nitro'
import type { TextCapture, TextRegion, TextWord } from './TextCamera.nitro'
import { TextSelection, type TextSelectionGestureBridge } from './TextSelection'

/** Native reading-box outline style, with React Native color strings. */
export interface PageTextBoxStyle extends Omit<NativePageTextBoxStyle, 'colors'> {
  colors?: { ready?: string; reading?: string }
}

/** How a page reads text, with React Native color strings on `box.colors`. */
export interface TextReadingOptions extends Omit<NativeTextReadingOptions, 'box'> {
  box?: PageTextBoxStyle
}

function nativeBoxColor(name: string, color: string | undefined): number | undefined {
  if (color == null) return undefined
  const value = processColor(color)
  if (typeof value === 'number') return value
  if (__DEV__) console.warn(`ImageViewer: unsupported ${name} ${JSON.stringify(color)}; using the default.`)
  return undefined
}

/** Converts public `TextReadingOptions` (with CSS color strings) to native Nitro options (with ARGB numbers). */
export function nativeTextReading(options: TextReadingOptions | undefined): NativeTextReadingOptions | undefined {
  if (!options?.box) return options as NativeTextReadingOptions | undefined
  const { box, ...rest } = options
  const { colors, ...boxRest } = box
  return {
    ...rest,
    box: {
      ...boxRest,
      colors: colors && {
        ready: nativeBoxColor('textReading.box.colors.ready', colors.ready),
        reading: nativeBoxColor('textReading.box.colors.reading', colors.reading),
      },
    },
  }
}

/** How a page shows reading text: the selection laid over each ready read. */
export interface PageTextProps {
  /** Fill over selected words; see `TextSelectionProps.selectionColor`. */
  textSelectionColor?: string
  /** Fill over every recognized word; see `TextSelectionProps.wordColor`. */
  textWordColor?: string
  /** The words picked from the latest read and their text; see `TextSelectionProps.onSelectionChange`. */
  onTextSelectionChange?: (words: TextWord[], text: string) => void
}

/** [region], fractions of a [width] by [height] view, in its points. */
function placed(region: TextRegion, width: number, height: number) {
  return { left: region.x * width, top: region.y * height, width: region.width * width, height: region.height * height }
}

/** The read a selection was laid over, and where its pixels last rested. */
interface Shown {
  read: PageTextRead | undefined
  capture?: TextCapture
  region?: TextRegion
}

/** Whether two captures carry the same recognized words and character presence, so repositioning keeps selection while re-OCR with new settings replaces it. */
function sameCaptureWords(a: readonly TextWord[], b: readonly TextWord[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const wa = a[i]!
    const wb = b[i]!
    if (wa.text !== wb.text || wa.line !== wb.line || (wa.characters?.length ?? 0) !== (wb.characters?.length ?? 0) ||
        wa.bounds.x !== wb.bounds.x || wa.bounds.y !== wb.bounds.y ||
        wa.bounds.width !== wb.bounds.width || wa.bounds.height !== wb.bounds.height) {
      return false
    }
  }
  return true
}

/**
 * What to show after [read]: while the page moves, the last capture where it rested; once it rests, the capture where
 * it rests now, keeping the shown capture when the pixels and recognized words are the same, so its selection stays.
 */
function nextShown(shown: Shown, read: PageTextRead | undefined): Shown {
  if (read == null || read.status === 'off') return { read }
  if (read.status === 'reading') return { ...shown, read }
  if (read.capture == null) return { read }
  const capture = shown.capture && read.capture.uri === shown.capture.uri && sameCaptureWords(read.capture.words, shown.capture.words)
    ? shown.capture
    : read.capture
  return { read, capture, region: read.capture.region }
}

/** Imperative gesture delivery from native viewer callbacks into `PageTextOverlay`, bypassing React state batching. */
export interface PageTextGestureHandle {
  tap(x: number, y: number): void
  drag(phase: LongPressDragPhase, x: number, y: number): void
}

/**
 * Over a page that reads text: once a read is ready, lays a transparent `TextSelection` of its capture over the page
 * pixels it shows, clipped to the active box. Gestures arrive imperatively via `gestureRef` so rapid phases (`start` +
 * `move`, or `cancel` alongside a status change) are never lost to React batching.
 */
export function PageTextOverlay({ region, read, gestureRef, textSelectionColor, textWordColor, onTextSelectionChange }:
  PageTextProps & {
    region: TextRegion
    read: PageTextRead | undefined
    gestureRef?: { current: PageTextGestureHandle | null }
  }) {
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [last, setLast] = useState<Shown>({ read: undefined })
  const gesture = useRef<TextSelectionGestureBridge | null>(null)
  const shown = last.read === read ? last : nextShown(last, read)
  if (shown !== last) setLast(shown)
  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout
    setSize({ width, height })
  }
  const activeRegion = read?.box ?? region
  const box = placed(activeRegion, size.width, size.height)
  const resting = read?.status === 'ready'
  const live = useRef({ resting, region: activeRegion, shownRegion: shown.region, size })
  live.current = { resting, region: activeRegion, shownRegion: shown.region, size }
  useLayoutEffect(() => {
    if (!gestureRef) return
    gestureRef.current = {
      tap: (x, y) => {
        const { resting: isResting, region: boxRegion, shownRegion, size: viewSize } = live.current
        if (!isResting || !shownRegion || viewSize.width <= 0 || viewSize.height <= 0) return
        if (x < boxRegion.x || x > boxRegion.x + boxRegion.width ||
            y < boxRegion.y || y > boxRegion.y + boxRegion.height) {
          gesture.current?.clear()
          return
        }
        gesture.current?.tap((x - shownRegion.x) * viewSize.width, (y - shownRegion.y) * viewSize.height)
      },
      drag: (phase, x, y) => {
        if (phase === 'cancel') {
          gesture.current?.drag('cancel', 0, 0)
          return
        }
        const { resting: isResting, shownRegion, size: viewSize } = live.current
        if (!isResting || !shownRegion || viewSize.width <= 0 || viewSize.height <= 0) return
        gesture.current?.drag(phase, (x - shownRegion.x) * viewSize.width, (y - shownRegion.y) * viewSize.height)
      },
    }
    return () => {
      gestureRef.current = null
    }
  }, [gestureRef])
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none" onLayout={onLayout}>
      {shown.capture && shown.region && size.width > 0 && (
        // Always passes touches through to the page so drags and pinches scroll/zoom everywhere; single taps and
        // word-selection drags arrive via `gestureRef`.
        <View
          style={[styles.absolute, styles.clip, box, !resting && styles.hidden]}
          pointerEvents="none">
          <TextSelection
            capture={shown.capture}
            showImage={false}
            selectionColor={textSelectionColor}
            wordColor={textWordColor}
            onSelectionChange={onTextSelectionChange}
            gestureRef={gesture}
            style={[styles.absolute, {
              left: shown.region.x * size.width - box.left,
              top: shown.region.y * size.height - box.top,
              width: shown.region.width * size.width,
              height: shown.region.height * size.height,
            }]}
          />
        </View>
      )}
    </View>
  )
}

/** The latest read to show: a page that stops leaves another page's reading alone. */
export function nextPageTextRead(previous: PageTextRead | undefined, next: PageTextRead): PageTextRead | undefined {
  return next.status === 'off' && previous != null && previous.pageId !== next.pageId ? previous : next
}

const styles = StyleSheet.create({
  absolute: { position: 'absolute' },
  clip: { overflow: 'hidden' },
  hidden: { opacity: 0 },
})
