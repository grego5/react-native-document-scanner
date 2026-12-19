import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Image, PanResponder, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent, type PanResponderGestureState, type ViewProps } from 'react-native';
import type { TextCapture, TextWord } from './TextCamera.nitro';
import type { LongPressDragPhase } from './ImageViewer.nitro';
import { selectedText, TextSelectionController, wordAt, wordsAlong, wordShape, type SelectionTarget } from './TextSelectionGesture';

export { selectedText, wordAt, wordsAlong, wordShape };

/** Internal imperative gesture bridge when touches pass through to an underlying scrollable page. */
export interface TextSelectionGestureBridge {
  tap(x: number, y: number): boolean;
  clear(): void;
  drag(phase: LongPressDragPhase, x: number, y: number): void;
}

export interface TextSelectionProps extends Omit<ViewProps, 'children'> {
  /** A text session's capture, `TextSessionSnapshot.capture`. */
  capture: TextCapture;
  /** Fill over selected words; defaults to translucent teal. */
  selectionColor?: string;
  /** Fill over every recognized word, so the user sees what can be picked; defaults to a faint white. */
  wordColor?: string;
  /** The selected words, in reading order, and their text: words of a line joined by spaces, lines by newlines. */
  onSelectionChange?: (words: TextWord[], text: string) => void;
  /**
   * Where the fitted image sits in the space left by `imageInsets`, as fractions along each axis, as CSS
   * `object-position` does: 0 at the start, 1 at the end; defaults to 0.5, centred. Taps and drags still work over the
   * whole view, so a full-screen selection can show its image at the bottom and still be dragged anywhere.
   */
  imagePosition?: { x?: number; y?: number };
  /** Space kept clear around the image, in points, as for controls over the view; the gesture area stays whole. */
  imageInsets?: { top?: number; right?: number; bottom?: number; left?: number };
  /** Whether to draw the capture image behind the word highlights; defaults to true. */
  showImage?: boolean;
  /** Internal: receives handlers for pass-through tap and continuous long-press-drag gestures. */
  gestureRef?: { current: TextSelectionGestureBridge | null };
}

/** How long after a tap, in milliseconds, a press on the same word can start a double tap. */
const DOUBLE_TAP = 300;
/** How many points a tap may travel between press and lift; measured at the lift, so it holds even where the platform
 * reports no move before its own drag threshold. */
const TAP_SLOP = 10;

function explicitSize(style: TextSelectionProps['style']): { width?: number; height?: number } {
  const flat = StyleSheet.flatten(style);
  return {
    width: typeof flat?.width === 'number' ? flat.width : undefined,
    height: typeof flat?.height === 'number' ? flat.height : undefined,
  };
}

/** Where a [width] by [height] image fits in a view of [size], inside [insets], placed at [position] along each axis. */
export function fitImage(size: { width: number; height: number }, width: number, height: number,
  position: { x?: number; y?: number } = {}, insets: { top?: number; right?: number; bottom?: number; left?: number } = {}) {
  const left = insets.left ?? 0;
  const top = insets.top ?? 0;
  const areaWidth = size.width - left - (insets.right ?? 0);
  const areaHeight = size.height - top - (insets.bottom ?? 0);
  const scale = areaWidth > 0 && areaHeight > 0 ? Math.min(areaWidth / width, areaHeight / height) : 0;
  const clamp = (value: number | undefined) => Math.min(Math.max(value ?? 0.5, 0), 1);
  return {
    left: left + (areaWidth - width * scale) * clamp(position.x),
    top: top + (areaHeight - height * scale) * clamp(position.y),
    width: width * scale,
    height: height * scale,
  };
}

/**
 * A captured still of the text region, fitted to the view at `imagePosition` inside `imageInsets`, with every
 * recognized word shown faintly. The first word a touch reaches decides what it does: an unselected word is added, a
 * selected one removed, and so is every word the finger passes over after it; gaps change nothing and a word passed
 * twice keeps its change. A double tap on a word that was selected before it clears the selection; on one that was not,
 * it selects every word. When the finger lifts, a changed selection, an emptied
 * one included, is reported in reading order; a touch that changed nothing reports nothing. An interrupted touch
 * restores the selection last reported, and a touch on a replaced capture ends without a report.
 */
