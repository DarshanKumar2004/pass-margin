"""Orbits: loading them from CelesTrak, and where a satellite is from a station. Times are Unix seconds."""
import io
import json
import os
import re
import time
import urllib.error
import urllib.request
import warnings
from math import asin, atan2, cos, degrees, pi, radians, sin, sqrt
from pathlib import Path

from sgp4 import omm
from sgp4.api import WGS72, Satrec

C = 299792.458          # km/s
SPIN = 7.292115e-5      # Earth's rotation, rad/s
FLAT = 1 / 298.257223563
RADIUS = 6378.137
SATNOGS = "https://db.satnogs.org/api/tle/?format=json"
URL = "https://celestrak.org/NORAD/elements/gp.php?{}&FORMAT=csv"
# Fields the sgp4 package reads but the orbit does not depend on.
BOOKKEEPING = {"EPHEMERIS_TYPE": 0, "CLASSIFICATION_TYPE": "U", "ELEMENT_SET_NO": 999, "REV_AT_EPOCH": 0, "OBJECT_ID": "",
               "MEAN_MOTION_DOT": 0, "MEAN_MOTION_DDOT": 0}
KEEP = 6 * 3600         # CelesTrak asks for at most one download of the same data every 2 hours
WAIT = 2 * 3600         # and to stop after an error it sends
RETRY = 300             # after a connection that failed on the way


