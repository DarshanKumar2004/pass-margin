"""Closes the loop: records each pass, corrects the orbit from what was heard, and hands the corrected orbit to the next pass.

What is learned is kept in one small file per satellite. Reading it needs nothing but the standard library. Working out a
correction needs numpy.
"""
import json
import os
import shlex
import shutil
import signal as signals_
import subprocess
import threading
import time
from dataclasses import replace
from datetime import datetime, timezone
from math import pi, sqrt
from pathlib import Path

from .orbit import Orbit, orbits

RECORD = "rtl_fm -M raw -f {hz} -s 48000 {file}_48000sps.cs16"  # an RTL-SDR, I and Q, about 115 MB for ten minutes
DAYS = 3            # how long a correction is used after the last time the satellite was heard, and how old a recording may be
MOST = 3            # recordings in one fit
SPARE = 2e9         # bytes to leave free on the disk


def home():
    return Path(os.environ.get("PASS_MARGIN_DATA") or Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "pass-margin")


def _read(path, empty):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else empty


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(f".{os.getpid()}")
    part.write_text(json.dumps(value, indent=1) + "\n", encoding="utf-8")
    part.replace(path)


# ---- satellites of your own

def add(text, mhz, mode="gfsk", baud=None, watts=1.0, name=None):
    """Saves a satellite from its two-line element set, such as the one a launch provider sends. Adding it again replaces it."""
    from .passes import Signal
    orbit = Orbit.from_file(text)[0]
    if mode in ("gfsk", "bpsk", "coded") and not baud:
        raise ValueError(f"Give the baud rate too, which {mode} needs.")
    kept = {k: v for k, v in _read(home() / "mine.json", {}).items() if k != str(orbit.norad)}
    lines = [line.rstrip() for line in text.splitlines()]
    at = next(i for i, line in enumerate(lines) if line.startswith("1 "))
    kept[str(orbit.norad)] = {"name": name or orbit.name, "mhz": mhz, "mode": mode, "baud": baud, "watts": watts, "tle": lines[at:at + 2]}
    _write(home() / "mine.json", kept)
    return Signal(name or orbit.name, orbit.norad, mhz, mode, watts, baud)


def mine():
    """The satellites saved with add(), as {catalog number: (signal, orbit)}."""
    from .passes import Signal
    return {int(n): (Signal(s["name"], int(n), s["mhz"], s["mode"], s["watts"], s["baud"]), Orbit.from_tle(*s["tle"], s["name"]))
            for n, s in _read(home() / "mine.json", {}).items()}


def published(norad):
    """The orbit to start from: the one you saved, or the one on CelesTrak."""
    own = mine().get(norad)
    return own[1] if own else orbits([norad])[norad]


# ---- corrections

def _file(norad):
    return home() / "heard" / f"{int(norad)}.json"


def _off(fix, t):
    """How late the satellite runs against the orbit that was corrected, and how sure that is, in seconds."""
    minutes = (t - fix["epoch"]) / 60
    a, b, c = fix["spread"]
    return fix["late"] + fix["rate"] * minutes, sqrt(1 + max(0.0, a + 2 * b * minutes + c * minutes ** 2))


def corrected(orbit, t=None):
    """The orbit as corrected by what this station heard, or the same orbit when that would not make it better.

    A correction is used for 3 days, until an orbit measured after the last recording is published, and only while it is
    more than twice as large as its own uncertainty.
    """
    t = time.time() if t is None else t
    fix = _read(_file(orbit.norad), {}).get("fix")
    if not fix or orbit.epoch > fix["last"] or t - fix["last"] > DAYS * 86400:
        return orbit
    late, unsure = _off(fix, t)
    if abs(late) < 2 * unsure:
        return orbit
    better = Orbit.from_tle(*fix["tle"], orbit.name)
    better.late, better.unsure = late, unsure
    return better


