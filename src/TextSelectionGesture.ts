import type { TextCapture, TextWord } from './TextCamera.nitro';

export interface SelectionPoint {
  x: number;
  y: number;
}

export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SelectionTarget {
  capture: TextCapture;
  image: SelectionRect;
  onSelectionChange?: (words: TextWord[], text: string) => void;
}

/** How far, as a fraction of the image's longer side, the finger may be from a word and still pick it; small, so a
 * finger sliding along a line does not also pick the lines beside it. */
const TOUCH_SLOP = 0.015;

/** The text of [words]: a line's words joined by spaces, lines by newlines. */
export function selectedText(words: readonly TextWord[]): string {
  let text = '';
  words.forEach((word, index) => {
    if (index > 0) text += words[index - 1]!.line === word.line ? ' ' : '\n';
    text += word.text;
  });
  return text;
}

function sameWords(a: ReadonlySet<TextWord>, b: ReadonlySet<TextWord>): boolean {
  return a.size === b.size && [...a].every((word) => b.has(word));
}

/** [word] as a rectangle turned with its text, in a [width] by [height] frame from ([left], [top]): its centre,
 * its length along the text and its height across it, and the angle of its top edge in radians. */
export function wordShape(word: TextWord, left: number, top: number, width: number, height: number) {
  const point = ({ x, y }: SelectionPoint) => ({ x: left + x * width, y: top + y * height });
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

function boxDistance(along: number, across: number, halfLength: number, halfThickness: number): number {
  return Math.hypot(Math.max(Math.abs(along) - halfLength, 0), Math.max(Math.abs(across) - halfThickness, 0));
}

/** The word under ([x], [y]), view points, else the nearest within [slop] points of its turned box; undefined for
 * none. Each word's shape is measured in the image fitted at [fit]. */
export function wordAt(words: readonly TextWord[], x: number, y: number, fit: SelectionRect, slop: number): TextWord | undefined {
  let best: TextWord | undefined;
  let bestDistance = Infinity;
  for (const word of words) {
    const shape = wordShape(word, fit.left, fit.top, fit.width, fit.height);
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

function entryAlong(word: TextWord, from: SelectionPoint, to: SelectionPoint, fit: SelectionRect, slop: number): number | undefined {
  const shape = wordShape(word, fit.left, fit.top, fit.width, fit.height);
  const cos = Math.cos(shape.angle);
  const sin = Math.sin(shape.angle);
  const local = ({ x, y }: SelectionPoint) =>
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
export function wordsAlong(words: readonly TextWord[], from: SelectionPoint, to: SelectionPoint, fit: SelectionRect, slop: number): TextWord[] {
  const hits: { word: TextWord; at: number }[] = [];
  for (const word of words) {
    const at = entryAlong(word, from, to, fit, slop);
    if (at !== undefined) hits.push({ word, at });
  }
  return hits.sort((x, y) => x.at - y.at).map(({ word }) => word);
}

/**
 * Shared selection state machine driven by either standalone `PanResponder` or the native pass-through gesture bridge.
 */
export class TextSelectionController {
  private chosen: ReadonlySet<TextWord> = new Set();
  private reported: ReadonlySet<TextWord> = this.chosen;
  private owner: TextCapture | null = null;
  private mode: 'undecided' | 'add' | 'remove' = 'undecided';
  private last: SelectionPoint = { x: 0, y: 0 };

  constructor(private readonly onChange: (selected: ReadonlySet<TextWord>) => void) {}

  reset(): void {
    const empty = new Set<TextWord>();
    this.owner = null;
    this.mode = 'undecided';
    this.chosen = empty;
    this.reported = empty;
    this.onChange(empty);
  }

  begin(point: SelectionPoint, target: SelectionTarget): { word: TextWord; wasSelected: boolean } | undefined {
    this.mode = 'undecided';
    this.last = point;
    this.owner = target.capture;
    const word = wordAt(target.capture.words, point.x, point.y, target.image, this.slop(target.image));
    const pressed = word ? { word, wasSelected: this.chosen.has(word) } : undefined;
    this.touch(word);
    return pressed;
  }

  move(point: SelectionPoint, target: SelectionTarget): boolean {
    if (this.owner !== target.capture) return false;
    const slop = this.slop(target.image);
    wordsAlong(target.capture.words, this.last, point, target.image, slop).forEach((word) => this.touch(word));
    // Where the finger started inside two hit areas, also check the word now directly under it.
    this.touch(wordAt(target.capture.words, point.x, point.y, target.image, slop));
    this.last = point;
    return true;
  }

  finish(target: SelectionTarget, override?: ReadonlySet<TextWord>): boolean {
    if (this.owner !== target.capture) return false;
    this.owner = null;
    if (override !== undefined) this.select(override);
    this.commit(target);
    return true;
  }

  cancel(target: SelectionTarget): void {
    if (this.owner !== target.capture) return;
    this.owner = null;
    this.select(this.reported);
  }

  tap(point: SelectionPoint, target: SelectionTarget): boolean {
    const word = wordAt(target.capture.words, point.x, point.y, target.image, this.slop(target.image));
    if (word == null) return this.clear(target);
    const next = new Set(this.chosen);
    if (next.has(word)) next.delete(word);
    else next.add(word);
    this.select(next);
    this.commit(target);
    return true;
  }

  clear(target: SelectionTarget): boolean {
    if (this.chosen.size === 0) return false;
    this.owner = null;
    this.select(new Set());
    this.commit(target);
    return true;
  }

  private slop(image: SelectionRect): number {
    return TOUCH_SLOP * Math.max(image.width, image.height);
  }

  private select(words: ReadonlySet<TextWord>): void {
    this.chosen = words;
    this.onChange(words);
  }

  private touch(word: TextWord | undefined): void {
    if (word == null) return;
    if (this.mode === 'undecided') this.mode = this.chosen.has(word) ? 'remove' : 'add';
    const adding = this.mode === 'add';
    if (this.chosen.has(word) === adding) return;
    const next = new Set(this.chosen);
    if (adding) next.add(word);
    else next.delete(word);
    this.select(next);
  }

  private commit(target: SelectionTarget): void {
    if (sameWords(this.chosen, this.reported)) return;
    this.reported = this.chosen;
    const words = target.capture.words.filter((word) => this.chosen.has(word));
    target.onSelectionChange?.(words, selectedText(words));
  }
}