class Orbit:
    late = unsure = None    # seconds, for an orbit corrected by what this station heard

    def __init__(self, name, sat):
        self.name, self.sat, self.norad = name, sat, sat.satnum
        self.epoch = (sat.jdsatepoch - 2440587.5 + sat.jdsatepochF) * 86400

    @classmethod
    def from_tle(cls, one, two, name=None):
        for line in (one, two):
            total = sum(1 if c == "-" else int(c) if c.isdigit() else 0 for c in line[:68]) % 10
            if len(line) < 69 or line[68] != str(total):
                raise ValueError(f"Line {line[:1]} fails its checksum, so a character is missing or changed.")
        sat = Satrec.twoline2rv(one, two, WGS72)
        return cls(name or f"Satellite {sat.satnum}", sat)

    @classmethod
    def from_csv(cls, text):
        """Every orbit in a CelesTrak CSV file."""
        found = []
        for fields in omm.parse_csv(io.StringIO(text)):
            sat = Satrec()
            omm.initialize(sat, {**BOOKKEEPING, **fields})
            found.append(cls(fields["OBJECT_NAME"], sat))
        return found

    @classmethod
    def from_file(cls, text):
        """Every orbit in a CelesTrak CSV or a file of two-line element sets."""
        if "MEAN_MOTION" in text.split("\n", 1)[0]:
            return cls.from_csv(text)
        lines, found = [line.rstrip() for line in text.splitlines()], []
        for i in range(len(lines) - 1):
            if lines[i].startswith("1 ") and lines[i + 1].startswith("2 "):
                name = lines[i - 1].removeprefix("0 ").strip() if i and not lines[i - 1].startswith("2 ") else None
                try:
                    found.append(cls.from_tle(lines[i], lines[i + 1], name))
                except ValueError:
                    continue
        if not found:
            raise ValueError("There are no orbits in that file.")
        return found

    def look(self, station, t):
        """Azimuth and elevation in degrees, distance in km, and Doppler as a ratio. None once the orbit fails."""
        day = t / 86400
        error, r, v = self.sat.sgp4(2440587.5 + day // 1, day % 1)
        if error:
            return None
        # Sidereal time, IAU 1982, turning the orbit's frame into one fixed to the ground.
        c = (2440587.5 + day - 2451545.0) / 36525
        g = (67310.54841 + (876600 * 3600 + 8640184.812866) * c + 0.093104 * c * c - 6.2e-6 * c ** 3) % 86400 * 2 * pi / 86400
        x, y, z = r[0] * cos(g) + r[1] * sin(g), r[1] * cos(g) - r[0] * sin(g), r[2]
        vx = v[0] * cos(g) + v[1] * sin(g) + SPIN * y
        vy = v[1] * cos(g) - v[0] * sin(g) - SPIN * x
        lat, lon = radians(station.lat), radians(station.lon)
        e2 = FLAT * (2 - FLAT)
        n = RADIUS / sqrt(1 - e2 * sin(lat) ** 2)
        h = station.height / 1000
        dx = x - (n + h) * cos(lat) * cos(lon)
        dy = y - (n + h) * cos(lat) * sin(lon)
        dz = z - (n * (1 - e2) + h) * sin(lat)
        km = sqrt(dx * dx + dy * dy + dz * dz)
        east = -sin(lon) * dx + cos(lon) * dy
        north = -sin(lat) * (cos(lon) * dx + sin(lon) * dy) + cos(lat) * dz
        up = cos(lat) * (cos(lon) * dx + sin(lon) * dy) + sin(lat) * dz
        rate = (dx * vx + dy * vy + dz * v[2]) / km
        return degrees(atan2(east, north)) % 360, degrees(asin(up / km)), km, -rate / C


def _cache():
    return Path(os.environ.get("PASS_MARGIN_CACHE") or Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "pass-margin")


def fetch(query):
    """CelesTrak CSV for a query such as 'CATNR=25544' or 'GROUP=amateur'. Kept on disk, and the kept copy is used offline."""
    folder = _cache()
    path = folder / (re.sub(r"\W+", "-", query.lower()) + ".csv")
    stop = folder / "ask-again-after"
    now = time.time()
    age = now - path.stat().st_mtime if path.exists() else None
    if age is not None and age < KEEP:
        return path.read_text()
    problem = "The last try at CelesTrak failed, so it was not asked again yet"
    if not (stop.exists() and now < float(stop.read_text())):
        try:
            request = urllib.request.Request(URL.format(query), headers={"User-Agent": "pass-margin"})
            with urllib.request.urlopen(request, timeout=30) as reply:
                text = reply.read().decode()
            folder.mkdir(parents=True, exist_ok=True)
            if "MEAN_MOTION" not in text.split("\n", 1)[0]:
                raise LookupError(f"CelesTrak has no orbit for {query}.")
            part = path.with_suffix(f".{os.getpid()}")
            part.write_text(text)
            part.replace(path)
            stop.unlink(missing_ok=True)
            return text
        except (OSError, urllib.error.URLError) as error:
            folder.mkdir(parents=True, exist_ok=True)
            stop.write_text(str(now + (WAIT if isinstance(error, urllib.error.HTTPError) else RETRY)))
            problem = f"CelesTrak could not be read ({error})"
    if age is not None:
        return path.read_text()
    raise ConnectionError(f"{problem}, and there is no saved orbit for {query}.")


def satnogs():
    """Orbits of the satellites SatNOGS follows, as two-line element sets. Kept on disk for 6 hours."""
    path = _cache() / "satnogs.tle"
    age = time.time() - path.stat().st_mtime if path.exists() else None
    if age is None or age > KEEP:
        try:
            request = urllib.request.Request(SATNOGS, headers={"User-Agent": "pass-margin"})
            with urllib.request.urlopen(request, timeout=60) as reply:
                rows = json.load(reply)
            text = "".join(f"{r['tle0'].removeprefix('0 ').strip()}\n{r['tle1']}\n{r['tle2']}\n" for r in rows)
            path.parent.mkdir(parents=True, exist_ok=True)
            part = path.with_suffix(f".{os.getpid()}")
            part.write_text(text)
            part.replace(path)
        except (OSError, ValueError, KeyError) as error:
            if age is None:
                raise ConnectionError(f"SatNOGS could not be read ({error}).") from error
    return path.read_text()


def orbits(numbers):
    """Current orbits by catalog number. Amateur satellites come from one shared file. One that cannot be loaded is left out with a warning."""
    numbers = set(numbers)
    found = {}
    if len(numbers) > 1:
        found = {o.norad: o for o in Orbit.from_csv(fetch("GROUP=amateur")) if o.norad in numbers}
    problem = None
    for n in sorted(numbers - set(found)):
        try:
            found[n] = Orbit.from_csv(fetch(f"CATNR={int(n)}"))[0]
        except (LookupError, ConnectionError) as error:
            problem = error
            warnings.warn(f"Left out satellite {n}. {error.args[0]}", stacklevel=2)
    if problem and not found:
        raise problem
    return found
