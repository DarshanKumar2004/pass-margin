"""Corrects a satellite's orbit from recordings of its passes.

After a launch the published orbit can be minutes out, or belong to the object next door. A satellite's Doppler says when
it came closest and how fast it went by, which is enough to move the orbit onto what was heard. One pass fixes when the
satellite comes by. Passes hours apart also fix how long it takes to go around, which keeps the orbit good for days.
"""
from dataclasses import dataclass, field
from math import pi, radians
from pathlib import Path
from typing import List

import numpy as np
from sgp4.api import Satrec, WGS72
from sgp4.exporter import export_tle

from .identify import DRIFT, WEAK, Matcher, curve, spectrum
from .orbit import Orbit
from .recording import Recording, open_recording

LOOSE = np.array([radians(25), 0.02 * 2 * pi / 1440, radians(1.0), radians(0.1)])  # how far out the orbit may be: along the track, turns per day, plane, tilt
GOOD = 40        # Hz. Good enough for the widest signals
FLOOR = 4.0      # Hz. No measurement is trusted more than this


@dataclass
class Heard:
    """One recording, and how it fits."""
    recording: Recording = field(repr=False)
    used: bool
    strength: float         # how far the signal stands out, as in identify
    late: float = 0.0       # seconds behind the orbit that was given
    hz: float = 0.0         # the frequency it transmits on
    miss: float = 0.0       # typical distance from the corrected orbit's Doppler, Hz
    why: str = ""           # when it was not used


@dataclass
class Refined:
    orbit: Orbit
    given: Orbit = field(repr=False)
    heard: List[Heard]
    covariance: np.ndarray = field(repr=False)

    @property
    def ok(self):
        return any(h.used for h in self.heard)

    def late(self, t):
        """Seconds the satellite runs behind the orbit that was given, at a Unix time."""
        a, b = self.given.sat, self.orbit.sat
        turn = (b.mo - a.mo + pi) % (2 * pi) - pi + (b.no_kozai - a.no_kozai) * (t - self.given.epoch) / 60
        return -turn / a.no_kozai * 60

    def unsure(self, t):
        """How many seconds the corrected orbit may be out along its track at a Unix time, one standard deviation.

        It counts at least one second for what is not fitted, such as the orbit's shape and changes in drag.
        """
        g = np.array([1, (t - self.given.epoch) / 60, 0, 0])
        return float(np.hypot(1.0, np.sqrt(g @ self.covariance @ g) / self.orbit.sat.no_kozai * 60))

    def tle(self):
        """The corrected orbit as a two-line element set with a name line."""
        return "\n".join((self.orbit.name, *export_tle(self.orbit.sat)))


def moved(orbit, change):
    """The orbit with its mean anomaly, mean motion (rad per minute), ascending node and inclination changed."""
    s, n = orbit.sat, Satrec()
    whole = s.jdsatepoch - 2433281.5 + s.jdsatepochF
    n.sgp4init(WGS72, "i", s.satnum, whole, s.bstar, s.ndot, s.nddot, s.ecco, s.argpo, min(pi, max(0.0, s.inclo + change[3])),
               (s.mo + change[0]) % (2 * pi), s.no_kozai + change[1], (s.nodeo + change[2]) % (2 * pi))
    n.classification, n.intldesg, n.elnum, n.revnum = s.classification, s.intldesg, s.elnum, s.revnum
    return Orbit(orbit.name, n)


def _drift(orbit, station, rec, times):
    d, _ = curve(orbit, station, times)
    return None if d is None else d * rec.hz


