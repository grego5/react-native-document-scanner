import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, PanResponder, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent, type PanResponderGestureState, type ViewProps } from 'react-native';
import type { TextCapture, TextWord } from './TextCamera.nitro';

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
}

/** How far, as a fraction of the image's longer side, the finger may be from a word and still pick it; small, so a
 * finger sliding along a line does not also pick the lines beside it. */
const TOUCH_SLOP = 0.015;
/** How long after a tap, in milliseconds, a press on the same word can start a double tap. */
const DOUBLE_TAP = 300;
/** How many points a tap may travel between press and lift; measured at the lift, so it holds even where the platform
 * reports no move before its own drag threshold. */
const TAP_SLOP = 10;

/** The text of [words]: a line's words joined by spaces, lines by newlines. */
export function selectedText(words: readonly TextWord[]): string {
  let text = '';
  words.forEach((word, index) => {
    if (index > 0) text += words[index - 1]!.line === word.line ? ' ' : '\n';
    text += word.text;
  });
  return text;
}

/** Whether [a] and [b] hold the same words. */
function sameWords(a: ReadonlySet<TextWord>, b: ReadonlySet<TextWord>): boolean {
  return a.size === b.size && [...a].every((word) => b.has(word));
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

/** [word] as a rectangle turned with its text, in a [width] by [height] frame from ([left], [top]): its centre,
 * its length along the text and its height across it, and the angle of its top edge in radians. */
export function wordShape(word: TextWord, left: number, top: number, width: number, height: number) {
  const point = ({ x, y }: { x: number; y: number }) => ({ x: left + x * width, y: top + y * height });
  const a = point(word.corners.topLeft);
  const b = point(word.corners.topRight);
  const c = point(word.corners.bottomRight);
  const d = point(word.corners.bottomLeft);
  // The mean of opposite edges, so a slightly uneven box still turns as its text does.
  const along = { x: (b.x - a.x + c.x - d.x) / 2, y: (b.y - a.y + c.y - d.y) / 2 };
  const across = { x: (d.x - a.x + c.x - b.x) / 2, y: (d.y - a.y + c.y - b.y) / 2 };
  return {
    x: (a.x + b.x + c.x + d.x) / 4,
    y: (a.y + b.y + c.y + d.y) / 4,
    length: Math.hypot(along.x, along.y),
    thickness: Math.hypot(across.x, across.y),
    angle: Math.atan2(along.y, along.x),
  };
}

/** How far a point [along] and [across] a word's centre, in its own frame, lies from its box of [halfLength] by
 * [halfThickness]; 0 inside. Point and slide hit tests share it so both agree on the rounded edge of the hit area. */
function boxDistance(along: number, across: number, halfLength: number, halfThickness: number): number {
  return Math.hypot(Math.max(Math.abs(along) - halfLength, 0), Math.max(Math.abs(across) - halfThickness, 0));
}

/** The word under ([x], [y]), view points, else the nearest within [slop] points of its turned box; undefined for
 * none. Each word's shape is measured in the image fitted at [fit]. */
export function wordAt(words: readonly TextWord[], x: number, y: number, fit: { left: number; top: number; width: number; height: number },
  slop: number): TextWord | undefined {
  let best: TextWord | undefined;
  let bestDistance = Infinity;
  for (const word of words) {
    const shape = wordShape(word, fit.left, fit.top, fit.width, fit.height);
    // The tap in the word's own frame, turned back by its angle.
    const cos = Math.cos(shape.angle);
    const sin = Math.sin(shape.angle);
    const along = (x - shape.x) * cos + (y - shape.y) * sin;
    const across = -(x - shape.x) * sin + (y - shape.y) * cos;
    const distance = boxDistance(along, across, shape.length / 2, shape.thickness / 2);
    if (distance < bestDistance) {
      best = word;
      bestDistance = distance;
    }
  }
  return bestDistance <= slop ? best : undefined;
}

/** Where, as a fraction of the way from [from] to [to], the segment enters [word]'s hit area from outside: the points
 * within [slop] of its turned box, as [wordAt] measures them; undefined if it never does, or starts inside it. */
function entryAlong(word: TextWord, from: { x: number; y: number }, to: { x: number; y: number },
  fit: { left: number; top: number; width: number; height: number }, slop: number): number | undefined {
  const shape = wordShape(word, fit.left, fit.top, fit.width, fit.height);
  // The segment in the word's own frame: centred on it, along and across its text.
  const cos = Math.cos(shape.angle);
  const sin = Math.sin(shape.angle);
  const local = ({ x, y }: { x: number; y: number }) =>
    ({ u: (x - shape.x) * cos + (y - shape.y) * sin, v: -(x - shape.x) * sin + (y - shape.y) * cos });
  const a = local(from);
  const b = local(to);
  const du = b.u - a.u;
  const dv = b.v - a.v;
  const halfLength = shape.length / 2;
  const halfThickness = shape.thickness / 2;
  // A segment starting inside was settled at its start: a neighbour whose margin holds that point is not entered.
  if (boxDistance(a.u, a.v, halfLength, halfThickness) <= slop) return;
  let first = Infinity;
  // The hit area is the box grown by [slop]: two boxes, one widened and one heightened, and a disc at each corner.
  const box = (extentU: number, extentV: number) => {
    let low = 0;
    let high = 1;
    for (const [start, delta, extent] of [[a.u, du, extentU], [a.v, dv, extentV]] as const) {
      if (delta === 0) {
        if (Math.abs(start) > extent) return;
        continue;
      }
      const enter = (-extent - start) / delta;
      const leave = (extent - start) / delta;
      low = Math.max(low, Math.min(enter, leave));
      high = Math.min(high, Math.max(enter, leave));
      if (low > high) return;
    }
    first = Math.min(first, low);
  };
  const disc = (centreU: number, centreV: number) => {
    const fu = a.u - centreU;
    const fv = a.v - centreV;
    const c = fu * fu + fv * fv - slop * slop;
    if (c <= 0) {
      first = 0;
      return;
    }
    const qa = du * du + dv * dv;
    const qb = 2 * (fu * du + fv * dv);
    const discriminant = qb * qb - 4 * qa * c;
    if (qa === 0 || discriminant < 0) return;
    const t = (-qb - Math.sqrt(discriminant)) / (2 * qa);
    if (t >= 0 && t <= 1) first = Math.min(first, t);
  };
  box(halfLength + slop, halfThickness);
  box(halfLength, halfThickness + slop);
  for (const u of [-halfLength, halfLength]) for (const v of [-halfThickness, halfThickness]) disc(u, v);
  return first <= 1 ? first : undefined;
}

/** The words a finger sliding from [from] to [to], view points, enters, in the order it enters them, each once; the
 * whole segment is tested against each word's hit area, so however fast the slide, it skips nothing it crosses. Words
 * whose hit area holds [from] are left out: the slide began on them. */
export function wordsAlong(words: readonly TextWord[], from: { x: number; y: number }, to: { x: number; y: number },
  fit: { left: number; top: number; width: number; height: number }, slop: number): TextWord[] {
  const hits: { word: TextWord; at: number }[] = [];
  for (const word of words) {
    const at = entryAlong(word, from, to, fit, slop);
    if (at !== undefined) hits.push({ word, at });
  }
  return hits.sort((x, y) => x.at - y.at).map(({ word }) => word);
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
  style,
  ...props
}: TextSelectionProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [selected, setSelected] = useState<ReadonlySet<TextWord>>(new Set());
  // The selection the gesture edits, current between renders, and the one last reported.
  const chosen = useRef<ReadonlySet<TextWord>>(selected);
  const reported = useRef<ReadonlySet<TextWord>>(selected);
  // A new capture starts with nothing selected.
  useEffect(() => {
    chosen.current = new Set();
    reported.current = chosen.current;
    setSelected(chosen.current);
  }, [capture]);
  const image = fitImage(size, capture.width, capture.height, imagePosition, imageInsets);
  const scale = image.width > 0 ? image.width / capture.width : 0;
  const live = useRef({ image, capture, onSelectionChange });
  live.current = { image, capture, onSelectionChange };

  const responder = useMemo(() => {
    let start = { x: 0, y: 0 };
    // What this touch does to the words it passes: undecided until it reaches a word.
    let mode: 'undecided' | 'add' | 'remove' = 'undecided';
    let last = { x: 0, y: 0 };
    // Whether the finger has gone past a tap's travel during this touch, as move events report it.
    let travelled = false;
    // The capture this touch was pressed on; once the view shows another, the touch changes and reports nothing.
    let owner: TextCapture | null = null;
    // The word this touch was pressed on and whether it was selected before the press.
    let pressed: { word: TextWord; wasSelected: boolean } | undefined;
    // The last tap, which a second tap on its word soon after makes a double tap.
    let tapped: { word: TextWord; wasSelected: boolean; capture: TextCapture; at: number } | undefined;
    let second = false;
    const current = () => owner === live.current.capture;
    const slop = () => TOUCH_SLOP * Math.max(live.current.image.width, live.current.image.height);
    const select = (words: ReadonlySet<TextWord>) => {
      chosen.current = words;
      setSelected(words);
    };
    const hit = (x: number, y: number) => {
      const { image: fit, capture: shot } = live.current;
      return wordAt(shot.words, x, y, fit, slop());
    };
    const touch = (word: TextWord | undefined) => {
      if (word == null) return;
      if (mode === 'undecided') mode = chosen.current.has(word) ? 'remove' : 'add';
      const adding = mode === 'add';
      if (chosen.current.has(word) === adding) return;
      const next = new Set(chosen.current);
      if (adding) next.add(word);
      else next.delete(word);
      select(next);
    };
    // The words entered from the last point to the press point plus the finger's travel, [dx] by [dy] points, then the
    // one now under the finger: a move event's own location can measure from another view.
    const slide = (dx: number, dy: number) => {
      if (Math.hypot(dx, dy) > TAP_SLOP) travelled = true;
      if (!current()) return;
      const point = { x: start.x + dx, y: start.y + dy };
      const { image: fit, capture: shot } = live.current;
      wordsAlong(shot.words, last, point, fit, slop()).forEach(touch);
      // Where the finger started inside two hit areas, the word it is now on, preferring its own box.
      touch(hit(point.x, point.y));
      last = point;
    };
    // Settles a tap or double tap, then reports a changed selection; a touch that changed nothing, such as one in a
    // gap, reports nothing.
    const finish = ({ nativeEvent }: GestureResponderEvent, gesture: PanResponderGestureState) => {
      // The lift point can be past the last move, and the gesture's travel still ends there: measure it from the
      // press's page point instead.
      slide(nativeEvent.pageX - gesture.x0, nativeEvent.pageY - gesture.y0);
      if (!current()) return;
      const tap = pressed != null && !travelled;
      if (tap && second && tapped != null) {
        // The double tap undoes both taps' toggles: it clears or fills by the word's state before the first.
        select(tapped.wasSelected ? new Set() : new Set(live.current.capture.words));
        tapped = undefined;
      } else {
        tapped = tap ? { ...pressed!, capture: owner!, at: Date.now() } : undefined;
      }
      if (sameWords(chosen.current, reported.current)) return;
      reported.current = chosen.current;
      const { capture: shot, onSelectionChange: report } = live.current;
      const words = shot.words.filter((word) => chosen.current.has(word));
      report?.(words, selectedText(words));
    };
    const interrupt = () => {
      tapped = undefined;
      if (!current()) return;
      select(reported.current);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // A slide over the picture is a selection, not a scroll or a sheet's swipe around it.
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      // The children take no touches, so the location is always within this view.
      onPanResponderGrant: ({ nativeEvent }) => {
        start = { x: nativeEvent.locationX, y: nativeEvent.locationY };
        last = start;
        travelled = false;
        mode = 'undecided';
        owner = live.current.capture;
        const word = hit(start.x, start.y);
        pressed = word && { word, wasSelected: chosen.current.has(word) };
        second = word != null && tapped != null && tapped.word === word && tapped.capture === owner &&
          Date.now() - tapped.at <= DOUBLE_TAP;
        touch(word);
      },
      onPanResponderMove: (_, gesture) => slide(gesture.dx, gesture.dy),
      onPanResponderRelease: finish,
      onPanResponderTerminate: interrupt,
    });
  }, []);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize({ width, height });
    props.onLayout?.(event);
  };

  // A word's box turns with its text: sized along and across it around its centre, then rotated there.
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
    <View {...props} style={[styles.container, style]} onLayout={onLayout} {...responder.panHandlers}>
      {scale > 0 && (
        // Touches land on the container itself, whose own coordinates the gesture uses; a touch landing on a child
        // would measure from that child's corner.
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <Image source={{ uri: capture.uri }} style={[styles.absolute, image]} resizeMode="stretch" />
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
