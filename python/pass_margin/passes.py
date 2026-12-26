"""Passes, and how long a station can decode each one."""
import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional

from . import link
from .orbit import Orbit, orbits


@dataclass(frozen=True)
class Signal:
    name: str
    norad: int
    mhz: float
    mode: str                      # lora, gfsk, bpsk, coded, fm, afsk, ssb
    watts: float = 1.0
    baud: Optional[float] = None
    pol: str = "linear"            # or circular
    sf: int = 10                   # LoRa only
    bw: float = 125000             # LoRa only
    id: str = ""

    @property
    def hz(self):
        return self.mhz * 1e6


def signals():
    """The signals that come with the package, reported as heard in December 2026."""
    data = json.loads(Path(__file__).with_name("satellites.json").read_text())
    return [Signal(**{k: v for k, v in s.items() if k != "short"}) for s in data["signals"]]


def known(norad):
    """Every signal the SatNOGS database lists for a satellite, amateur ones first.

    SatNOGS has no transmitter power, so 0.5 W is assumed unless the packaged list has a figure.
    """
    same = next((s for s in signals() if s.norad == int(norad)), None)
    watts, pol = (same.watts, same.pol) if same else (0.5, "linear")
    data = json.loads(Path(__file__).with_name("radios.json").read_text(encoding="utf-8"))
    return [Signal(f"{norad} {text}", int(norad), mhz, mode, watts, baud or None, pol) for mhz, mode, baud, text in data["signals"].get(str(norad), [])]


def signal(name):
    """One signal, by packaged id, name or catalog number. Any other catalog number gets its first signal in SatNOGS."""
    key = str(name).lower()
    every = signals()
    from .loop import mine
    every = [s for s, _ in mine().values()] + every
    for match in (lambda s: key in (s.id, s.name.lower(), str(s.norad)), lambda s: s.id and s.id.startswith(key)):
        for s in every:
            if match(s):
                return s
    if key.isdigit():
        listed = known(key)
        if listed:
            return listed[0]
        raise LookupError(f"SatNOGS lists no signal for satellite {key} that this package can work with.")
    raise LookupError(f"No packaged signal called {name!r}. There are: {', '.join(s.id or s.name for s in every)}.")


@dataclass(frozen=True)
class Sample:
    time: float        # Unix seconds
    azimuth: float
    elevation: float
    km: float
    shift: float       # Doppler, Hz
    margin: float      # dB
    heard: bool


@dataclass(frozen=True)
class Pass:
    signal: Signal
    orbit: Orbit = field(repr=False)
    station: object = field(repr=False)
    start: float       # Unix seconds, like end and peak
    peak: float
    end: float
    elevation: float   # highest, degrees
    heard: float       # seconds
    best: float        # best margin, dB
    samples: List[Sample] = field(repr=False)

    @property
    def rise(self):
        return datetime.fromtimestamp(self.start, timezone.utc)

    @property
    def set(self):
        return datetime.fromtimestamp(self.end, timezone.utc)

    @property
    def duration(self):
        return self.end - self.start

    def at(self, t):
        return sample(self.signal, self.orbit, self.station, t)


def sample(signal, orbit, station, t):
    seen = orbit.look(station, t)
    if seen is None:
        return None
    azimuth, elevation, km, doppler = seen
    shift = doppler * signal.hz
    b = link.budget(km, elevation, shift, signal, station)
    return Sample(t, azimuth, elevation, km, shift, b.margin, b.heard)


def windows(orbit, station, start, hours):
    """(rise, peak, set, highest elevation) of each pass, in Unix seconds."""
    end, step, low = start + hours * 3600, 30.0, station.min_elevation

    def height(t):
        seen = orbit.look(station, t)
        return (seen[1] if seen else -90) - low

    def cross(lo, hi):
        rising = height(hi) > height(lo)
        while hi - lo > 0.05:
            mid = (lo + hi) / 2
            if (height(mid) > 0) == rising:
                hi = mid
            else:
                lo = mid
        return (lo + hi) / 2

    def top(lo, hi):
        while hi - lo > 0.05:
            a, b = lo + (hi - lo) / 3, hi - (hi - lo) / 3
            if height(a) < height(b):
                lo = a
            else:
                hi = b
        return (lo + hi) / 2

    def close(rise, done):
        best, t = rise, rise
        while t <= done:
            best = t if height(t) > height(best) else best
            t += step
        peak = top(max(rise, best - step), min(done, best + step))
        return rise, peak, done, height(peak) + low

    found, t0, h0, before = [], start, height(start), float("-inf")
    rise = start if h0 > 0 else None
    while t0 < end:
        t = min(t0 + step, end)
        h = height(t)
        if rise is None and h > 0:
            rise = cross(t0, t)
        elif rise is not None and h <= 0:
            found.append(close(rise, cross(t0, t)))
            rise = None
        elif rise is None and before < h0 and h0 > h and h0 > -5:  # a pass shorter than one step
            p = top(max(start, t0 - step), t)
            if height(p) > 0:
                found.append(close(cross(max(start, t0 - step), p), cross(p, t)))
        before, h0, t0 = h0, h, t
    if rise is not None and end > rise:
        found.append(close(rise, end))
    return found


def passes(signal, orbit, station, start=None, hours=24, step=5):
    """Every pass of one satellite, with seconds heard and a sample every few seconds."""
    start = time.time() if start is None else getattr(start, "timestamp", lambda: start)()
    out = []
    for rise, peak, done, elevation in windows(orbit, station, start, hours):
        times = [rise + i * step for i in range(int((done - rise) // step) + 1)]
        if done - times[-1] > 1e-3:
            times.append(done)
        samples = [s for s in (sample(signal, orbit, station, t) for t in times) if s]
        heard = 0.0
        for a, b in zip(samples, samples[1:]):
            if a.heard and b.heard:
                heard += b.time - a.time
            elif a.heard != b.heard:
                on, off = (a, b) if a.heard else (b, a)
                heard += (b.time - a.time) * (on.margin / (on.margin - off.margin) if off.margin < 0 else 0.5)
        if samples:
            out.append(Pass(signal, orbit, station, rise, peak, done, elevation, heard, max(s.margin for s in samples), samples))
    return out


def upcoming(station=None, wanted=None, start=None, hours=24, least=30):
    """What the station can hear next, soonest first, across every packaged signal and the satellites you added.

    wanted takes your own Signal objects or packaged ids. least is the fewest seconds worth listing. Orbits that this
    station has corrected from its own recordings are used in place of the published ones.
    """
    from .loop import best_passes, mine
    from .station import Station
    station = station or Station.here()
    own = mine()
    chosen = [s if isinstance(s, Signal) else signal(s) for s in wanted] if wanted else [s for s, _ in own.values()] + [s for s in signals() if s.norad not in own]
    others = {s.norad for s in chosen} - set(own)
    found = {**{n: o for n, (_, o) in own.items()}, **(orbits(others) if others else {})}
    every = [p for s in chosen if s.norad in found for p in best_passes(s, found[s.norad], station, start, hours) if p.heard >= least]
    return sorted(every, key=lambda p: p.start)