def _shifts(matcher, drift, parts, still):
    """How far the signal sits from the drift in each part of the recording: times, and Hz.

    still takes out what stays on one frequency first. That helps when a wide local station is in the way. Otherwise it
    is better left alone, because it also takes some of a wide signal with it and pulls the answer toward the drift given.
    """
    sp = matcher.sp
    turn = np.exp(2j * np.pi * (drift - drift.mean())[:, None] / sp.step / matcher.columns * matcher.k[None, :].astype(np.float32)).astype(np.complex64)
    if still:
        moving, room = matcher._solve(drift)
        shape = moving / (room + 0.05 * matcher.rows)
        flat = turn * (matcher.fourier - (matcher.sum - np.conj(turn).sum(axis=0) * shape) / matcher.rows)
    else:
        flat = turn * matcher.fourier
        shape = flat.mean(axis=0)
    reach = min(matcher.columns // 2 - 2, max(3, int(1500 / sp.step)))
    at, off = [], []
    for part in np.array_split(np.arange(matcher.rows), parts):
        if len(part) < 2:
            continue
        own = flat[part].sum(axis=0)
        others = shape - own / matcher.rows
        line = np.fft.irfft(np.concatenate([[0], own * np.conj(others)]), matcher.columns)
        line = np.concatenate([line[-reach:], line[:reach + 1]])
        noise = np.sqrt(len(part) * (np.abs(others) ** 2).sum() * 2) / matcher.columns
        i = int(line.argmax())
        if line[i] < 5 * noise or not 0 < i < len(line) - 1:
            continue
        bend = line[i - 1] - 2 * line[i] + line[i + 1]
        at.append(sp.times[part].mean())
        off.append((i - reach + (0.5 * (line[i - 1] - line[i + 1]) / bend if bend else 0)) * sp.step)
    return np.array(at), np.array(off)


class _Pass:
    def __init__(self, rec, station):
        self.rec, self.station = rec, station
        self.coarse = Matcher(spectrum(rec, rec.start, max(60.0, rec.rate / 4096), max(1.0, rec.seconds / 600)))
        self.parts = int(min(40, max(8, rec.seconds / 15)))
        self.matcher, self.still = None, False

    def score(self, orbit):
        d = _drift(orbit, self.station, self.rec, self.coarse.sp.times)
        return 0.0 if d is None else self.coarse.score(d)

    def look_closely(self, orbit):
        d = _drift(orbit, self.station, self.rec, self.coarse.sp.times)
        _, center = self.coarse.signal(d)
        span = min(2 * DRIFT * self.rec.hz, 0.9 * self.rec.rate)
        self.matcher = Matcher(spectrum(self.rec, self.rec.start, 25.0, max(0.5, self.rec.seconds / 900), center - span, center + span))

    def allowed(self, orbit):
        """How far in Hz a signal this wide may stray and still be this satellite. A thin line shows its drift far more exactly."""
        shape, _ = self.matcher.signal(_drift(orbit, self.station, self.rec, self.matcher.sp.times))
        noise = 1.4826 * np.median(np.abs(shape)) or 1.0
        s = np.where(shape > 5 * noise, shape, 0)
        width = s.sum() ** 2 / (s ** 2).sum() * self.matcher.sp.step if s.any() else 0
        return max(10.0, 0.01 * width)

    def shifts(self, orbit):
        return _shifts(self.matcher, _drift(orbit, self.station, self.rec, self.matcher.sp.times), self.parts, self.still)


def _search(p, orbit, start, width):
    """The change along the track, and of the plane, that explains most of one recording. width is in seconds."""
    turn = orbit.sat.no_kozai / 60
    best = []
    for late in np.arange(-width, width + 1, 3.0):
        change = start + np.array([-late * turn, 0, 0, 0])
        o = moved(orbit, change)
        if max(o.look(p.station, t)[1] for t in np.linspace(p.rec.start, p.rec.start + p.rec.seconds, 4)) < 0:
            continue  # it would be below the horizon
        best.append((p.score(o), change))
    best.sort(key=lambda b: -b[0])
    tried = list(best[:1])
    for score, change in best[:6]:
        for plane in (-1.5, -0.75, 0.75, 1.5):
            for late in (-6, -3, 0, 3, 6):
                c = change + np.array([-late * turn, 0, radians(plane), 0])
                tried.append((p.score(moved(orbit, c)), c))
    if not tried:
        return 0.0, start
    score, change = max(tried, key=lambda b: b[0])
    size = np.array([1.5 * turn, 0, radians(0.4), 0])
    for _ in range(4):
        for i in (0, 2):
            for sign in (-1, 1):
                c = change.copy()
                c[i] += sign * size[i]
                s = p.score(moved(orbit, c))
                if s > score:
                    score, change = s, c
        size = size / 2
    return score, change


def _fit(passes, orbit, change):
    """Least squares over every recording at once, each with its own frequency error. Returns the change, its covariance and the misses."""
    step = np.array([1e-4, 1e-9, 1e-4, 1e-4])
    size = np.array([1e-1, 1e-5, 1e-2, 1e-2])  # to keep the numbers alike
    limit = np.array([radians(6), 1e-5, radians(1.5), radians(0.1)])
    prior = np.hstack([np.diag(size / LOOSE), np.zeros((4, len(passes)))])
    last = None
    for turn in range(40):
        here = moved(orbit, change)
        rows, right, own = [], [], []
        for j, p in enumerate(passes):
            at, off = p.shifts(here)
            if len(at) < 0.4 * p.parts:
                return None

            def doppler(o):
                return np.array([o.look(p.station, t)[3] for t in at]) * p.rec.hz
            base = doppler(here)
            offset = np.zeros((len(at), len(passes)))
            offset[:, j] = 100
            rows.append(np.hstack([np.column_stack([(doppler(moved(orbit, change + np.eye(4)[i] * step[i])) - base) / step[i] * size[i] for i in range(4)]), offset]))
            right.append(off)
            own.append(np.full(len(at), j))
        a, b, own = np.vstack(rows), np.concatenate(right), np.concatenate(own)
        middle = np.array([np.median(b[own == j]) for j in range(len(passes))])
        flat = b - middle[own]
        misses = [float(1.4826 * np.median(np.abs(flat[own == j]))) for j in range(len(passes))]  # as things stand, before this step
        cost = sum(misses)
        weight, noise = np.ones(len(b)), FLOOR
        for _ in range(6):  # set aside parts where something else was louder
            w = weight / noise
            left = np.vstack([a * w[:, None], prior])
            x, *_ = np.linalg.lstsq(left, np.concatenate([b * w, -change / LOOSE]), rcond=None)
            rest = b - a @ x
            noise = max(FLOOR, 1.4826 * np.median(np.abs(rest)))
            weight = 1 / np.maximum(1, np.abs(rest) / (2 * noise)) ** 0.5
        covariance = np.linalg.inv(left.T @ left)[:4, :4] * np.outer(size, size) * (4 if noise > FLOOR else 1)  # neighbouring parts of a wide signal are not independent
        if last is None or cost < last[3]:
            last = change, covariance, misses, cost
        jump = x[:4] * size
        jump = jump / max(1, np.max(np.abs(jump) / limit))
        change = change + jump
        if abs(jump[0]) < 1e-5 and abs(jump[2]) < 1e-5 and abs(jump[1]) < 1e-9:
            break
        if turn > 12 and cost > 1.02 * last[3]:  # going round in circles
            break
    return last


def _best_fit(passes, orbit, guesses):
    """The best fit from several places to start, with the still part left in or taken out."""
    found = None
    for still in (False, True):
        passes[-1].still = still
        for guess in guesses:
            got = _fit(passes, orbit, guess)
            if got and (found is None or got[3] < 0.95 * found[0][3]):
                found = got, still
        if found and max(found[0][2]) < GOOD:
            break
    if found:
        passes[-1].still = found[1]
    return found and found[0]


def refine(orbit, recordings, station=None, late=600.0, progress=None):
    """Moves an orbit onto what was heard in one or more recordings of the same satellite, from one station.

    recordings are file names or Recordings. late is how many seconds early or late to look.
    """
    from .station import Station
    station = station or Station.here()
    say = progress or (lambda text: None)
    recs = [r if isinstance(r, Recording) else open_recording(r) for r in ([recordings] if isinstance(recordings, (str, Path, Recording)) else recordings)]
    for r in recs:
        if r.start is None or not r.hz:
            raise ValueError(f"{r.path.name} does not say {'when it was recorded' if r.start is None else 'what it was tuned to'}.")
        if r.zone != "utc":
            say(f"{r.path.name} does not say its time is UTC. Taking it as UTC.")
        if r.seconds < 90:
            raise ValueError(f"{r.path.name} is too short. This needs at least 90 seconds, and the middle of the pass matters most.")
    recs.sort(key=lambda r: abs(r.start - orbit.epoch))
    done, heard = [], {}
    change, covariance = np.zeros(4), np.diag(LOOSE ** 2)
    minute = 2 * pi / orbit.sat.no_kozai
    for r in recs:
        say(f"Looking for it in {r.path.name}")
        p = _Pass(r, station)
        if done:  # the fit so far says where to look
            g = np.array([1, (r.start - orbit.epoch) / 60, 0, 0])
            width = min(late, 30 + 4 * float(np.sqrt(g @ covariance @ g)) / orbit.sat.no_kozai * 60)
        else:
            width = min(late, minute * 30)
        score, start = _search(p, orbit, change, width)
        if score < WEAK:
            heard[id(r)] = Heard(r, False, score, why="nothing in it moves like this satellite")
            continue
        p.look_closely(moved(orbit, start))
        guesses = [start]
        if done:  # a shift found along the track in a later pass can be a wrong start or a wrong time per turn
            span, extra = (r.start - orbit.epoch) / 60, start[0] - change[0]
            first = (done[0].rec.start - orbit.epoch) / 60
            slope = extra / (span - first)
            guesses = [change + np.array([-slope * first, slope, 0, 0]), start]
        got = _best_fit(done + [p], orbit, guesses)
        if not got or any(miss > q.allowed(moved(orbit, got[0])) for q, miss in zip(done + [p], got[2])) or np.any(np.abs(got[0][2:]) > 3 * LOOSE[2:]):
            heard[id(r)] = Heard(r, False, score, why="it moves, but does not keep to one orbit" + (" together with the others" if done else ""))
            continue
        change, covariance, misses, _ = got
        done.append(p)
        heard[id(r)] = Heard(r, True, score)
    final = moved(orbit, change)
    result = Refined(final, orbit, [], covariance)
    if done:
        for p, miss in zip(done, misses):
            h = heard[id(p.rec)]
            h.miss, h.late = miss, result.late(p.rec.start + p.rec.seconds / 2)
            h.hz = p.rec.hz + p.matcher.signal(_drift(final, station, p.rec, p.matcher.sp.times))[1]
    result.heard = sorted(heard.values(), key=lambda h: h.recording.start)
    return result
