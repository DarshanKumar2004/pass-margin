import os
import random
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from math import radians
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    from pass_margin import fec
    from pass_margin.frames import CCSDS, crc, decode, heard_from, kiss, read_frames
    from pass_margin.recording import open_recording
    from pass_margin.refine import moved
    from simulate import simulate
except ImportError:
    np = None
from pass_margin import Orbit, Station, cli, loop, passes
from pass_margin.passes import Signal

ROOT = Path(__file__).resolve().parents[2]
REAL = ROOT / "test/recordings"
HERE = Station(30.22, -92.02)


def ax25(text, to="CQ", source="W5TEST"):
    address = b"".join(bytes(ord(c) << 1 for c in f"{a:<6}") + bytes([0x60 | last]) for a, last in ((to, 0), (source, 1)))
    return address + b"\x03\xf0" + text


def g3ruh(frames, flags=40):
    """The levels a 9600 baud AX.25 transmitter sends for these frames."""
    bits = []
    for data in frames:
        bits += [0, 1, 1, 1, 1, 1, 1, 0] * flags
        ones = 0
        for byte in data + crc(data).to_bytes(2, "little"):
            for i in range(8):
                bits.append(byte >> i & 1)
                ones = ones + 1 if bits[-1] else 0
                if ones == 5:
                    bits.append(0)
                    ones = 0
    bits += [0, 1, 1, 1, 1, 1, 1, 0] * flags
    sent = []
    for b in bits:
        sent.append(b ^ (sent[-12] if len(sent) >= 12 else 0) ^ (sent[-17] if len(sent) >= 17 else 0))
    level, out = 1, []
    for b in sent:
        level = level if b else -level
        out.append(level)
    return out


@unittest.skipIf(np is None, "numpy is not installed")
class Frames(unittest.TestCase):
    def test_real_recordings(self):
        for name, way, sizes, calls in ((ROOT / "samples/cape3.wav", "FSK 1200 AX5043", [200], None), (REAL / "ops_sat.wav", "FSK 9600 G3RUH", [110], ("DP0OPS", "DL0ESA")),
                                        (REAL / "swiatowid-ax25.wav", "AFSK 1200", [69, 71], ("SR6SAT-6", "APDST4-6")), (REAL / "ty_2.wav", "FSK 9600 AX100", [88, 168, 88], None),
                                        (REAL / "tw_1b.wav", "FSK 4800 AX100 RS", [207], None), (REAL / "picsat.wav", "BPSK 1200 G3RUH", [130], ("PICSAT-2", "PICSAT"))):
            with self.subTest(name.name):
                found = read_frames(name)
                self.assertEqual([len(f.data) for f in found], sizes)
                self.assertEqual({(f.way, f.calls) for f in found}, {(way, calls)})
        self.assertIn("CAPE-3 W5UL", read_frames(ROOT / "samples/cape3.wav")[0].text)

    def test_command(self):
        out = StringIO()
        with tempfile.TemporaryDirectory() as folder, redirect_stdout(out):
            self.assertEqual(cli.main(["read", str(REAL / "ops_sat.wav"), "--kiss", f"{folder}/out.kss"]), 0)
            saved = Path(folder, "out.kss").read_bytes()
        self.assertIn("DP0OPS to DL0ESA", out.getvalue())
        self.assertTrue(saved.startswith(b"\xc0\x00") and saved.endswith(b"\xc0"))

    def test_kiss_escapes(self):
        frame = mock.Mock(data=b"\x01\xc0\xdb\x02")
        self.assertEqual(kiss([frame]), b"\xc0\x00\x01\xdb\xdc\xdb\xdd\x02\xc0")

    def test_noise_holds_nothing(self):
        rng = np.random.default_rng(3)
        self.assertEqual(decode(rng.normal(size=48000 * 20), 48000), [])
        self.assertEqual(decode((rng.normal(size=48000 * 20) + 1j * rng.normal(size=48000 * 20)).astype(np.complex64), 48000), [])

    def test_a_pass_from_start_to_frames(self):
        given = next(o for o in Orbit.from_csv((ROOT / "orbits.csv").read_text()) if o.norad == 27607)
        true = moved(given, [radians(-1.5), 0, 0, 0])
        sent = [ax25(b"Hello from orbit, frame %d. \xc0\xdb" % i + bytes(range(60))) for i in range(4)]
        ours = Signal("Mine", 27607, 436.5, "gfsk", 1, 9600)
        p = next(q for q in passes(ours, given, HERE, start=given.epoch, hours=48) if q.elevation > 30)
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, PASS_MARGIN_DATA=folder):
            for rate in (48000, 192000):
                path = Path(folder, f"pass{rate}.wav")
                start = p.peak - 20
                simulate(path, true, HERE, start, 40, 436500000, rate=rate, offset=900, snr=62, kind="fsk", local=False, sent=g3ruh(sent))
                found = loop.read(p, path)
                self.assertEqual({f.data for f in found}, set(sent))
                self.assertGreater(len(found), 60)
                self.assertEqual({f.calls for f in found}, {("W5TEST", "CQ")})
                self.assertAlmostEqual(found[0].time, start, delta=1)
                self.assertTrue(path.with_suffix(".kss").exists())

    def test_looks_where_the_satellite_is(self):
        given = next(o for o in Orbit.from_csv((ROOT / "orbits.csv").read_text()) if o.norad == 27607)
        rec = mock.Mock(start=given.epoch, hz=436.5e6)
        self.assertAlmostEqual(heard_from(given, HERE, 436.6e6, rec)(0), 436.6e6 * (1 + given.look(HERE, given.epoch)[3]) - 436.5e6, places=3)


@unittest.skipIf(np is None, "numpy is not installed")
class Codes(unittest.TestCase):
    def test_reed_solomon(self):
        generator = [1]
        for j in range(32):
            root, longer = fec._EXP[(112 + j) * 11 % 255], generator + [0]
            for i, v in enumerate(generator):
                longer[i + 1] ^= fec._mul(v, root)
            generator = longer
        rnd = random.Random(1)
        for wrong in list(range(17)) + [17, 20, 32]:
            data = bytes(rnd.randrange(256) for _ in range(rnd.randint(1, 223)))
            rest = list(data) + [0] * 32
            for i in range(len(data)):
                q = rest[i]
                for k, v in enumerate(generator):
                    rest[i + k] ^= fec._mul(v, q)
            block = bytearray(data + bytes(rest[-32:]))
            for i in rnd.sample(range(len(block)), wrong):
                block[i] ^= rnd.randint(1, 255)
            self.assertEqual(fec.reed_solomon(bytes(block)), (data, wrong) if wrong <= 16 else None)

    def test_golay_and_scrambler(self):
        for data in (0, 5, 0x5FF, 0xFFF):
            word = int(fec._CODES[data])
            self.assertEqual(fec.golay(word ^ 0x800401), data)
        self.assertEqual(min(bin(int(c)).count("1") for c in fec._CODES[1:]), 8)
        self.assertEqual(CCSDS[:4].tobytes().hex(), "ff480ec0")  # as printed in CCSDS 131.0-B

    def test_viterbi(self):
        rng = np.random.default_rng(1)
        bits = np.concatenate([rng.integers(0, 2, 200), np.zeros(4, int)])
        state, sent = 0, []
        for b in bits:
            state = (state << 1 | int(b)) & 31
            sent += [bin(state & 0o31).count("1") & 1, bin(state & 0o27).count("1") & 1]
        sent = np.array(sent)
        sent[::29] ^= 1
        self.assertEqual(list(fec.viterbi(sent)), list(bits))


if __name__ == "__main__":
    unittest.main()
