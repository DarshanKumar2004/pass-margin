import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from math import radians
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    from pass_margin.refine import moved, refine
    from simulate import simulate
except ImportError:
    np = None
from pass_margin import Orbit, Station, cli
from pass_margin.passes import windows

ROOT = Path(__file__).resolve().parents[2]
HERE = Station(30.22, -92.02)
HZ = 436.5e6


def closest(orbit, around):
    times = np.arange(around - 600, around + 600, 1.0)
    return times[int(np.argmin([orbit.look(HERE, t)[2] for t in times]))]


@unittest.skipIf(np is None, "numpy is not installed")
class Refine(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = Path(tempfile.mkdtemp())
        cls.given = next(o for o in Orbit.from_csv((ROOT / "orbits.csv").read_text()) if o.norad == 27607)
        cls.true = moved(cls.given, [radians(-7), 1.5e-5, radians(0.3), 0])  # nearly two minutes behind
        cls.passes = [w for w in windows(cls.true, HERE, cls.given.epoch, 60) if w[3] > 15]
        cls.files = []
        for i, w in enumerate((cls.passes[0], cls.passes[2])):
            cls.files.append(str(cls.folder / f"{i}.wav"))
            simulate(cls.files[-1], cls.true, HERE, w[0] + 30, min(420, w[2] - w[0] - 40), HZ, offset=800, snr=30, seed=i)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.folder)

    def test_two_passes_give_the_orbit(self):
        r = refine(self.given, self.files, HERE)
        self.assertEqual([h.used for h in r.heard], [True, True])
        self.assertAlmostEqual(r.heard[0].hz, HZ + 800, delta=15)
        later = self.passes[-1][1]
        self.assertGreater(abs(closest(self.given, later) - closest(self.true, later)), 60)
        self.assertLess(abs(closest(r.orbit, later) - closest(self.true, later)), 3)
        again = Orbit.from_file(r.tle())[0]
        self.assertEqual((again.norad, again.name), (27607, self.given.name))
        self.assertAlmostEqual(again.look(HERE, later)[2], r.orbit.look(HERE, later)[2], delta=1)

    def test_one_pass_says_it_is_less_sure(self):
        one, two = refine(self.given, self.files[0], HERE), refine(self.given, self.files, HERE)
        self.assertTrue(one.ok)
        later = self.passes[-1][1]
        self.assertGreater(one.unsure(later), 3 * two.unsure(later))

    def test_the_ground_is_not_an_orbit(self):
        start = self.passes[0][0]

        class Drifter:
            def look(self, station, t):
                return 0, 0, 0, (900 - 1800 * (t - start) / 420 + 250 * np.sin((t - start) / 40)) / HZ
        for name, source, snr in (("noise", self.true, -30), ("drift", Drifter(), 35)):
            with self.subTest(name):
                path = self.folder / f"{name}.wav"
                simulate(path, source, HERE, start, 420, HZ, snr=snr)
                r = refine(self.given, path, HERE)
                self.assertFalse(r.ok)
                self.assertEqual(r.orbit.sat.mo, self.given.sat.mo)

    def test_command(self):
        orbit = self.folder / "mine.tle"
        orbit.write_text(refine.__globals__["Refined"](self.given, self.given, [], np.zeros((4, 4))).tle())
        out, err = StringIO(), StringIO()
        with mock.patch.object(Station, "here", return_value=HERE), redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(cli.main(["refine", str(orbit), *self.files]), 0)
        self.assertEqual(len(out.getvalue().strip().splitlines()), 3)
        self.assertIn("late", err.getvalue())


if __name__ == "__main__":
    unittest.main()
