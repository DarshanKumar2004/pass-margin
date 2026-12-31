import contextlib
import ctypes
import io
import json
import math
import random
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from pass_margin.cli import main
from pass_margin.onboard import HEADER, onboard

ROOT = Path(__file__).parents[2]
STRUCT = """
typedef enum { SAFE, NOMINAL } mode_e;
typedef struct __attribute__((packed)) {
    uint8_t kind;              // = 1
    uint32_t unix_time;
    uint16_t battery_voltage;  // mV
    int16_t temp[2];           // 0.1 degC
    int16_t current;           // mA
    mode_e mode;
    uint8_t heater : 1, level : 7;
    char call[6];
    uint32_t uptime;
} beacon_t;
"""
MAIN = """
#include <stdint.h>
#include "beacon.h"
#include "beacon_watch.h"
static watch_t w;
int size(void) { return (int)sizeof w; }
void flip(int bit) { ((uint8_t *)&w)[bit / 8] ^= (uint8_t)(1 << bit % 8); }
int repaired(void) { return (int)w.repaired; }
int step(const beacon_t *b, int *kind, float *reads, float *should) {
    watch_event_t e;
    int wrong = beacon_watch(&w, b, &e);
    *kind = e.kind; *reads = e.reads; *should = e.should;
    return wrong ? e.field : -1;
}
"""


class Beacon(ctypes.LittleEndianStructure):
    _pack_ = 1
    _fields_ = [("kind", ctypes.c_uint8), ("unix_time", ctypes.c_uint32), ("battery_voltage", ctypes.c_uint16), ("temp", ctypes.c_int16 * 2),
                ("current", ctypes.c_int16), ("mode", ctypes.c_uint8), ("level", ctypes.c_uint8), ("call", ctypes.c_char * 6), ("uptime", ctypes.c_uint32)]


class OnBoard(unittest.TestCase):
    def test_header_is_the_same_file(self):
        self.assertEqual(HEADER.read_bytes(), (ROOT / "onboard" / "watch.h").read_bytes())

    def test_same_as_javascript(self):
        for case in json.loads((ROOT / "test" / "onboard.json").read_text()):
            code = onboard(case["header"], "beacon.h")
            self.assertEqual([code.file, code.source, code.fields, code.left_out, code.memory], [case[k] for k in ("file", "source", "fields", "leftOut", "memory")])

    def test_choice_of_readings(self):
        code = onboard(STRUCT)
        self.assertEqual(code.fields, ["battery_voltage", "temp[0]", "temp[1]", "current", "level", "uptime"])
        self.assertEqual(set(code.left_out), {"kind", "unix_time", "mode", "heater", "call"})
        self.assertEqual(onboard(STRUCT, only=["temp", "current"]).fields, ["temp[0]", "temp[1]", "current"])
        self.assertEqual(onboard((ROOT / "samples" / "gomx3.h").read_text(), only=["power", "radio.*temp"]).fields[-2:], ["radio.board_temp", "radio.amplifier_temp"])
        with self.assertRaises(ValueError):
            onboard(STRUCT, only=["current"])

    def test_app_for_cfs(self):
        bird = ROOT / "onboard" / "cfs-trial" / "bird" / "fsw"
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()):
            for mid in ("BIRD_EPS_HK_TLM_MID", "BIRD_TEMP_HK_TLM_MID", "BIRD_EPS_HK_TLM_MID"):   # the third time replaces the first
                self.assertEqual(main(["onboard", str(bird / "bird_msg.h"), str(bird / "bird_msgids.h"), "--cfs", mid, "--folder", folder]), 0)
            app = Path(folder) / "fault_watch"
            table = (app / "fsw" / "tables" / "fault_watch_tbl.c").read_text()
            rows = [r.strip() for r in table.splitlines() if r.startswith("    FAULT_WATCH_ROW(")]
            self.assertEqual(len(rows), 9)
            self.assertEqual(rows[0], 'FAULT_WATCH_ROW(BIRD_TEMP_HK_TLM_MID, BIRD_TempHkTlm_t, Payload.Board, INT, "BIRD_TEMP.Board"),')
            self.assertIn('Payload.Bus3V3, FLOAT, "BIRD_EPS.Bus3V3"', rows[-1])
            self.assertNotIn("CommandCounter", table)
            self.assertNotIn("FAULT_WATCH_EMPTY", table)
            self.assertEqual(table.count('#include "bird_msg.h"'), 1)
            self.assertIn("FAULT_WATCH_MAX_READINGS 9 ", (app / "fsw" / "inc" / "fault_watch_cfg.h").read_text())
            self.assertIn("set(PACKET_APPS bird)", (app / "CMakeLists.txt").read_text())
            self.assertEqual((app / "fsw" / "src" / "watch.h").read_bytes(), HEADER.read_bytes())

    @unittest.skipUnless(shutil.which("gcc"), "needs gcc")
    def test_runs_and_finds_the_sensor(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            (folder / "beacon.h").write_text("#pragma once\n#include <stdint.h>\n" + STRUCT)
            (folder / "main.c").write_text(MAIN)
            with contextlib.redirect_stdout(io.StringIO()) as said:
                self.assertEqual(main(["onboard", str(folder / "beacon.h")]), 0)
            self.assertIn("Watches 6", said.getvalue())
            subprocess.run(["gcc", "-std=c99", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", "-fshort-enums", "-DWATCH_LEARN=1500u", str(folder / "main.c"), "-o", str(folder / "w.so"), "-lm"], check=True)
            for fault, kind in ((None, 0), ("offset", 1), ("stuck", 3)):
                shutil.copy(folder / "w.so", folder / f"{fault}.so")     # each has its own memory
                lib = ctypes.CDLL(str(folder / f"{fault}.so"))
                self.assertEqual(lib.size(), onboard(STRUCT).memory)
                r, b = random.Random(5), Beacon(kind=1)
                k, reads, should, found = ctypes.c_int(), ctypes.c_float(), ctypes.c_float(), []
                for i in range(5000):
                    warm, sun = math.sin(i / 15), math.sin(i / 15 + .8) > 0
                    b.uptime = b.unix_time = i * 60
                    b.temp[0], b.temp[1] = round(80 + 90 * warm + r.gauss(0, 4)), round(60 + 85 * warm + r.gauss(0, 4))
                    b.current, b.battery_voltage, b.level = round(500 * sun - 200 + r.gauss(0, 8)), round(7600 + 200 * sun + 20 * warm + r.gauss(0, 9)), 60 + round(10 * warm + r.gauss(0, 1))
                    if i >= 4000:
                        if fault == "offset":
                            b.temp[0] += 60
                        if fault == "stuck":
                            b.temp[1] = 60
                    if i % 400 == 399:
                        lib.flip(r.randrange(8 * (lib.size() - 12)))
                    if lib.step(ctypes.byref(b), ctypes.byref(k), ctypes.byref(reads), ctypes.byref(should)) >= 0:
                        found.append((i, k.value, reads.value - should.value))
                self.assertEqual(lib.repaired(), 12)
                if fault is None:
                    self.assertEqual(found, [])
                    continue
                self.assertGreaterEqual(found[0][0], 4000)
                self.assertLess(found[0][0], 4100)
                self.assertIn(kind, {f[1] for f in found})
                if fault == "offset":
                    self.assertAlmostEqual(found[-1][2], 60, delta=12)


if __name__ == "__main__":
    unittest.main()
