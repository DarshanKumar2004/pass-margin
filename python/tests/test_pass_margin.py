import json
import os
import socketserver
import tempfile
import threading
import unittest
import urllib.error
from datetime import timezone
from pathlib import Path
from unittest import mock

from pass_margin import Orbit, Radio, Rotator, HamlibError, Signal, Station, gps, known, orbits, passes, signal, signals, track, upcoming
from pass_margin.link import budget
from pass_margin import cli, orbit as orbit_module

HERE = Path(__file__).parent
REFERENCE = json.loads((HERE / "reference.json").read_text())


def csv(*omms):
    keys = list(omms[0])
    return "\r\n".join([",".join(keys)] + [",".join(str(o[k]) for k in keys) for o in omms]) + "\r\n"


def load(case):
    sat, st = case["setup"]["satellite"], case["setup"]["station"]
    mode = sat["mode"]
    s = Signal("test", 1, sat["hz"] / 1e6, mode["type"], sat["watts"], mode.get("baud"), sat["polarization"], mode.get("sf", 10), mode.get("bw", 125000))
    pre = st["preamp"]
    station = Station(st["lat"], st["lon"], st["height"], st["antenna"], st["place"], st["cableLoss"], st["receiverNf"], st["otherLoss"],
                      st["minElevation"], (pre["gain"], pre["nf"]) if pre else None, st["tracksDoppler"])
    return s, Orbit.from_csv(csv(case["omm"]))[0], station


