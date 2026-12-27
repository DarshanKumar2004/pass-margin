"""Names the satellite in a recording from how its frequency drifts.

Every orbit gives its own Doppler curve at a station. For each satellite that was up, this splits the recording's
spectrum into a part that stays still and a part that follows that satellite's curve. The right curve explains far more
than the wrong ones, on weak signals and on any kind of modulation, without decoding anything.
"""
import json
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import List, Optional

import numpy as np

from .orbit import Orbit, fetch, satnogs
from .recording import Recording, open_recording

DRIFT = 2.6e-5   # the most Doppler a satellite in low orbit has, as a share of its frequency
WEAK = 25.0      # noise alone stays under 5, and signals that hop about on the ground under 20
OLD = 14         # days between an orbit and the recording. Past this, pass times are out by more than the search allows
CLIP = 8.0       # one loud moment counts no more than this many times the noise


@dataclass
class Spectrum:
    """Power over time and frequency, in units of the noise: 0 is average noise and 1 its standard deviation."""
    z: np.ndarray        # rows are times, columns are frequencies
    times: np.ndarray    # Unix seconds at the middle of each row
    low: float           # Hz of the first column, relative to the tuning
    step: float          # Hz between columns


@dataclass
class Match:
    name: str
    norad: int
    score: float
    offset: float               # Hz from the tuning to the signal, with Doppler taken off
    hz: float                   # the frequency it transmits on
    late: float                 # seconds the satellite, or the recording's clock, runs behind the orbit
    listed: Optional[tuple]     # nearest signal in SatNOGS: (MHz, mode, baud, description)
    elevation: float            # highest during the recording
    stray: tuple                # how far the signal strays from this orbit's drift, Hz, and in how many of 16 parts it was found
    span: float                 # how far Doppler moved it during the recording, Hz
    orbit: Orbit = field(repr=False)

    @property
    def on_list(self):
        """Whether SatNOGS lists a signal of its within 10 kHz."""
        return bool(self.listed) and abs(self.listed[0] * 1e6 - self.hz) < 10000


@dataclass
class Result:
    verdict: str                # "clear", "close", "weak" or "none"
    matches: List[Match]        # best first
    tried: int                  # satellites that were up
    strength: float             # how far the best one stands out; noise alone stays under WEAK
    recording: Recording = field(repr=False)
    start: float = 0.0          # Unix seconds, after settling the time zone
    spectrum: Optional[Spectrum] = field(default=None, repr=False)

    @property
    def rivals(self):
        """The matches that fit about equally well, best first."""
        return [m for m in self.matches if m is self.matches[0] or _rivals(self.matches[0], m)]

    @property
    def best(self):
        """The satellite, or None. Of several that fit equally, the only one listed on that frequency."""
        if self.verdict not in ("clear", "close"):
            return None
        on = [m for m in self.rivals if m.on_list]
        return on[0] if self.verdict == "close" and len(on) == 1 else self.matches[0]