def best_passes(signal, orbit, station, start=None, hours=24):
    """passes(), each with whichever orbit is better by then. After one recording a correction can be good in an hour and poor by tomorrow."""
    from .passes import passes
    plain = passes(signal, orbit, station, start, hours)
    fix = _read(_file(orbit.norad), {}).get("fix")
    if not fix:
        return plain
    better = [replace(p, orbit=corrected(orbit, p.peak)) for p in passes(signal, Orbit.from_tle(*fix["tle"], orbit.name), station, start, hours)]
    better = [p for p in better if p.orbit is not orbit]
    return sorted(better + [p for p in plain if corrected(orbit, p.peak) is orbit and all(abs(p.peak - q.peak) > 1200 for q in better)], key=lambda p: p.start)


def use(found):
    """Keeps a result from refine(), so that upcoming() and track() use it."""
    if not found.ok:
        raise ValueError("Nothing was heard, so there is no correction to keep.")
    a, b = found.given.sat, found.orbit.sat
    n = a.no_kozai / 60  # rad per second
    c = found.covariance / b.no_kozai ** 2 * 3600
    kept = _read(_file(found.given.norad), {})
    kept["fix"] = {"tle": found.tle().splitlines()[1:], "epoch": found.given.epoch, "last": max(h.recording.start + h.recording.seconds for h in found.heard if h.used),
                   "late": -((b.mo - a.mo + pi) % (2 * pi) - pi) / n, "rate": -(b.no_kozai - a.no_kozai) / n,
                   "spread": [float(c[0, 0]), float(c[0, 1]), float(c[1, 1])], "recordings": sum(h.used for h in found.heard)}
    _write(_file(found.given.norad), kept)


def learn(norad, station=None, progress=None):
    """Corrects a satellite's orbit from its recordings of the last 3 days and keeps the result. Returns what refine() does, or None without recordings."""
    from .recording import open_recording
    from .refine import refine
    kept = _read(_file(norad), {})
    there = [r for r in kept.get("recordings", []) if Path(r["file"]).exists()]
    if not there:
        return None
    newest = max(r["start"] for r in there)
    recent = [r for r in there if newest - r["start"] < DAYS * 86400 and r.get("heard") is not False][-MOST:]
    def fit(some):
        return refine(published(norad), [open_recording(r["file"], start=r["start"], hz=r["hz"]) for r in some], station, progress=progress)
    found = fit(recent)
    if len(recent) > 2 and not next(h.used for h in found.heard if str(h.recording.path) == recent[-1]["file"]):
        # Drag can bend a low orbit until the oldest recording no longer fits with the newest.
        again = fit(recent[1:])
        if again.ok and all(h.used for h in again.heard):
            found = again
    used = {str(h.recording.path): h.used for h in found.heard}
    if used.get(recent[-1]["file"]) is False and len(recent) == 1 or found.ok:
        for r in there:
            if r["file"] in used:
                r["heard"] = used[r["file"]]
    kept["recordings"] = there
    _write(_file(norad), kept)
    if found.ok:
        use(found)
    return found


def read(p, path, found=None):
    """The frames in a recording of pass p, looked for where the satellite was. They are also saved beside it, as a KISS file.

    found is what learn() returned, which knows the orbit and the frequency better.
    """
    from .frames import heard_from, kiss, read_frames
    from .recording import open_recording
    kept = next((r for r in _read(_file(p.signal.norad), {}).get("recordings", []) if r["file"] == str(path)), {})
    rec = open_recording(path, start=kept.get("start"), hz=kept.get("hz"))
    hz = found.heard[-1].hz if found and found.heard[-1].used else p.signal.hz
    frames = read_frames(rec, heard_from(found.orbit if found and found.ok else p.orbit, p.station, hz, rec) if rec.start and rec.hz and rec.channels == 2 else None)
    if frames:
        Path(path).with_suffix(".kss").write_bytes(kiss(frames))
    return frames


# ---- what the bytes mean

def describe(norad, header, **options):
    """Keeps the C struct of a satellite's frames, so each pass is turned into readings. options are those of read_fields()."""
    from .fields import structs
    structs(header, options.get("target", "arm"))
    _write(home() / "layouts" / f"{int(norad)}.json", {"header": header, **{k: v for k, v in options.items() if v is not None}})


def described(norad):
    """What describe() kept for a satellite, or None."""
    return _read(home() / "layouts" / f"{int(norad)}.json", None)


