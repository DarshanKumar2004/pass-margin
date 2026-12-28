import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

from pass_margin import cli, read_fields, readings, structs
from pass_margin.fields import LayoutError, crc32c, scale, values

try:
    from pass_margin.frames import Frame, kiss
except ImportError:
    kiss = None
ROOT = Path(__file__).resolve().parents[2]


def load(name):
    return json.loads((ROOT / "test" / name).read_text(encoding="utf-8"))


class Fields(unittest.TestCase):
    def test_random_structs_as_gcc_reads_them(self):
        for c in load("structs.json"):
            t = structs(c["header"])[-1]
            self.assertEqual(t.size, c["size"], c["header"])
            found = {f.name: f.raw for f in values(t, bytes.fromhex(c["data"]), c["big"])}
            for name, want in c["fields"]:
                if "nan" in want or "inf" in want:
                    self.assertFalse(abs(found[name]) < float("inf"))
                elif "x" in want:
                    self.assertAlmostEqual(found[name] / (float.fromhex(want) or 1), 1 if float.fromhex(want) else 0, 6, c["header"])
                else:
                    self.assertEqual(found[name], int(want), c["header"])

    def test_real_satellites(self):
        for c in load("readings.json"):
            r = read_fields(c["header"], [bytes.fromhex(f) for f in c["frames"]], **c["options"])
            self.assertEqual((r.order, r.sure, r.note, r.missed), (c["order"], c["sure"], c["note"], c["missed"]), c["name"])
            self.assertEqual([dict(struct=x.struct, start=x.start, left=x.left, fields=[[f.name, str(f)] for f in x.fields]) for x in r.rows], c["rows"], c["name"])

    def test_scales(self):
        for text, k, add, unit in (("// mV", 1, 0, "mV"), ("/**< 0.1 degC */", 0.1, 0, "°C"), ("// / 20 + 3 V", 0.05, 3, "V"), ("// 3.3 V", 1, 0, ""), ("// 5V bus current", 1, 0, "")):
            s = scale(text)
            self.assertEqual((s.k, s.add, s.unit, s.must), (k, add, unit, None), text)

    def test_what_is_wrong_is_said(self):
        for text, why in (("struct a { foo_t x; };", "foo_t is not defined"), ("", "no struct"), ("struct a { int *p; };", "pointer"), ("struct a { int x", "ends in the middle"), ("struct a { uint8_t x[1/0]; };", "cannot work out")):
            with self.assertRaisesRegex(LayoutError, why):
                structs(text)

    def test_checksum(self):
        self.assertEqual(crc32c(b"123456789"), 0xE3069283)

    @unittest.skipIf(kiss is None, "numpy is not installed")
    def test_command_and_station(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, PASS_MARGIN_DATA=folder):
            out, header, table = StringIO(), str(ROOT / "samples/gomx3.h"), Path(folder) / "out.csv"
            with redirect_stdout(out), redirect_stderr(StringIO()):
                self.assertEqual(cli.main(["read", str(ROOT / "samples/gomx3.wav"), "--struct", header, "--csv", str(table), "--kiss", folder + "/a.kss"]), 0)
                self.assertEqual(cli.main(["read", folder + "/a.kss", "--struct", header]), 0)
                self.assertEqual(cli.main(["layout", "40949", header]), 0)
                self.assertEqual(cli.main(["layout", "40949", str(table)]), 1)      # not a header, so the one before stays
            self.assertEqual(out.getvalue().count("15152 mV"), 2)
            self.assertIn("power.battery_voltage,15152,mV,", table.read_text(encoding="utf-8"))
            from pass_margin.frames import read_frames
            frames = read_frames(ROOT / "samples/gomx3.wav")
            for f in frames:
                f.time = 1462701740.5
            for _ in range(2):
                found, path = readings(40949, frames)
            lines = path.read_text(encoding="utf-8").splitlines()
            self.assertEqual((len(lines), lines[0][:11]), (1 + 2 * len(found.rows[0].fields), "time,struct"))
            self.assertTrue(lines[1].startswith("2016-05-08T10:02:20.500Z,gomx3_beacon_t,kind,0"))


if __name__ == "__main__":
    unittest.main()
