"""Makes a recording of a pass, with noise, a station that never moves, and the signal following its Doppler."""
import struct

import numpy as np


def simulate(path, orbit, station, start, seconds, hz, rate=48000, offset=0.0, snr=20.0, kind="carrier", baud=9600,
             late=0.0, local=True, seed=1, stamp=True, bursts=False, sent=None):
    """snr is the signal's strength over noise in 1 Hz, dBHz. sent is a list of levels, 1 and -1, to send over and over in place of random ones."""
    rng = np.random.default_rng(seed)
    n = int(seconds * rate)
    block = rate  # one second at a time
    phase = 0.0
    out = np.empty((n, 2), np.int16)
    amplitude = 10 ** (snr / 20) / np.sqrt(rate)
    filtered = 0.0
    for i in range(0, n, block):
        m = min(block, n - i)
        t = start - late + (i + np.arange(0, m + 1, max(1, m // 10))) / rate
        d = np.interp(np.arange(m) / rate, t - t[0], [orbit.look(station, x)[3] * hz for x in t]) + offset
        noise = (rng.standard_normal(m) + 1j * rng.standard_normal(m)) / np.sqrt(2)
        if kind == "fsk":
            bits = np.repeat(rng.integers(0, 2, m * baud // rate + 2) * 2 - 1, rate // baud)[:m] if sent is None else np.asarray(sent)[(i + np.arange(m)) * baud // rate % len(sent)]
            d = d + bits * baud / 4
        turn = phase + 2 * np.pi * np.cumsum(d) / rate
        phase = turn[-1] % (2 * np.pi)
        s = np.exp(1j * turn)
        if kind == "bpsk":
            s = s * (np.repeat(rng.integers(0, 2, m * baud // rate + 2) * 2 - 1, rate // baud)[:m])
        if bursts and (i // block) % 10 > 1:
            s = s * 0
        x = noise + amplitude * s
        if local:
            x += 3 * amplitude * np.exp(2j * np.pi * -7000 * (i + np.arange(m)) / rate)
        x = x / 12
        out[i:i + m, 0] = np.clip(x.real, -1, 1) * 32000
        out[i:i + m, 1] = np.clip(x.imag, -1, 1) * 32000
    body = out.tobytes()
    chunks = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 2, rate, rate * 4, 4, 16)
    if stamp:
        from datetime import datetime, timezone
        b = datetime.fromtimestamp(start, timezone.utc)
        when = struct.pack("<8H", b.year, b.month, b.isoweekday() % 7, b.day, b.hour, b.minute, b.second, b.microsecond // 1000)
        chunks += b"auxi" + struct.pack("<I", 68) + when + when + struct.pack("<I", int(hz)) + b"\0" * 32
    chunks += b"data" + struct.pack("<I", len(body)) + body
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WAVE" + chunks)