def spectrum(rec, start, bin_hz, row_seconds, low=None, high=None, clip=CLIP):
    n = max(64, 2 ** int(round(np.log2(rec.rate / bin_hz))))
    step = rec.rate / n
    real = rec.channels == 1
    f = np.arange(n // 2) * step if real else (np.arange(n) - n // 2) * step
    edge = 0.46 * rec.rate
    keep = (f > 100) & (f < edge) if real else np.abs(f) < edge
    if low is not None:
        keep &= (f >= low) & (f <= high)
    columns = np.nonzero(keep)[0]
    if len(columns) < 16:
        raise ValueError("The recording is too narrow to search.")
    per_row = max(1, int(round(row_seconds * rec.rate / n)))
    rows = max(1, rec.count // (per_row * n))
    window = np.hanning(n).astype(np.float32)
    power = np.zeros((rows, len(columns)), np.float32)
    for r in range(rows):
        x = rec.read(r * per_row * n, per_row * n)
        x = x[: len(x) // n * n].reshape(-1, n) * window
        s = np.fft.rfft(x, axis=1)[:, : n // 2] if real else np.fft.fftshift(np.fft.fft(x, axis=1), axes=1)
        power[r] = (np.abs(s[:, columns]) ** 2).mean(axis=0)
    power += power[power > 0].min() if (power > 0).any() else 1
    power /= np.median(power, axis=1, keepdims=True)
    # A narrow line that is always there is on the ground or in the receiver. Take those columns out.
    floor = np.quantile(power, 0.25, axis=0)
    half = max(2, int(500 / step))
    around = np.array([np.median(floor[max(0, i - half): i + half + 1]) for i in range(len(floor))])
    power[:, floor > 1.3 * around] = 1
    spread = 1.4826 * np.median(np.abs(power - np.median(power))) or 1.0
    z = np.clip((power - 1) / spread, -clip, clip).astype(np.float32)
    times = start + (np.arange(rows) + 0.5) * per_row * n / rec.rate
    return Spectrum(z, times, float(f[columns[0]]), step)


class Matcher:
    """Splits a spectrum into a part that stays still and a part that follows a given drift, by least squares.

    Along frequency, a shift is a turn in phase, so each spatial frequency is its own two-unknown problem with an exact answer.
    """

    def __init__(self, sp):
        self.sp = sp
        rows, seen = sp.z.shape
        self.columns = 2 ** int(np.ceil(np.log2(seen)))
        self.fourier = np.fft.rfft(sp.z, self.columns, axis=1)[:, 1:].astype(np.complex64) / np.sqrt(seen)
        self.k = np.arange(1, self.fourier.shape[1] + 1)
        self.sum = self.fourier.sum(axis=0)
        self.rows = rows

    def _solve(self, drift):
        turn = np.exp(2j * np.pi * (drift - drift.mean())[:, None] / self.sp.step / self.columns * self.k[None, :].astype(np.float32)).astype(np.complex64)
        c = turn.sum(axis=0) / self.rows
        moving = (turn * self.fourier).sum(axis=0) - c * self.sum
        return moving, self.rows * (1 - np.abs(c) ** 2)

    def score(self, drift):
        """How much of the spectrum the drift explains, in standard deviations of what noise would give."""
        moving, room = self._solve(drift)
        use = room > 0.05 * self.rows
        if use.sum() < 8:
            return 0.0
        gain = np.abs(moving[use]) ** 2 / room[use]
        return float((gain.sum() - use.sum()) / np.sqrt(use.sum()))

    def wander(self, drift, parts=16):
        """How far the signal strays from the drift over the recording: the typical miss in Hz, and in how many parts it was found.

        Each part is laid on the signal's own spectrum from the other parts. A true match stays put. Something on the
        ground that happens to lean the same way does not.
        """
        turn = np.exp(2j * np.pi * (drift - drift.mean())[:, None] / self.sp.step / self.columns * self.k[None, :].astype(np.float32)).astype(np.complex64)
        moving, room = self._solve(drift)
        shape = moving / (room + 0.05 * self.rows)
        still = (self.sum - np.conj(turn).sum(axis=0) * shape) / self.rows
        flat = turn * (self.fourier - still)
        reach = max(3, int(1500 / self.sp.step))
        misses, found = [], 0
        for part in np.array_split(np.arange(self.rows), parts):
            if len(part) < 2:
                continue
            own = flat[part].sum(axis=0)
            others = shape - own / self.rows
            line = np.fft.irfft(np.concatenate([[0], own * np.conj(others)]), self.columns)
            line = np.concatenate([line[-reach:], line[:reach + 1]])
            noise = np.sqrt(len(part) * (np.abs(others) ** 2).sum() * 2) / self.columns
            at = int(line.argmax())
            if line[at] > 5 * noise:
                found += 1
                misses.append(abs(at - reach) * self.sp.step)
        return (float(np.sqrt(np.mean(np.square(misses)))) if misses else float("inf")), found

    def signal(self, drift):
        """The moving part's own spectrum with the drift taken off, and the frequency of its middle in Hz from the tuning."""
        moving, room = self._solve(drift)
        shape = np.fft.irfft(np.concatenate([[0], moving / (room + 0.05 * self.rows)]), self.columns)
        shape -= np.median(shape)
        noise = 1.4826 * np.median(np.abs(shape)) or 1.0
        smooth = np.convolve(shape, np.ones(3) / 3, "same")
        peak = int(smooth.argmax())
        strong = smooth > max(4 * noise / np.sqrt(3), 0.25 * smooth[peak])
        lo = hi = peak
        gap = max(2, int(300 / self.sp.step))
        while strong[max(0, lo - gap):lo].any():
            lo = max(0, lo - gap) + int(np.nonzero(strong[max(0, lo - gap):lo])[0][0])
        while strong[hi + 1:hi + 1 + gap].any():
            hi = hi + 1 + int(np.nonzero(strong[hi + 1:hi + 1 + gap])[0][-1])
        lo, hi = max(0, lo - 1), min(self.columns - 1, hi + 1)
        w = np.clip(shape[lo:hi + 1], 0, None)
        middle = (np.arange(lo, hi + 1) * w).sum() / w.sum() if w.sum() else peak
        return shape, self.sp.low + middle * self.sp.step - drift.mean()


def curve(orbit, station, times, late=0.0):
    """Doppler as a ratio and elevation at each time."""
    knots = np.linspace(times[0], times[-1], max(3, int((times[-1] - times[0]) / 5) + 2))
    seen = [orbit.look(station, t - late) for t in knots]
    if any(s is None for s in seen):
        return None, None
    d, e = np.array([s[3] for s in seen]), np.array([s[1] for s in seen])
    return _smooth(times, knots, d), np.interp(times, knots, e)


def _smooth(x, xp, fp):
    """Cubic interpolation on evenly spaced points, so steps of 5 seconds are enough close overhead."""
    h = xp[1] - xp[0]
    m = np.gradient(fp, h, edge_order=2)
    i = np.clip(((x - xp[0]) / h).astype(int), 0, len(xp) - 2)
    t = (x - xp[i]) / h
    return ((1 + 2 * t) * (1 - t) ** 2 * fp[i] + t * (1 - t) ** 2 * h * m[i] + t * t * (3 - 2 * t) * fp[i + 1] + t * t * (t - 1) * h * m[i + 1])


def listed():
    data = json.loads(Path(__file__).with_name("radios.json").read_text(encoding="utf-8"))["signals"]
    return {int(n): rows for n, rows in data.items()}


def _broadband(name):
    """Internet satellites. There are thousands, and none sends anything below 3 GHz."""
    return name.upper().startswith(("STARLINK", "ONEWEB", "KUIPER", "LEO-", "QIANFAN", "HULIANWANG"))


def catalog():
    """Every active satellite from CelesTrak, plus the ones only SatNOGS lists. Either alone will do."""
    found, names = [], {}
    problem = None
    for source in (satnogs, lambda: fetch("GROUP=active")):
        try:
            got = Orbit.from_file(source())
            found += got
            names.update((o.norad, o.name) for o in got)  # CelesTrak comes last, since its names are the better ones
        except ConnectionError as error:
            problem = error
    if not found:
        raise problem
    for o in found:
        o.name = names[o.norad]
    return found


def _newest(orbits):
    """One orbit for each satellite, so that none is its own rival."""
    found = {}
    for o in orbits:
        if o.norad not in found or o.epoch > found[o.norad].epoch:
            found[o.norad] = o
    return list(found.values())


def _near(known, norad, hz):
    rows = known.get(norad) or []
    return min(rows, key=lambda r: abs(r[0] * 1e6 - hz), default=None)


def _up(orbits, station, times):
    probe = np.linspace(times[0], times[-1], max(3, int((times[-1] - times[0]) / 120) + 1))
    for o in orbits:
        seen = [o.look(station, t) for t in probe]
        if all(seen) and max(s[1] for s in seen) > 0:
            yield o


def _rivals(best, other):
    """Whether the second one fits so nearly as well that a small orbit or clock error could swap them."""
    ratio = other.score / best.score
    return ratio > 0.985 or ratio > 0.9 and abs(other.late) < abs(best.late) + 2


def _follows(m):
    """Whether the signal keeps to the orbit's drift all the way through. Things on the ground only lean the same way."""
    miss, found = m.stray
    if abs(m.late) > 15:  # the best fit lies past the end of the search
        return False
    return found >= 4 and m.span > 40 and miss < max(min(30, 0.2 * m.span), min(300, 0.07 * m.span))


def identify(recording, station=None, orbits=None, start=None, hz=None, rate=None, zones=(0.0,), progress=None):
    """Which satellite is in a recording. Takes a file name or a Recording.

    zones are UTC offsets in hours to try when the file does not say its time is UTC.
    """
    from .station import Station
    station = station or Station.here()
    rec = recording if isinstance(recording, Recording) else open_recording(recording, rate, start, hz)
    if rec.start is None:
        raise ValueError("The file does not say when it was recorded. Give the start time.")
    if not rec.hz:
        raise ValueError("The file does not say what it was tuned to. Give the frequency.")
    if rec.seconds < 45:
        raise ValueError("This needs at least 45 seconds. A few minutes is better.")
    say = progress or (lambda text: None)
    known = listed()
    orbits = catalog() if orbits is None else list(orbits)
    fresh = [o for o in orbits if abs(o.epoch - rec.start) < OLD * 86400]
    if orbits and not fresh:
        days = min(abs(o.epoch - rec.start) for o in orbits) / 86400
        raise ValueError(f"The orbits are {days:.0f} days away from the recording. Give orbits from within {OLD} days of it.")
    orbits = [o for o in _newest(fresh) if rec.hz > 3e9 or not _broadband(o.name)]
    say("Reading the recording")
    span = min(2 * DRIFT * rec.hz, 0.9 * rec.rate)
    row = max(1.0, rec.seconds / 600)
    coarse = spectrum(rec, rec.start, max(60.0, rec.rate / 4096), row)
    matcher = Matcher(coarse)
    best, tried = [], 0
    for zone in ((0.0,) if rec.zone == "utc" else dict.fromkeys(zones)):
        moved = -zone * 3600
        times = coarse.times + moved
        for o in _up(orbits, station, times):
            tried += 1
            d, e = curve(o, station, times)
            if d is None:
                continue
            best.append([matcher.score(d * rec.hz), d, moved, o])
    best.sort(key=lambda b: -b[0])
    if not best or best[0][0] < WEAK / 4:
        return Result("none", [], tried, best[0][0] if best else 0.0, rec, rec.start, coarse)
    # Look again at the leaders, closely, and let the clock be a few seconds out.
    say("Comparing the closest satellites")
    _, center = matcher.signal(best[0][1] * rec.hz)
    fine = spectrum(rec, rec.start, 25.0, max(0.5, rec.seconds / 900), center - span, center + span)
    matcher = Matcher(fine)
    finals = []
    for score, _, moved, o in best[:20]:
        if score < 0.3 * best[0][0]:
            break
        times = fine.times + moved
        tries = {}

        def attempt(late):
            if late not in tries:
                d, _ = curve(o, station, times, late)
                tries[late] = matcher.score(d * rec.hz) if d is not None else 0.0
        for late in range(-12, 13, 4):
            attempt(float(late))
        for size in (2, 1, 0.5, 0.25):
            top = max(tries, key=tries.get)
            attempt(top - size)
            attempt(top + size)
        late = max(tries, key=tries.get)
        d, e = curve(o, station, times, late)
        stray = matcher.wander(d * rec.hz)
        _, offset = matcher.signal(d * rec.hz)
        f = rec.hz + offset
        finals.append((moved, Match(o.name, o.norad, tries[late], offset, f, late, _near(known, o.norad, f), float(e.max()), stray, float(np.ptp(d) * rec.hz), o)))
    # Fresh orbits are good to a second or two, so of two that fit, the one that is on time comes first.
    finals.sort(key=lambda m: -m[1].score / (1 + (m[1].late / 12) ** 2))
    top = max(m.score for _, m in finals)
    matches = [replace(m, score=m.score / top) for _, m in finals]
    if top < WEAK or not _follows(matches[0]):
        verdict = "weak"
    elif any(_rivals(matches[0], m) for m in matches[1:]):
        verdict = "close"
    else:
        verdict = "clear"
    return Result(verdict, matches, tried, top, rec, rec.start + finals[0][0], fine)
