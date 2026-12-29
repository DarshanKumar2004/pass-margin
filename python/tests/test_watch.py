import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from pass_margin import check, watch
from pass_margin.cli import main
from pass_margin.watch import table

ROOT = Path(__file__).parents[2]
SAMPLE = ROOT / "samples" / "health.csv"


class Watch(unittest.TestCase):
    def test_same_as_the_page(self):
        for c in json.loads((ROOT / "test" / "watch.json").read_text()):
            r = watch(c["text"] or SAMPLE.read_text(), healthy=c["healthy"])
            self.assertEqual([str(f).split("  ", 1)[1] for f in r.findings], [f["said"] for f in c["findings"]])

    def test_tables(self):
        fields, units = table("time,struct,field,value,unit\n5,a,t,1,V\n5,b,t,2,A")
        self.assertEqual(fields, {"t": [(5, 1)], "b.t": [(5, 2)]})
        self.assertEqual(units, {"t": "V", "b.t": "A"})
        with self.assertRaises(ValueError):
            table("a,b\n1,2")

    def test_command_and_kept_readings(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, PASS_MARGIN_DATA=folder):
            (Path(folder) / "readings").mkdir()
            (Path(folder) / "readings" / "99999.csv").write_text(SAMPLE.read_text())
            self.assertEqual({f.field for f in check(99999).now}, {"panel_temp[2]"})
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(main(["check", "99999"]), 0)
                self.assertEqual(main(["check", str(SAMPLE), "--healthy", "2025-07-10", "--json"]), 0)
            self.assertIn("panel_temp[2] has stood still at -1.5, for 4 passes, still", out.getvalue())
            self.assertIn('"field": "battery_temp"', out.getvalue())
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertNotEqual(main(["check", "12345"]), 0)


if __name__ == "__main__":
    unittest.main()
