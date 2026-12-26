import os
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from math import radians
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    from pass_margin.refine import Refined, moved
    from simulate import simulate
except ImportError:
    np = None
from pass_margin import Orbit, Recorder, Station, cli, corrected, learn, upcoming
from pass_margin.loop import mine
from pass_margin.recording import open_recording

ROOT = Path(__file__).resolve().parents[2]
HERE = Station(30.22, -92.02)
HZ = 436500000
# Stands in for a receiver: writes what the true satellite would have sent from the moment it is started.
RECEIVER = """
import pathlib, sys
sys.path[:0] = {paths!r}
from pass_margin import Orbit, Station
from pass_margin.recording import from_name
from simulate import simulate
out, hz, seconds, snr = pathlib.Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])
true = Orbit.from_file(open({true!r}).read())[0]
wav = out.with_suffix(".wav")
simulate(wav, true, Station(30.22, -92.02), from_name(out.name)[0], seconds, hz, offset=500, snr=snr, stamp=False, seed=seconds)
out.write_bytes(wav.read_bytes()[44:])
wav.unlink()
"""


class Clock:
    """Jumps through the waiting, and stands still while the receiver runs."""
    def __init__(self, now):
        self.now = float(round(now))

    def __call__(self):
        return self.now

    def sleep(self, n):
        if n == 0.5:
            time.sleep(0.02)
        else:
            self.now += n


@unittest.skipIf(np is None, "numpy is not installed")
class Loop(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        patch = mock.patch.dict(os.environ, PASS_MARGIN_CACHE=str(self.folder / "cache"), PASS_MARGIN_STATION=str(self.folder / "station.json"),
                                PASS_MARGIN_DATA=str(self.folder / "data"))
        patch.start()
        self.addCleanup(patch.stop)
        HERE.save()
        self.given = next(o for o in Orbit.from_csv((ROOT / "orbits.csv").read_text()) if o.norad == 27607)
        self.true = moved(self.given, [radians(-7), 1.5e-5, radians(0.3), 0])  # nearly two minutes behind
        for name, orbit in (("given", self.given), ("true", self.true)):
            (self.folder / f"{name}.tle").write_text(Refined(orbit, orbit, [], np.zeros((4, 4))).tle())
        script = self.folder / "receiver.py"
        script.write_text(RECEIVER.format(paths=[str(ROOT / "python"), str(ROOT / "python/tests")], true=str(self.folder / "true.tle")))
        self.command = f"{sys.executable} {script} {{file}}_48000sps.cs16 {{hz}} {{seconds}} "

    def add(self):
        with redirect_stdout(StringIO()):
            self.assertEqual(cli.main(["add", str(self.folder / "given.tle"), "--mhz", "436.5", "--baud", "9600", "--name", "Mine"]), 0)

    def record(self, p, snr=30, extra=60):
        clock = Clock(p.start - 400)
        with Recorder(p, self.command + str(snr), extra=extra, clock=clock, sleep=clock.sleep) as r:
            pass
        self.assertIsNone(r.problem)
        return r

    def late(self, p):
        """How far the true satellite comes after the middle of a pass that was predicted."""
        times = np.arange(p.peak - 600, p.peak + 600, 0.5)
        return times[int(np.argmin([self.true.look(HERE, t)[2] for t in times]))] - times[int(np.argmin([p.orbit.look(HERE, t)[2] for t in times]))]

    def test_each_pass_makes_the_next_one_better(self):
        self.add()
        start, errors = self.given.epoch, []
        for i in range(3):
            p = next(q for q in upcoming(HERE, ["mine"], start=start, hours=48) if q.elevation > 15)
            errors.append(abs(self.late(p)))
            if i == 2:
                break
            r = self.record(p, extra=300 if i == 0 else 60)
            found = learn(27607, HERE)
            self.assertTrue(found.heard[-1].used)
            start = p.end + 6 * 3600
        self.assertGreater(errors[0], 60)
        self.assertLessEqual(errors[1], errors[0] + 1)
        self.assertLess(errors[2], 3)
        self.assertGreater(p.orbit.late, 60)
        out = StringIO()
        with redirect_stdout(out):
            cli.show([p])
        self.assertIn("s late", out.getvalue())
        # an orbit measured after the last recording wins, and so does the published one after 3 days
        self.assertIs(corrected(self.given, r.p.end + 4 * 86400), self.given)
        newer = Orbit(self.given.name, self.given.sat)
        newer.epoch = r.p.end + 3600
        self.assertIs(corrected(newer, r.p.end + 7200), newer)

    def test_a_silent_pass_changes_nothing(self):
        self.add()
        p = next(q for q in upcoming(HERE, ["mine"], start=self.given.epoch, hours=48) if q.elevation > 15)
        self.record(p, snr=-30)
        self.assertFalse(learn(27607, HERE).ok)
        self.assertIsNone(corrected(self.given, p.end).late)

    def test_start_comes_from_when_the_recording_ended(self):
        self.add()
        p = upcoming(HERE, ["mine"], start=self.given.epoch, hours=48)[0]
        path = self.folder / f"27607_20261226T000000Z_{HZ}Hz_48000sps.cs16"
        path.write_bytes(bytes(48000 * 4 * 100))
        r = Recorder(p, "{file}")
        began = open_recording(path).start
        r._remember(path, began, began + 102.5, HZ)
        from pass_margin.loop import _file, _read
        self.assertAlmostEqual(_read(_file(27607), {})["recordings"][0]["start"], began + 2.5)


class Mine(Loop):
    test_each_pass_makes_the_next_one_better = test_a_silent_pass_changes_nothing = test_start_comes_from_when_the_recording_ended = None

    def test_added_satellites(self):
        self.add()
        self.assertEqual([s.name for s, _ in mine().values()], ["Mine"])
        with redirect_stderr(StringIO()) as err:
            self.assertEqual(cli.main(["add", str(self.folder / "given.tle"), "--mhz", "436.5"]), 1)
        self.assertIn("baud", err.getvalue())

    def test_a_receiver_that_fails_is_reported(self):
        self.add()
        p = upcoming(HERE, ["mine"], start=self.given.epoch, hours=48)[0]
        for command, words in (("no-such-program {file}", "did not run"), (f"{sys.executable} -c \"import sys; sys.exit('no device found')\" {{file}}", "no device found")):
            clock = Clock(p.start - 100)
            with Recorder(p, command, clock=clock, sleep=clock.sleep) as r:
                pass
            self.assertIn(words, r.problem)
        self.assertIsNone(learn(27607, HERE))


if __name__ == "__main__":
    unittest.main()
