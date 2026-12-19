"""Run one TFLite corner model over labelled private samples and report accuracy and geometry.

Run with .local/doccornernet-env/Scripts/python.exe -I. Reports stay under .local/.
"""
from pathlib import Path
from urllib.parse import unquote, urlparse
import argparse
import json
import math
import statistics
import sys

ROOT = Path(__file__).resolve().parents[2]
CORNERS = ('topLeft', 'topRight', 'bottomRight', 'bottomLeft')
DEFAULT_LABELS = (ROOT / '.local/label-samples/annotations.json', ROOT / '.local/scanner-samples/annotations.visual.json')
STATUS = {'document': 'reviewed', 'labeled': 'reviewed', 'no-document': 'negative'}
# Loose live bounds: only clearly broken shapes fall outside them.
MIN_ANGLE, MAX_ANGLE, MAX_SIDE_RATIO, MIN_ASPECT, MAX_ASPECT = 40., 140., 2., .25, 4.
WRONG_CORNER, RIGHT_CORNER = .05, .01


def record(name, path, width, height, status, quad, tags, source):
    return dict(name=name, path=str(path), uprightWidth=width, uprightHeight=height,
                **{'class': STATUS.get(status, 'unlabeled')}, quad=quad, tags=list(tags or []), source=source)


def quad_points(quad):
    """TL/TR/BR/BL [[x, y]] from a labeler dict, a list of points, or None."""
    if quad is None:
        return None
    if isinstance(quad, dict):
        return [[float(quad[c]['x']), float(quad[c]['y'])] for c in CORNERS]
    return [[float(x), float(y)] for x, y in quad]


def file_path(uri):
    parsed = urlparse(uri)
    if parsed.scheme != 'file':
        return Path(uri)
    path = unquote(parsed.path)
    return Path(path[1:] if len(path) > 2 and path[0] == '/' and path[2] == ':' else path)


def load_manifest(data, origin):
    root = Path(data.get('imageRoot', origin.parent))
    return [record(name, file_path(item['originalUri']) if 'originalUri' in item else root / name, item.get('sourceWidth'),
                   item.get('sourceHeight'), item.get('status'), quad_points(item.get('quad')), item.get('tags'), str(origin))
            for name, item in data['images'].items()]


def load_visual(data, origin):
    return [record(item.get('id') or item['sourceFile'], origin.parent / item['sourceFile'], item.get('uprightWidth'),
                   item.get('uprightHeight'), item.get('status'), quad_points(item.get('target')), item.get('sceneTags'), str(origin))
            for item in data['records']]


def load_single(data, origin):
    return [record(data['image'], origin.parent / data['image'], data.get('sourceWidth'), data.get('sourceHeight'),
                   data.get('status'), quad_points(data.get('quad')), data.get('tags'), str(origin))]


def load_labels(path):
    """Normalized records from a manifest, a visual annotation file, a per-image JSON or a directory of them."""
    path = Path(path)
    if path.is_dir():
        records = []
        for item in sorted(path.glob('*.json')):
            data = json.loads(item.read_text(encoding='utf-8'))
            if isinstance(data, dict) and 'quad' in data and 'status' in data and 'image' in data:
                records += load_single(data, item)
        return records
    data = json.loads(path.read_text(encoding='utf-8'))
    if isinstance(data, dict) and 'images' in data:
        return load_manifest(data, path)
    if isinstance(data, dict) and 'records' in data:
        return load_visual(data, path)
    if isinstance(data, dict) and 'quad' in data and 'status' in data:
        return load_single(data, path)
    raise ValueError(f'Unknown label format: {path}')


def pixels(points, width, height):
    return [(x * width, y * height) for x, y in points]


def angles(points):
    """Interior angles in degrees at TL, TR, BR, BL."""
    result = []
    for i in range(4):
        (px, py), (cx, cy), (nx, ny) = points[i - 1], points[i], points[(i + 1) % 4]
        ax, ay, bx, by = px - cx, py - cy, nx - cx, ny - cy
        result.append(math.degrees(math.atan2(abs(ax * by - ay * bx), ax * bx + ay * by)))
    return result


def sides(points):
    """Top, right, bottom and left lengths."""
    return [math.dist(points[i], points[(i + 1) % 4]) for i in range(4)]


def ratio(a, b):
    return max(a, b) / min(a, b) if min(a, b) > 0 else math.inf