export function TextSelection({
  capture,
  selectionColor = 'rgba(97, 225, 207, 0.45)',
  wordColor = 'rgba(255, 255, 255, 0.18)',
  onSelectionChange,
  imagePosition,
  imageInsets,
  showImage = true,
  gestureRef,
  style,
  ...props
}: TextSelectionProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [selected, setSelected] = useState<ReadonlySet<TextWord>>(new Set());
  const controllerRef = useRef<TextSelectionController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new TextSelectionController(setSelected);
  }
  const controller = controllerRef.current;

  useEffect(() => {
    controller.reset();
  }, [capture, controller]);

  const explicit = explicitSize(style);
  const measured = { width: explicit.width ?? size.width, height: explicit.height ?? size.height };
  const image = fitImage(measured, capture.width, capture.height, imagePosition, imageInsets);
  const scale = image.width > 0 ? image.width / capture.width : 0;
  const live = useRef<SelectionTarget>({ image, capture, onSelectionChange });
  live.current = { image, capture, onSelectionChange };

  useLayoutEffect(() => {
    if (!gestureRef) return;
    gestureRef.current = {
      tap: (x, y) => controller.tap({ x, y }, live.current),
      clear: () => { controller.clear(live.current); },
      drag: (phase, x, y) => {
        if (phase === 'start') {
          controller.begin({ x, y }, live.current);
        } else if (phase === 'cancel') {
          controller.cancel(live.current);
        } else if (phase === 'end') {
          if (controller.move({ x, y }, live.current)) controller.finish(live.current);
        } else {
          controller.move({ x, y }, live.current);
        }
      },
    };
    return () => {
      gestureRef.current = null;
    };
  }, [gestureRef, controller]);

  const responder = useMemo(() => {
    let start = { x: 0, y: 0 };
    let travelled = false;
    let pressed: { word: TextWord; wasSelected: boolean } | undefined;
    let tapped: { word: TextWord; wasSelected: boolean; capture: TextCapture; at: number } | undefined;
    let second = false;
    const slide = (dx: number, dy: number) => {
      if (Math.hypot(dx, dy) > TAP_SLOP) travelled = true;
      return controller.move({ x: start.x + dx, y: start.y + dy }, live.current);
    };
    const finish = ({ nativeEvent }: GestureResponderEvent, gesture: PanResponderGestureState) => {
      // The lift point can be past the last move; measure travel from the press's page point instead.
      if (!slide(nativeEvent.pageX - gesture.x0, nativeEvent.pageY - gesture.y0)) return;
      const tap = pressed != null && !travelled;
      let override: ReadonlySet<TextWord> | undefined;
      if (tap && second && tapped != null) {
        override = tapped.wasSelected ? new Set() : new Set(live.current.capture.words);
        tapped = undefined;
      } else {
        tapped = tap ? { ...pressed!, capture: live.current.capture, at: Date.now() } : undefined;
      }
      controller.finish(live.current, override);
    };
    const interrupt = () => {
      tapped = undefined;
      controller.cancel(live.current);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // A slide over the picture is a selection, not a scroll or a sheet's swipe around it.
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: ({ nativeEvent }) => {
        start = { x: nativeEvent.locationX, y: nativeEvent.locationY };
        travelled = false;
        pressed = controller.begin(start, live.current);
        second = pressed != null && tapped != null && tapped.word === pressed.word &&
          tapped.capture === live.current.capture && Date.now() - tapped.at <= DOUBLE_TAP;
      },
      onPanResponderMove: (_, gesture) => { slide(gesture.dx, gesture.dy); },
      onPanResponderRelease: finish,
      onPanResponderTerminate: interrupt,
    });
  }, [controller]);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    props.onLayout?.(event);
  };

  const placeWord = (word: TextWord) => {
    const shape = wordShape(word, image.left, image.top, image.width, image.height);
    return {
      left: shape.x - shape.length / 2,
      top: shape.y - shape.thickness / 2,
      width: shape.length,
      height: shape.thickness,
      transform: [{ rotate: `${shape.angle}rad` }],
    };
  };

  return (
    <View
      {...props}
      style={[styles.container, style]}
      pointerEvents={gestureRef ? 'none' : props.pointerEvents}
      onLayout={onLayout}
      {...(gestureRef ? undefined : responder.panHandlers)}>
      {scale > 0 && (
        // Touches land on the container itself, whose own coordinates the gesture uses; a touch landing on a child
        // would measure from that child's corner.
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          {showImage && <Image source={{ uri: capture.uri }} style={[styles.absolute, image]} resizeMode="stretch" />}
          {capture.words.map((word, index) => (
            <View
              key={index}
              style={[styles.absolute, styles.word, placeWord(word), { backgroundColor: selected.has(word) ? selectionColor : wordColor }]}
            />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  // Image coordinates run left to right whatever the app's direction: in RTL React Native measures `left` from the
  // right edge, which would mirror every box over the picture while touches still report physical coordinates.
  container: { overflow: 'hidden', direction: 'ltr' },
  absolute: { position: 'absolute' },
  word: { borderRadius: 3 },
});
