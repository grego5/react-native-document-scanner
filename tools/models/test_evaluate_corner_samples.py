from pathlib import Path
import json
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evaluate_corner_samples as tool

QUAD = {'topLeft': {'x': .1, 'y': .1}, 'topRight': {'x': .9, 'y': .1},
        'bottomRight': {'x': .9, 'y': .9}, 'bottomLeft': {'x': .1, 'y': .9}}
POINTS = [[.1, .1], [.9, .1], [.9, .9], [.1, .9]]


class GeometryTest(unittest.TestCase):
    def test_unit_square_angles(self):
        for angle in tool.angles([(0, 0), (1, 0), (1, 1), (0, 1)]):
            self.assertAlmostEqual(angle, 90)

    def test_trapezoid_top_bottom_ratio(self):
        points = tool.pixels([[.3, .2], [.7, .2], [.85, .8], [.15, .8]], 1000, 1000)
        self.assertAlmostEqual(tool.descriptors(points)['topBottomRatio'], 1.75)
        self.assertFalse(tool.fails_bounds(tool.descriptors(points)))

    def test_identical_quad_has_zero_error(self):
        points = tool.pixels(POINTS, 750, 1000)
        self.assertEqual(tool.corner_errors(points, points), [0, 0, 0, 0])


class LoaderTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def write(self, name, data):
        path = self.root / name
        path.write_text(json.dumps(data), encoding='utf-8')
        return path

    def check(self, records, cls):
        self.assertEqual(len(records), 1)
        row = records[0]
        self.assertEqual(set(row), {'name', 'path', 'uprightWidth', 'uprightHeight', 'class', 'quad', 'tags', 'source'})
        self.assertEqual(row['class'], cls)
        self.assertEqual(row['quad'], POINTS if cls == 'reviewed' else row['quad'])
        self.assertEqual((row['uprightWidth'], row['uprightHeight']), (300, 400))
        return row

    def test_manifest(self):
        path = self.write('annotations.json', dict(version=2, imageRoot=str(self.root), coordinateSpace='exifUprightNormalized',
                          images={'a.jpg': dict(originalUri=(self.root / 'a.jpg').as_uri(), sourceWidth=300, sourceHeight=400,
                                                status='document', quad=QUAD)}))
        row = self.check(tool.load_labels(path), 'reviewed')
        self.assertEqual(Path(row['path']), self.root / 'a.jpg')

    def test_visual(self):
        path = self.write('annotations.visual.json', dict(records=[dict(id='sample-01', sourceFile='1.jpg', uprightWidth=300,
                          uprightHeight=400, status='labeled', target=POINTS, sceneTags=['overlapping-sheets'])]))
        row = self.check(tool.load_labels(path), 'reviewed')
        self.assertEqual(row['tags'], ['overlapping-sheets'])
        self.assertEqual(Path(row['path']), self.root / '1.jpg')

    def test_single_and_directory(self):
        self.write('b.json', dict(version=2, image='b.png', sourceWidth=300, sourceHeight=400, status='unlabeled', quad=QUAD))
        self.check(tool.load_labels(self.root / 'b.json'), 'unlabeled')
        row = self.check(tool.load_labels(self.root), 'unlabeled')
        self.assertEqual(Path(row['path']), self.root / 'b.png')

    def test_negative(self):
        path = self.write('c.json', dict(image='c.png', sourceWidth=300, sourceHeight=400, status='no-document', quad=None))
        self.assertIsNone(self.check(tool.load_labels(path), 'negative')['quad'])


if __name__ == '__main__':
    unittest.main()