class Server(socketserver.ThreadingTCPServer):
    """Stands in for rotctld, rigctld or gpsd."""
    allow_reuse_address = daemon_threads = True

    def __init__(self, answer, hello=b""):
        self.got = []
        outer = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                self.wfile.write(hello)
                for line in self.rfile:
                    outer.got.append(line.decode().strip())
                    self.wfile.write(answer(line.decode().strip()))
        super().__init__(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.address = f"127.0.0.1:{self.server_address[1]}"


ok = lambda line: b"RPRT 0\n"


class Isolated(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        patch = mock.patch.dict(os.environ, PASS_MARGIN_CACHE=str(self.folder / "cache"), PASS_MARGIN_STATION=str(self.folder / "station.json"), PASS_MARGIN_DATA=str(self.folder / "data"))
        patch.start()
        self.addCleanup(patch.stop)


class SameAsJavaScript(unittest.TestCase):
    def test_passes_and_margins(self):
        count = 0
        for case in REFERENCE:
            s, o, station = load(case)
            found = passes(s, o, station, case["start"], 24)
            self.assertEqual(len(found), len(case["passes"]))
            for p, want in zip(found, case["passes"]):
                count += 1
                self.assertAlmostEqual(p.start, want["rise"], delta=0.2)
                self.assertAlmostEqual(p.end, want["set"], delta=0.2)
                self.assertAlmostEqual(p.elevation, want["elevation"], delta=0.01)
                self.assertAlmostEqual(p.heard, want["heard"], delta=0.5)
                self.assertAlmostEqual(p.best, want["best"], delta=0.01)
                at, js = p.at(want["sample"]["time"]), want["sample"]
                self.assertAlmostEqual((at.azimuth - js["azimuth"] + 180) % 360, 180, delta=0.01)
                self.assertAlmostEqual(at.elevation, js["elevation"], delta=0.01)
                self.assertAlmostEqual(at.km, js["km"], delta=0.1)
                self.assertAlmostEqual(at.shift, js["shift"], delta=1)
                self.assertAlmostEqual(at.margin, js["margin"], delta=0.01)
        self.assertGreater(count, 20)

    def test_the_packaged_signal_list_is_the_shared_one(self):
        self.assertEqual((HERE / "../../satellites.json").read_text(), (HERE / "../pass_margin/satellites.json").read_text())


class Loading(Isolated):
    def test_one_download_then_the_kept_copy(self):
        text = csv(REFERENCE[0]["omm"])
        reply = mock.MagicMock()
        reply.__enter__.return_value.read.return_value = text.encode()
        with mock.patch("urllib.request.urlopen", return_value=reply) as get:
            orbit_module.fetch("CATNR=25544")
            orbit_module.fetch("CATNR=25544")
            self.assertEqual(get.call_count, 1)
        kept = next((self.folder / "cache").glob("*.csv"))
        os.utime(kept, (0, 0))
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("down")) as get:
            self.assertEqual(orbit_module.fetch("CATNR=25544"), kept.read_text())  # old copy when offline
            orbit_module.fetch("CATNR=25544")
            self.assertEqual(get.call_count, 1)  # and no second try soon after an error
            with self.assertRaises(ConnectionError):
                orbit_module.fetch("CATNR=1")

    def test_a_changed_digit_in_a_two_line_element_set(self):
        one = "1 25544U 98067A   08264.51782528 -.00002182  00000-0 -11606-4 0  2927"
        two = "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537"
        self.assertEqual(Orbit.from_tle(one, two).norad, 25544)
        with self.assertRaises(ValueError):
            Orbit.from_tle(one, two.replace("51.6416", "51.6417"))

    def test_every_packaged_signal_can_be_budgeted(self):
        _, o, station = load(REFERENCE[0])
        for s in signals():
            self.assertTrue(passes(s, o, station, REFERENCE[0]["start"], 24))
        self.assertEqual(signal("SO-50").norad, 27607)
        for bad in ("nothing", "99999999"):
            with self.assertRaises(LookupError):
                signal(bad)

    def test_signals_from_satnogs(self):
        _, o, station = load(REFERENCE[0])
        self.assertEqual({s.mhz for s in known(43017)}, {145.96})
        self.assertEqual(signal("43017").mode, "fm")
        self.assertEqual((HERE / "../../radios.json").read_text(), (HERE / "../pass_margin/radios.json").read_text())
        for n in json.loads((HERE / "../../radios.json").read_text())["signals"]:
            for s in known(n):
                budget(1000, 45, 0, s, station)


class Stations(Isolated):
    def test_saved_station_comes_back(self):
        a = Station(30.2, -92.0, antenna="yagi7", preamp=(20, 1))
        a.save()
        self.assertEqual(Station.here(), a)

    def test_position_from_gpsd(self):
        fix = b'{"class":"TPV","mode":1}\n{"class":"TPV","mode":3,"lat":30.5,"lon":-91.9,"altHAE":12.0}\n'
        server = Server(lambda line: fix, b'{"class":"VERSION"}\n')
        self.addCleanup(server.server_close)
        self.assertEqual(gps(port=server.server_address[1]), {"lat": 30.5, "lon": -91.9, "height": 12.0})

    def test_no_station_and_no_gps(self):
        with mock.patch("pass_margin.station.gps", return_value=None), self.assertRaises(LookupError):
            Station.here()

    def test_bad_values(self):
        for bad in ({"lat": 91, "lon": 0}, {"lat": 0, "lon": 0, "antenna": "dish"}, {"lat": 0, "lon": 0, "place": "moon"}):
            with self.assertRaises(ValueError):
                Station(**bad)


class Tracking(Isolated):
    def setUp(self):
        super().setUp()
        s, o, station = load(REFERENCE[0])
        self.found = passes(s, o, station, REFERENCE[0]["start"], 24)
        self.now = 0.0

    def follow(self, p, begin, **kw):
        self.now = begin
        self.slept = []

        def sleep(n):
            self.slept.append(n)
            self.now += n
        track(p, clock=lambda: self.now, sleep=sleep, **kw)

    def test_points_and_tunes_through_a_pass_then_stops(self):
        p = max(self.found, key=lambda q: q.elevation)
        rot, rig = Server(ok), Server(ok)
        self.addCleanup(rot.server_close)
        self.addCleanup(rig.server_close)
        rotator, radio = Rotator(rot.address, (0, 450)), Radio(rig.address)
        self.addCleanup(rotator.close)
        self.addCleanup(radio.close)
        self.follow(p, p.start - 300, rotator=rotator, radio=radio)
        self.assertGreaterEqual(self.now, p.end)
        self.assertEqual(rot.got[-1], "S")
        points = [tuple(map(float, c.split()[1:])) for c in rot.got[:-1]]
        self.assertAlmostEqual(max(e for _, e in points), p.elevation, delta=1)
        self.assertTrue(all(0 <= a <= 450 for a, _ in points))
        tuned = [int(c.split()[1]) for c in rig.got]
        self.assertGreater(tuned[0], p.signal.hz)   # coming toward the station
        self.assertLess(tuned[-1], p.signal.hz)     # going away
        self.assertAlmostEqual(tuned[0], p.signal.hz + p.samples[0].shift, delta=1)
        self.assertEqual(tuned, sorted(tuned, reverse=True))

    def test_joining_partway_starts_at_the_present(self):
        p = self.found[0]
        seen = []
        self.follow(p, p.peak, on_update=seen.append)
        self.assertAlmostEqual(seen[0].time, p.peak, delta=1.01)

    def test_north_crossing(self):
        rot = Server(ok)
        self.addCleanup(rot.server_close)
        wide, plain, half = Rotator(rot.address, (0, 450)), Rotator(rot.address), Rotator(rot.address, (-180, 180))
        for r in (wide, plain, half):
            self.addCleanup(r.close)
        self.assertEqual(wide.plan([340, 350, 0, 10]), [340, 350, 360, 370])
        self.assertEqual(plain.plan([340, 350, 0, 10]), [340, 350, 0, 10])
        self.assertEqual(half.plan([340, 350, 0, 10]), [-20, -10, 0, 10])
        self.assertEqual(half.plan([170, 190]), [170, -170])

    def test_an_error_from_hamlib_still_stops_the_rotator(self):
        rot = Server(lambda line: b"RPRT -1\n" if line.startswith("P") else b"RPRT 0\n")
        self.addCleanup(rot.server_close)
        rotator = Rotator(rot.address)
        self.addCleanup(rotator.close)
        with self.assertRaises(HamlibError):
            self.follow(self.found[0], self.found[0].start, rotator=rotator)
        self.assertEqual(rot.got[-1], "S")


class Everything(Isolated):
    def test_upcoming_is_sorted_and_the_command_prints_it(self):
        Station(30.2241, -92.0198).save()
        o = Orbit.from_csv(csv(REFERENCE[0]["omm"]))[0]
        with mock.patch("pass_margin.passes.orbits", lambda numbers: {n: o for n in numbers}):
            found = upcoming(start=REFERENCE[0]["start"])
            self.assertEqual([p.start for p in found], sorted(p.start for p in found))
            self.assertTrue(all(p.heard >= 30 for p in found))
            self.assertIs(found[0].rise.tzinfo, timezone.utc)
            with mock.patch("builtins.print") as out:
                self.assertEqual(cli.main(["next", "iss-voice", "--hours", "24"]), 0)
            self.assertIn("Rises", out.call_args_list[0].args[0])

    def test_several_satellites_use_one_download(self):
        a, b = dict(REFERENCE[0]["omm"], NORAD_CAT_ID=25544), dict(REFERENCE[0]["omm"], NORAD_CAT_ID=27607)
        with mock.patch("pass_margin.orbit.fetch", return_value=csv(a, b)) as get:
            self.assertEqual(set(orbits([25544, 27607])), {25544, 27607})
            get.assert_called_once_with("GROUP=amateur")

    def test_one_missing_satellite_does_not_hide_the_rest(self):
        def fetch(query):
            if query == "GROUP=amateur":
                return csv(REFERENCE[0]["omm"])
            raise LookupError("gone")
        with mock.patch("pass_margin.orbit.fetch", fetch):
            with self.assertWarns(UserWarning):
                self.assertEqual(set(orbits([25544, 1])), {25544})
            with self.assertWarns(UserWarning), self.assertRaises(LookupError):
                orbits([1])


if __name__ == "__main__":
    unittest.main()