def descriptors(points):
    top, right, bottom, left = sides(points)
    vertical = (left + right) / 2
    return dict(angles=angles(points), topBottomRatio=ratio(top, bottom), leftRightRatio=ratio(left, right),
                aspect=(top + bottom) / 2 / vertical if vertical > 0 else math.inf)


def fails_bounds(described):
    return (any(a < MIN_ANGLE or a > MAX_ANGLE for a in described['angles']) or
            max(described['topBottomRatio'], described['leftRightRatio']) > MAX_SIDE_RATIO or
            not MIN_ASPECT <= described['aspect'] <= MAX_ASPECT)


def corner_errors(predicted, label):
    """Each corner's distance over the label's mean diagonal, both in upright pixels."""
    scale = (math.dist(label[0], label[2]) + math.dist(label[1], label[3])) / 2
    return [math.dist(p, q) / scale for p, q in zip(predicted, label)]


def percentile(values, fraction):
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * fraction
    low = math.floor(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def model_input(path, size):
    import numpy as np
    from PIL import Image, ImageOps
    with Image.open(path) as source:
        upright = ImageOps.exif_transpose(source).convert('RGB')
        width, height = upright.size
        resized = upright.resize((size, size), Image.Resampling.BILINEAR)
        values = np.asarray(resized, dtype=np.float32) / np.float32(255)
    tensor = (values - np.array([.485, .456, .406], dtype=np.float32)) / np.array([.229, .224, .225], dtype=np.float32)
    return tensor[None].astype(np.float32), width, height


def summarize(rows, missing, model):
    lines = [f'Model: {model}', '']
    counts = {}
    for row in rows:
        key = (row['source'], row['class'])
        counts[key] = counts.get(key, 0) + 1
    lines.append('Images per source and class:')
    lines += [f'  {cls:10} {count:3}  {source}' for (source, cls), count in sorted(counts.items())]
    if missing:
        lines.append(f'Missing images ({len(missing)}):')
        lines += [f'  {item}' for item in missing]
    reviewed = [row for row in rows if row['class'] == 'reviewed' and row['errors']]
    unscored = [row['name'] for row in rows if row['class'] == 'reviewed' and not row['errors']]
    if unscored:
        lines.append(f'Reviewed without a four-corner label (not scored): {", ".join(unscored)}')

    def stats(group):
        values = [row['maxError'] for row in group]
        return f'n={len(values):2}  median={percentile(values, .5):.4f}  p90={percentile(values, .9):.4f}'
    lines.append('')
    lines.append('Max corner error over reviewed images (fraction of label mean diagonal):')
    if reviewed:
        lines.append(f'  {"all":28} {stats(reviewed)}')
        for tag in sorted({tag for row in reviewed for tag in row['tags']}):
            lines.append(f'  {tag:28} {stats([row for row in reviewed if tag in row["tags"]])}')
    lines.append('')
    lines.append(f'Reviewed images with max error > {WRONG_CORNER}:')
    lines += [f'  {row["name"]:28} {row["maxError"]:.4f}  {",".join(row["tags"])}'
              for row in sorted(reviewed, key=lambda r: -r['maxError']) if row['maxError'] > WRONG_CORNER]
    lines.append('')
    lines.append('Predictions failing the live geometry bounds:')
    lines += [f'  {row["name"]:28} {row["class"]:10} {format_descriptors(row["descriptors"])}'
              for row in rows if row['prediction'] and row['failsBounds']]
    lines.append('Reviewed labels failing the live geometry bounds:')
    lines += [f'  {row["name"]:28} {format_descriptors(row["labelDescriptors"])}'
              for row in reviewed if row['labelFailsBounds']]
    if any(row['confidence'] for row in reviewed):
        wrong = [(row['name'], i, e, row['confidence'][i]) for row in reviewed if row['confidence']
                 for i, e in enumerate(row['errors']) if e > WRONG_CORNER]
        right = [row['confidence'][i] for row in reviewed if row['confidence']
                 for i, e in enumerate(row['errors']) if e < RIGHT_CORNER]
        lines.append('')
        lines.append(f'Corner confidence: correct (error < {RIGHT_CORNER}) n={len(right)} median='
                     f'{fmt(percentile(right, .5))} p10={fmt(percentile(right, .1))}')
        lines.append(f'  wrong (error > {WRONG_CORNER}) n={len(wrong)} median={fmt(percentile([w[3] for w in wrong], .5))}')
        lines += [f'  {name:28} {CORNERS[i]:12} error={error:.4f} confidence={value:.4f}' for name, i, error, value in wrong]
    unlabeled = [row for row in rows if row['class'] == 'unlabeled' and row['prediction']]
    if unlabeled:
        lines.append('')
        lines.append('Unlabeled predictions (descriptors only):')
        lines += [f'  {row["name"]:28} score={row["score"]:.4f} {format_descriptors(row["descriptors"])}'
                  + (f' confidence={",".join(f"{c:.3f}" for c in row["confidence"])}' if row['confidence'] else '')
                  for row in unlabeled]
    return '\n'.join(lines) + '\n'


def fmt(value):
    return 'n/a' if value is None else f'{value:.4f}'


def format_descriptors(described):
    return (f'angles={"/".join(f"{a:.0f}" for a in described["angles"])} tb={described["topBottomRatio"]:.2f} '
            f'lr={described["leftRightRatio"]:.2f} aspect={described["aspect"]:.2f}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model', type=Path, required=True)
    parser.add_argument('--labels', type=Path, nargs='+', action='extend')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--names', nargs='+')
    parser.add_argument('--include-unlabeled', action='store_true')
    args = parser.parse_args()
    # Exports are all named model.tflite, so the folder name keeps their reports apart.
    output = args.output or ROOT / '.local/corner-eval' / f'{args.model.parent.name}-{args.model.stem}'
    records, readable = [], 0
    for source in args.labels or DEFAULT_LABELS:
        try:
            records += load_labels(source)
            readable += 1
        except (OSError, ValueError, KeyError, TypeError) as error:
            print(f'Skipping unreadable labels {source}: {error}', file=sys.stderr)
    if not readable:
        raise SystemExit('No readable label source.')
    if args.names:
        records = [r for r in records if r['name'] in args.names or Path(r['path']).name in args.names]
    if not args.include_unlabeled:
        records = [r for r in records if r['class'] != 'unlabeled']
    try:
        import tensorflow as tf
        interpreter = tf.lite.Interpreter(model_path=str(args.model), num_threads=2)
        interpreter.allocate_tensors()
    except Exception as error:
        raise SystemExit(f'Model unreadable: {error}')
    entry, exit_ = interpreter.get_input_details()[0], interpreter.get_output_details()[0]
    size, outputs = int(entry['shape'][1]), int(exit_['shape'][-1])
    if outputs not in (9, 13):
        raise SystemExit(f'Unexpected model output {exit_["shape"]}.')
    rows, missing = [], []
    for item in records:
        path = Path(item['path'])
        if not path.is_file():
            missing.append(str(path))
            continue
        tensor, width, height = model_input(path, size)
        interpreter.set_tensor(entry['index'], tensor)
        interpreter.invoke()
        values = [float(v) for v in interpreter.get_tensor(exit_['index'])[0]]
        prediction = [values[i:i + 2] for i in range(0, 8, 2)]
        predicted = pixels(prediction, width, height)
        row = dict(name=item['name'], sourceFile=str(path), source=item['source'], tags=item['tags'], **{'class': item['class']},
                   uprightWidth=width, uprightHeight=height, prediction=prediction, score=values[8],
                   confidence=values[9:13] if outputs == 13 else None, descriptors=descriptors(predicted),
                   label=item['quad'], errors=None, maxError=None)
        row['failsBounds'] = fails_bounds(row['descriptors'])
        if item['class'] == 'reviewed' and item['quad']:
            labelled = pixels(item['quad'], width, height)
            row['errors'] = corner_errors(predicted, labelled)
            row['maxError'] = max(row['errors'])
            row['labelDescriptors'] = descriptors(labelled)
            row['labelFailsBounds'] = fails_bounds(row['labelDescriptors'])
        rows.append(row)
    output.mkdir(parents=True, exist_ok=True)
    report = dict(model=str(args.model), outputs=outputs, inputSize=size, missing=missing, images=rows)
    (output / 'report.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8', newline='\n')
    (output / 'summary.txt').write_text(summarize(rows, missing, args.model), encoding='utf-8', newline='\n')
    reviewed = [row['maxError'] for row in rows if row['maxError'] is not None]
    print(f'{len(rows)} images ({len(reviewed)} reviewed, {len(missing)} missing); median max error '
          f'{fmt(percentile(reviewed, .5))}, p90 {fmt(percentile(reviewed, .9))}; report in {output}')


if __name__ == '__main__':
    main()
