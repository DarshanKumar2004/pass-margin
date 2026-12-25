import json
import shutil
import subprocess
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    from pass_margin.identify import identify
    from pass_margin.recording import from_name, open_recording
    from simulate import simulate
except ImportError:
    np = None
from pass_margin import Orbit, Station, cli

ROOT = Path(__file__).resolve().parents[2]
CSV = (ROOT / "orbits.csv").read_text()
HERE = Station(30.22, -92.02)


@unittest.skipIf(np is None, "numpy is not installed")
class Identify(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.orbits = Orbit.from_csv(CSV)
        cls.epoch = max(o.epoch for o in cls.orbits)
        cls.folder = Path(tempfile.mkdtemp())
        cls.orbit = next(o for o in cls.orbits if o.norad == 27607)
        t = cls.epoch
        while cls.orbit.look(HERE, t)[1] < 25:
            t += 20
        cls.start = float(int(t - 180))
        cls.path = cls.folder / "pass.wav"
        simulate(cls.path, cls.orbit, HERE, cls.start, 420, 436.795e6, offset=1500, snr=28)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.folder)

    def test_names_the_satellite(self):
        r = identify(self.path, HERE, self.orbits)
        self.assertEqual((r.verdict, r.best.norad), ("clear", 27607))
        self.assertAlmostEqual(r.best.offset, 1500, delta=30)
        self.assertLess(abs(r.best.late), 1)

    def test_noise_names_nothing(self):
        path = self.folder / "noise.wav"
        simulate(path, self.orbit, HERE, self.start, 200, 436.795e6, snr=-30, local=False)
        r = identify(path, HERE, self.orbits)
        self.assertEqual(r.verdict, "none")
        self.assertIsNone(r.best)

    def test_a_drift_on_the_ground_is_not_a_satellite(self):
        class Drifter:
            def look(self, station, t, start=self.start):
                return 0, 0, 0, (900 - 1800 * (t - start) / 420 + 250 * np.sin((t - start) / 40)) / 436.795e6
        path = self.folder / "drift.wav"
        simulate(path, Drifter(), HERE, self.start, 420, 436.795e6, snr=35)
        self.assertIn(identify(path, HERE, self.orbits).verdict, ("weak", "none"))

    def test_finds_the_time_zone(self):
        local = time.strftime("%Y%m%d_%H%M%S", time.gmtime(self.start - 6 * 3600))
        path = self.folder / f"baseband_436795000Hz_{local}.wav"
        simulate(path, self.orbit, HERE, self.start, 420, 436.795e6, snr=28, stamp=False)
        r = identify(path, HERE, self.orbits, zones=(0, -6))
        self.assertEqual((r.best.norad, r.start), (27607, self.start))

    def test_old_orbits_are_refused(self):
        with self.assertRaisesRegex(ValueError, "60 days away"):
            identify(self.path, HERE, [o for o in self.orbits if o.norad == 27607], start=self.orbit.epoch + 60 * 86400)

    def test_command(self):
        saved = self.folder / "day.csv"
        saved.write_text(CSV)
        out = StringIO()
        with mock.patch.object(Station, "here", return_value=HERE), redirect_stdout(out), redirect_stderr(StringIO()):
            self.assertEqual(cli.main(["identify", str(self.path), "--orbits", str(saved)]), 0)
        self.assertIn("This is SAUDISAT 1C (SO-50).", out.getvalue())

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_same_as_javascript(self):
        script = f"""
import {{ readFileSync }} from 'node:fs';
import {{ identify, openRecording, readOrbits }} from {json.dumps((ROOT / 'src/index.js').as_uri())};
const file = new Blob([readFileSync({json.dumps(str(self.path))})]); file.name = 'pass.wav';
const r = await identify(await openRecording(file), {{ lat: 30.22, lon: -92.02, height: 0 }}, readOrbits(readFileSync({json.dumps(str(ROOT / 'orbits.csv'))}, 'utf8')));
console.log(JSON.stringify([r.verdict, r.strength, r.matches[0].norad, r.matches[0].offset, r.matches[0].late, r.tried]));"""
        out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True).stdout
        verdict, strength, norad, offset, late, tried = json.loads(out)
        r = identify(self.path, HERE, self.orbits)
        self.assertEqual((verdict, norad, late, tried), (r.verdict, r.best.norad, r.best.late, r.tried))
        self.assertAlmostEqual(strength / r.strength, 1, delta=0.01)
        self.assertAlmostEqual(offset, r.best.offset, delta=5)


@unittest.skipIf(np is None, "numpy is not installed")
class Names(unittest.TestCase):
    def test_file_names(self):
        t = 1798171815.0  # 2026-12-25 04:10:15 UTC
        for name, zone, hz in (("SDRSharp_20261225_041015Z_437500000Hz_IQ.wav", "utc", 437.5e6), ("baseband_437500000Hz_04-10-15_25-12-2026.wav", "unknown", 437.5e6),
                               ("gqrx_20261225_041015_437500000_48000_fc.raw", "utc", 437.5e6), ("HDSDR_20261225_041015Z_437500kHz_RF.wav", "utc", 437.5e6),
                               ("2026-12-25T04-10-15 437.5 MHz.wav", "unknown", 437.5e6), ("pass.wav", "unknown", None)):
            with self.subTest(name):
                self.assertEqual(from_name(name), (None if name == "pass.wav" else t, hz, zone))

    def test_raw_samples(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "gqrx_20261225_041015_437500000_48000_fc.raw"
            np.array([0.5, -0.25, 0, 1], np.float32).tofile(path)
            rec = open_recording(path)
            self.assertEqual((rec.rate, rec.count, rec.read(0, 2).tolist()), (48000, 2, [0.5 - 0.25j, 1j]))


if __name__ == "__main__":
    unittest.main()