def readings(norad, frames):
    """Reads frames as describe() said, and adds the values to readings/<catalog number>.csv. Returns (found, that file)."""
    from .fields import read_fields
    kept = described(norad)
    found = read_fields(kept.pop("header"), frames, **kept)
    path = home() / "readings" / f"{int(norad)}.csv"
    path.parent.mkdir(parents=True, exist_ok=True)
    fresh = not path.exists()
    with path.open("a", encoding="utf-8", newline="") as f:
        f.write(found.csv(head=fresh))
    return found, path


def check(norad, healthy=None):
    """Judges all the readings kept for a satellite, each pass against the ones before it. Returns a watch.Report."""
    from .watch import watch
    return watch((home() / "readings" / f"{int(norad)}.csv").read_text(encoding="utf-8"), healthy=healthy)


class Recorder:
    """Runs a recording program for the length of a pass and a little more.

    command is any program that writes samples to a file. {hz} becomes the frequency to stay on, {seconds} how long, and
    {file} a path without its ending, which has the satellite, the time and the frequency in it. The receiver must not
    follow the Doppler, because that is what the orbit is worked out from.
    """

    def __init__(self, p, command=RECORD, folder=None, extra=60.0, clock=time.time, sleep=time.sleep):
        if "{file}" not in command:
            raise ValueError("The recording command needs {file} in it, for where to save.")
        self.p, self.command, self.folder = p, command, Path(folder or home() / "recordings")
        self.clock, self.sleep, self.extra = clock, sleep, extra
        self.path = self.problem = None
        self.done = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, kind, *_):
        if kind:
            self.done.set()
        self.thread.join()

    def _until(self, t):
        while not self.done.is_set() and self.clock() < t:
            self.sleep(min(1.0, max(0.01, t - self.clock())))

    def _run(self):
        try:
            self._record()
        except (OSError, ValueError, KeyError) as error:
            self.problem = f"the recording program did not run ({error})"

    def _record(self):
        p, end = self.p, self.p.end + self.extra
        self._until(p.start - self.extra)
        if self.done.is_set() or self.clock() >= p.end:
            return
        self.folder.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(self.folder).free < SPARE:
            self.problem = f"less than {SPARE / 1e9:.0f} GB is free in {self.folder}"
            return
        hz, began = round(p.signal.hz), self.clock()
        name = f"{p.signal.norad}_{datetime.fromtimestamp(began, timezone.utc):%Y%m%dT%H%M%SZ}_{hz}Hz"
        words = [w.format(hz=hz, seconds=int(end - began), file=self.folder / name) for w in shlex.split(self.command)]
        path = next(Path(w) for w in words if name in w)
        program = subprocess.Popen(words, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, errors="replace")
        said = []
        reader = threading.Thread(target=lambda: said.extend(program.stderr), daemon=True)  # so that it never waits on a full pipe
        reader.start()
        while not self.done.is_set() and self.clock() < end and program.poll() is None:
            self.sleep(0.5)
        stopped = program.poll() is None
        for ask in (signals_.SIGINT, signals_.SIGTERM, signals_.SIGKILL):
            if program.poll() is None:
                program.send_signal(ask)
                try:
                    program.wait(5)
                except subprocess.TimeoutExpired:
                    continue
        reader.join(1)
        program.stderr.close()
        if not path.exists() or not path.stat().st_size:
            self.problem = f"the recording program saved nothing ({(said or ['no message'])[-1].strip()})"
            return
        self.path = path
        self._remember(path, began, self.clock() if stopped else None, hz)

    def _remember(self, path, began, ended, hz):
        from .recording import open_recording
        rec = open_recording(path)
        start = rec.start if rec.zone == "utc" and path.suffix.lower() == ".wav" and rec.start != int(began) else began
        # A receiver takes a moment to start. The last sample is written as the recording ends, which says when the first one was.
        if start == began and ended and 0 < ended - rec.seconds - began < 10:
            start = ended - rec.seconds
        kept = _read(_file(self.p.signal.norad), {})
        kept.setdefault("recordings", []).append({"file": str(path), "start": start, "hz": hz})
        _write(_file(self.p.signal.norad), kept)
