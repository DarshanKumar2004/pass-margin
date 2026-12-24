"""The station: where it is, and what it receives with."""
import json
import os
import socket
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Optional, Tuple

from .link import ANTENNAS, PLACES


@dataclass(frozen=True)
class Station:
    lat: float
    lon: float
    height: float = 0.0            # meters
    antenna: str = "yagi3"         # whip, turnstile, yagi3, yagi7, crossed
    place: str = "residential"     # city, residential, rural
    cable_loss: float = 2.0        # dB
    receiver_nf: float = 6.0       # dB
    other_loss: float = 1.0        # dB, pointing and the rest
    min_elevation: float = 0.0     # degrees
    preamp: Optional[Tuple[float, float]] = None  # gain and noise figure, dB
    tracks_doppler: bool = True

    def __post_init__(self):
        if not (-90 <= self.lat <= 90 and -180 <= self.lon <= 180):
            raise ValueError("Latitude must be within 90 and longitude within 180 degrees.")
        if self.antenna not in ANTENNAS:
            raise ValueError(f"Unknown antenna {self.antenna!r}. Use one of {', '.join(ANTENNAS)}.")
        if self.place not in PLACES:
            raise ValueError(f"Unknown place {self.place!r}. Use one of {', '.join(PLACES)}.")

    @staticmethod
    def path():
        return Path(os.environ.get("PASS_MARGIN_STATION")
                    or Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "pass-margin" / "station.json")

    @classmethod
    def here(cls, **changes):
        """The saved station, or the position from a GPS receiver through gpsd. Nothing has to be typed in."""
        path = cls.path()
        if path.exists():
            saved = json.loads(path.read_text())
            if saved.get("preamp"):
                saved["preamp"] = tuple(saved["preamp"])
            return replace(cls(**saved), **changes)
        position = gps()
        if not position:
            raise LookupError("No saved station, and no GPS position from gpsd. Save one with: pass-margin here LAT LON")
        return cls(**{**position, **changes})

    def save(self):
        path = self.path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(asdict(self), indent=2) + "\n")
        return path


def gps(host="localhost", port=2947, timeout=5.0):
    """Position from gpsd, or None if it is not running or has no fix."""
    import time
    end = time.monotonic() + timeout
    try:
        with socket.create_connection((host, port), timeout=timeout) as s:
            s.sendall(b'?WATCH={"enable":true,"json":true}\n')
            kept = b""
            while time.monotonic() < end:
                s.settimeout(max(0.1, end - time.monotonic()))
                data = s.recv(4096)
                if not data:
                    return None
                *lines, kept = (kept + data).split(b"\n")
                for line in lines:
                    try:
                        report = json.loads(line)
                    except ValueError:
                        continue
                    if report.get("class") == "TPV" and report.get("mode", 0) >= 2 and "lat" in report and "lon" in report:
                        return {"lat": report["lat"], "lon": report["lon"], "height": report.get("altHAE", report.get("alt", 0.0))}
    except OSError:
        pass
    return None
