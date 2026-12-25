"""Reads radio recordings, and works out when they started and what they were tuned to from the file itself."""
import re
import struct
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import numpy as np

_KINDS = {  # name: (dtype, offset, scale)
    "u8": (np.uint8, 127.5, 127.5), "i8": (np.int8, 0, 128.0), "i16": (np.int16, 0, 32768.0),
    "i32": (np.int32, 0, 2147483648.0), "f32": (np.float32, 0, 1.0),
}
_RAW = {"cu8": "u8", "cs8": "i8", "c8": "i8", "cs16": "i16", "c16": "i16", "cf32": "f32", "fc32": "f32", "cfile": "f32", "c32": "f32", "raw": "f32"}


@dataclass
class Recording:
    path: Path
    rate: float
    channels: int               # 2 is I and Q, 1 is audio from an SSB receiver
    kind: str
    offset: int                 # where the samples start, bytes
    count: int                  # samples in time
    start: Optional[float] = None   # Unix seconds
    hz: Optional[float] = None      # what the receiver was tuned to
    zone: str = ""                  # "utc" when the file says so, otherwise "unknown"

    @property
    def seconds(self):
        return self.count / self.rate

    def read(self, at, n):
        dtype, zero, scale = _KINDS[self.kind]
        size = np.dtype(dtype).itemsize * self.channels
        with open(self.path, "rb") as f:
            f.seek(self.offset + at * size)
            x = np.frombuffer(f.read(n * size), dtype=dtype)
        x = (x.astype(np.float32) - zero) / scale
        if self.channels == 2:
            return x[: len(x) // 2 * 2].view(np.complex64)
        return x


def from_name(name):
    """Start time, tuning and time zone from names that SDR programs give their files. None for what is not there."""
    t = hz = None
    zone = "unknown"
    for pattern, order in ((r"(?<!\d)(20\d\d)[-_]?(\d\d)[-_]?(\d\d)[-_T ]?(\d\d)[-_:h]?(\d\d)[-_:m]?(\d\d)(?!\d)(Z?)", "ymdHMS"),
                           (r"(?<!\d)(\d\d)-(\d\d)-(\d\d)[_ ](\d\d)-(\d\d)-(20\d\d)(?!\d)(Z?)", "HMSdmy")):
        m = re.search(pattern, name)
        if m:
            v = dict(zip(order, map(int, m.groups()[:6])))
            try:
                t = datetime(v["y"], v["m"], v["d"], v["H"], v["M"], v["S"], tzinfo=timezone.utc).timestamp()
            except ValueError:
                continue
            if m.group(7) or name.lower().startswith("gqrx"):  # gqrx names its files in UTC
                zone = "utc"
            name = name[: m.start()] + " " + name[m.end():]
            break
    m = re.search(r"(?<![\d.])(\d+(?:\.\d+)?) ?(hz|khz|mhz)", name, re.I)
    if m:
        hz = float(m.group(1)) * {"hz": 1, "khz": 1e3, "mhz": 1e6}[m.group(2).lower()]
    else:
        m = re.search(r"(?<!\d)(\d{8,10})(?!\d)", name)
        if m:
            hz = float(m.group(1))
    return t, (hz if hz and 1e6 <= hz <= 2e10 else None), zone


def _system_time(raw):
    y, mo, _, d, h, mi, s, ms = struct.unpack("<8H", raw)
    try:
        return datetime(y, mo, d, h, mi, s, ms * 1000, tzinfo=timezone.utc).timestamp()
    except ValueError:
        return None


def open_recording(path, rate=None, start=None, hz=None, kind=None):
    """Opens a WAV file, or raw samples such as .cf32 with a sample rate. Values given here win over what the file says."""
    path = Path(path)
    t, tuned, zone = from_name(path.name)
    size = path.stat().st_size
    with open(path, "rb") as f:
        head = f.read(12)
        if head[:4] in (b"RIFF", b"RF64") and head[8:12] == b"WAVE":
            fmt = data = None
            big = None
            while True:
                chunk = f.read(8)
                if len(chunk) < 8:
                    break
                name, n = chunk[:4], struct.unpack("<I", chunk[4:])[0]
                at = f.tell()
                if name == b"ds64":
                    big = struct.unpack("<Q", f.read(16)[8:])[0]
                elif name == b"fmt ":
                    fmt = f.read(min(n, 40))
                elif name == b"auxi" and n >= 36:  # SDR#, HDSDR and others write the time in UTC and the tuning here
                    raw = f.read(36)
                    began, center = _system_time(raw[:16]), struct.unpack("<I", raw[32:36])[0]
                    if began:
                        t, zone = began, "utc"
                    if center > 1e6:
                        tuned = float(center)
                elif name == b"data":
                    if n in (0, 0xFFFFFFFF) or at + n > size:
                        n = big or size - at  # still being written, or longer than the format can say
                    data = (at, min(n, size - at))
                f.seek(at + n + n % 2)
            if not fmt or not data:
                raise ValueError(f"{path.name} is not a complete WAV file.")
            code, channels, fs, _, _, bits = struct.unpack("<HHIIHH", fmt[:16])
            if code == 0xFFFE:
                code = struct.unpack("<H", fmt[24:26])[0]
            found = {(1, 8): "u8", (1, 16): "i16", (1, 32): "i32", (3, 32): "f32"}.get((code, bits))
            if not found or channels not in (1, 2):
                raise ValueError(f"{path.name} holds {channels} channels of {bits}-bit samples, which this cannot read.")
            rate = rate or fs
        else:
            found = kind or _RAW.get(path.suffix.lower().lstrip("."))
            if not found:
                raise ValueError(f"{path.name} is not a WAV file, and its ending does not say what kind of samples it holds.")
            if not rate:
                m = re.search(r"(?<!\d)(\d+(?:\.\d+)?) ?(k|m)?(?:sps|s/s)", path.name, re.I)
                rate = float(m.group(1)) * {"k": 1e3, "m": 1e6}.get((m.group(2) or "").lower(), 1) if m else None
            if not rate and path.name.lower().startswith("gqrx"):
                m = re.search(r"gqrx_\d+_\d+_\d+_(\d+)_", path.name)
                rate = float(m.group(1)) if m else None
            if not rate:
                raise ValueError(f"{path.name} has no header, so give its sample rate.")
            channels, data = 2, (0, size)
    count = data[1] // (np.dtype(_KINDS[found][0]).itemsize * channels)
    if start is not None:
        t, zone = getattr(start, "timestamp", lambda: start)(), "utc"
    return Recording(path, float(rate), channels, found, data[0], count, t, float(hz) if hz else tuned, zone if t is not None else "")
