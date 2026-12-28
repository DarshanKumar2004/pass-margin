"""Reads the data frames in a recording.

Nothing has to be given: it tries each common way small satellites send, and a frame counts only if its own checksum is
right. Works on I and Q samples, and on the sound of an FM or SSB receiver.
"""
import re
from dataclasses import dataclass
from typing import Optional

import numpy as np

from .fec import CCSDS, golay, reed_solomon, viterbi
from .identify import spectrum
from .recording import Recording, open_recording

_CRC = np.zeros(256, np.uint16)
for _i in range(256):
    _c = _i
    for _ in range(8):
        _c = _c >> 1 ^ (0x8408 if _c & 1 else 0)
    _CRC[_i] = _c
_CRC = [int(c) for c in _CRC]


def crc(data):
    c = 0xFFFF
    for b in data:
        c = c >> 8 ^ _CRC[(c ^ b) & 255]
    return c ^ 0xFFFF


def crc_usb(data):
    c = 0xFFFF
    for b in data:
        c ^= b
        for _ in range(8):
            c = c >> 1 ^ (0xA001 if c & 1 else 0)
    return c ^ 0xFFFF


def smooth(x, n):
    """The mean of n samples around each one."""
    n = max(1, int(n))
    if n == 1:
        return x
    s = np.concatenate([np.zeros(1, x.dtype), np.cumsum(x, dtype=np.complex128 if np.iscomplexobj(x) else np.float64)])
    i = np.arange(len(x))
    a, b = np.clip(i - n // 2, 0, len(x)), np.clip(i - n // 2 + n, 0, len(x))
    return (s[b] - s[a]) / n


def symbols(y, rate, baud, over=80):
    """Samples y, already through its matched filter, once per symbol. The clock is the line at the baud rate in its power."""
    t = np.arange(len(y))
    e = np.abs(y) ** 2
    c = smooth((e - smooth(e, over * rate / baud)) * np.exp(-2j * np.pi * ((t * (baud / rate)) % 1)), over * rate / baud)
    phase = t * (baud / rate) + np.unwrap(np.angle(c)) / (2 * np.pi)
    phase = np.maximum.accumulate(phase)
    at = np.interp(np.arange(np.ceil(phase[0]), np.floor(phase[-1])), phase, t)
    i = np.minimum(at.astype(np.int64), len(y) - 2)
    f = at - i
    return y[i] * (1 - f) + y[i + 1] * f, at


def same(levels):
    """NRZI: 1 where the level stays, 0 where it changes."""
    b = levels > 0
    return np.concatenate([[0], (b[1:] == b[:-1])]).astype(np.uint8)


def unscramble(b):
    """G3RUH: x^17 + x^12 + 1."""
    out = b.copy()
    out[12:] ^= b[:-12]
    out[17:] ^= b[:-17]
    return out


FLAG = np.array([0, 1, 1, 1, 1, 1, 1, 0], np.uint8)


def _address(d):
    """Whether these bytes start with two AX.25 addresses."""
    return len(d) >= 15 and not any(c & 1 for c in d[:13]) and all(
        re.fullmatch(r"[A-Z0-9-]{1,6} *", "".join(chr(c >> 1) for c in d[i: i + 6]), re.I) for i in (0, 7))


def hdlc(bits, least=17, most=1100, check=crc, sure=False):
    """Frames between flags with a right checksum, as (first bit, bytes).

    Noise makes so many tries that a 16-bit checksum comes out right now and then. So unless a sync word came first
    (sure), a frame also needs callsigns, or two flags in a row on one side, as transmitters send them.
    """
    if len(bits) < 200:
        return
    c = np.concatenate([[0], np.cumsum(bits, dtype=np.int64)])
    ones = c[6:] - c[:-6]                                     # ones in six bits from each place
    n = len(bits) - 7
    flags = np.nonzero((bits[:n] == 0) & (ones[1:n + 1] == 6) & (bits[7:7 + n] == 0))[0]
    gaps = np.diff(flags)
    for j in np.nonzero((gaps >= least * 8 + 8) & (gaps <= most * 10))[0]:
        b = bits[flags[j] + 8: flags[j + 1]]
        zero = np.nonzero(np.concatenate([[0], b]) == 0)[0]   # zeros, with the one that ends the flag
        runs = np.diff(np.concatenate([zero, [len(b) + 1]])) - 1
        if runs.max() > 5:
            continue
        stuffed = zero[1:][runs[:-1] == 5] - 1                # a zero after five ones was put in
        data = np.delete(b, stuffed)
        if len(data) % 8 or len(data) < least * 8:
            continue
        data = np.packbits(data, bitorder="little").tobytes()
        if check(data[:-2]) == int.from_bytes(data[-2:], "little") and (sure or _address(data) or any(
                0 <= k < len(gaps) and gaps[k] in (7, 8) for k in (j - 1, j + 1))):
            yield int(flags[j]), data[:-2]


def _marks(bits, word, n, wrong):
    """Where a sync word of n bits comes, either way up, as (place after it, 1 if upside down)."""
    want = np.array([word >> n - 1 - i & 1 for i in range(n)], np.int8) * 2 - 1
    if len(bits) < n:
        return
    fit = np.correlate(bits.astype(np.int32) * 2 - 1, want.astype(np.int32), "valid")
    for i in np.nonzero(np.abs(fit) >= n - 2 * wrong)[0]:
        yield int(i) + n, int(fit[i] < 0)


def ax100(bits):
    """GomSpace AX100 with a Golay length field, CCSDS scrambling and Reed-Solomon."""
    for at, turned in _marks(bits, 0x930B51DE, 32, 4):
        head = bits[at: at + 24] ^ turned
        if len(head) < 24:
            continue
        size = golay(int("".join(map(str, head)), 2))
        if size is None or not 32 < size & 255 <= 255:
            continue
        size &= 255
        data = bits[at + 24: at + 24 + size * 8] ^ turned
        if len(data) == size * 8:
            found = reed_solomon((np.packbits(data) ^ CCSDS[:size]).tobytes())
            if found:
                yield at, found[0]


def ax100_rs(bits):
    """GomSpace AX100 in its Reed-Solomon mode, already unscrambled."""
    for at, turned in _marks(bits, 0x930B51DE, 32, 4):
        data = np.packbits(bits[at: at + 256 * 8] ^ turned).tobytes()
        if data and 33 < data[0] <= len(data):
            found = reed_solomon(data[1: data[0]])
            if found:
                yield at, found[0]


def ax5043(bits, most=4000):
    """AX5043 with its error correction on: rate 1/2, mixed in blocks of 4 by 4, with HDLC inside."""
    for at, turned in _marks(bits, 0x8AE68AE6, 32, 4):
        b = bits[at - 32: at - 32 + most] ^ turned
        b = b[: len(b) // 16 * 16].reshape(-1, 4, 4).transpose(0, 2, 1).ravel().copy()
        b[::2] ^= 1
        for i, data in hdlc(viterbi(b), least=8, check=crc_usb, sure=True):
            yield at + 2 * i, data


def fsk(x, rate, baud, level=128):
    sps = rate / baud
    y = smooth(x, round(sps * 0.9))
    if level:
        y = y - smooth(y, level * sps)
    return symbols(y, rate, baud)


def tones(x, rate, baud, low=1200, high=2200):
    t = np.arange(len(x)) / rate
    n = round(rate / baud)
    return np.abs(smooth(x * np.exp(-2j * np.pi * high * t), n)) - np.abs(smooth(x * np.exp(-2j * np.pi * low * t), n))


def bpsk(x, rate, baud, block=0.25):
    """Complex x near 0 Hz. Whether each symbol is like the one before, which is all that NRZI needs."""
    sps = rate / baud
    n = 2 ** int(np.ceil(np.log2(rate * block)))
    k = len(x) // (n // 2) - 1
    if k < 1:
        return None
    f = np.fft.fftfreq(2 * n, 1 / rate)
    centre, found = [], []
    for j in range(k):                                        # the square of BPSK has a line at twice the carrier
        s = np.abs(np.fft.fft(x[j * n // 2: j * n // 2 + n] ** 2 * np.hanning(n), 2 * n))
        s[np.abs(f) > baud * 1.2] = 0
        centre.append(j * n / 2 + n / 2)
        found.append(f[int(s.argmax())] / 2)
    drift = np.interp(np.arange(len(x)), centre, found)
    y = smooth(x * np.exp(-2j * np.pi * np.cumsum(drift) / rate), round(sps))
    y, at = symbols(y, rate, baud)
    z = y[1:] * np.conj(y[:-1])
    return np.concatenate([[0], z.real > 0]).astype(np.uint8), at


def _tries(x, rate):
    """Every way of reading x, as (name, bits, sample of each bit, whether to look for the coded formats too)."""
    audio = not np.iscomplexobj(x)
    heard = {}

    def fm(half):                                             # what an FM receiver would put out, through a filter this wide
        if audio:
            return x
        if half not in heard:
            z = band(x, rate, half)
            heard[half] = np.angle(z[1:] * np.conj(z[:-1]))
        return heard[half]
    for baud in BAUDS:
        if rate / baud < 2.4:
            continue
        for level in (128, 0):                                # following the middle level, or trusting it to be zero
            y, at = fsk(fm(max(3000, 1.1 * baud)), rate, baud, level)
            yield f"FSK {baud}", same(y), at, (y > 0).astype(np.uint8)
    d = tones(fm(7000), rate, 1200)
    y, at = symbols(d - smooth(d, 128 * rate / 1200), rate, 1200)
    yield "AFSK 1200", same(y), at, None
    if audio:                                                 # the sound of an SSB receiver
        t = np.arange(len(x)) / rate
        for baud, carrier in ((1200, 1500), (1200, 12000), (9600, 12000)):
            if carrier + baud / 2 < rate / 2:
                r = bpsk(smooth(x * np.exp(-2j * np.pi * carrier * t), rate / baud / 2), rate, baud)
                if r:
                    yield f"BPSK {baud}", *r, None
    else:
        for baud in (1200, 9600):
            r = bpsk(band(x, rate, baud * 1.2), rate, baud)
            if r:
                yield f"BPSK {baud}", *r, None


BAUDS = (1200, 2400, 4800, 9600, 19200)


def band(z, rate, half):
    """z with everything further than half from the middle taken out."""
    n = 2 ** int(np.ceil(np.log2(len(z))))
    f = np.fft.fft(z, n)
    f[np.abs(np.fft.fftfreq(n, 1 / rate)) > half] = 0
    return np.fft.ifft(f)[: len(z)].astype(np.complex64)


def decode(x, rate):
    """Frames in samples held in memory, as (seconds, bytes, how it was sent). Real samples are taken as a receiver's sound."""
    x = np.asarray(x)
    if not np.iscomplexobj(x):
        x = x - x.mean()
    out = []

    def add(way, i, data, at):
        when = float(at[min(i, len(at) - 1)]) / rate
        if not any(d == data and abs(w - when) < 0.05 for w, d, _ in out):
            out.append((when, data, way))
    if len(x) < 0.02 * rate:
        return out
    for way, bits, at, raw in _tries(x, rate):
        for i, data in hdlc(bits):
            add(way, i, data, at)
        plain = unscramble(bits)
        for i, data in hdlc(plain):
            add(way + " G3RUH", i, data, at)
        if raw is not None:
            for kind, find, b in (("AX100", ax100, raw), ("AX100 RS", ax100_rs, unscramble(raw)), ("AX5043", ax5043, raw)):
                for i, data in find(b):
                    add(f"{way} {kind}", i, data, at)
    return sorted(out)


def follow(rec, expected=None, reach=6000, row=0.25, wide=9000):
    """Where the strongest signal is over time, in Hz from the tuning, as a function of seconds into the recording.

    expected, a function of the same kind, keeps the search within reach of where a known satellite should be.
    """
    sp = spectrum(rec, 0.0, 250, row, clip=1e6)  # at full height, or the middle of a strong signal is lost
    f = sp.low + np.arange(sp.z.shape[1]) * sp.step
    n = max(1, int(wide / sp.step))
    total = np.array([smooth(z.astype(float), n) for z in sp.z]) * n / np.sqrt(n)
    if expected:
        total[np.abs(f[None, :] - np.array([expected(t) for t in sp.times])[:, None]) > reach] = -np.inf
    best = total.argmax(axis=1)
    loud = total[np.arange(len(best)), best]
    good = np.nonzero(loud > 8)[0]
    if not len(good):
        return None
    where = []
    for r in good:
        near = np.abs(f - f[best[r]]) < wide / 2 + 1500
        power = np.maximum(sp.z[r][near] - 1, 0)
        where.append((power * f[near]).sum() / power.sum() if power.sum() else f[best[r]])
    where = np.array(where)
    calm = np.array([np.median(where[max(0, i - 2): i + 3]) for i in range(len(where))])

    def centre(t):
        return np.interp(t, sp.times[good], calm)
    centre.times = sp.times[good]
    return centre


def channel(rec, centre, at, n):
    """n samples from at with centre brought to the middle, at a rate of 48 to 96 thousand a second if the recording is faster."""
    less = max(0, int(np.floor(np.log2(rec.rate / 48000))))
    z = rec.read(at, n)
    t = (at + np.arange(0, len(z) + 64, 64)) / rec.rate
    turn = np.concatenate([[0], np.cumsum(centre(t[:-1] + 32 / rec.rate))]) * 64 / rec.rate
    z = z * np.exp(-2j * np.pi * (np.interp(np.arange(len(z)), np.arange(len(turn)) * 64, turn) % 1)).astype(np.complex64)
    if not less:
        return z, rec.rate
    size = 2 ** (less + 12)
    keep, edge = size >> less, size // 4
    out = []
    padded = np.concatenate([np.zeros(edge, np.complex64), z, np.zeros(size, np.complex64)])
    for i in range(0, len(z), size - 2 * edge):               # overlapping blocks, each cut down in frequency
        s = np.fft.fft(padded[i: i + size])
        s = np.concatenate([s[: keep // 2], s[-keep // 2:]]) / 2 ** less
        out.append(np.fft.ifft(s)[edge >> less: (size - edge) >> less])
    return np.concatenate(out)[: len(z) >> less].astype(np.complex64), rec.rate / 2 ** less


@dataclass
class Frame:
    at: float                       # seconds into the recording
    data: bytes                     # without its checksum
    way: str                        # how it was sent, such as "FSK 9600 G3RUH"
    time: Optional[float] = None    # Unix seconds, if the recording says when it began

    @property
    def calls(self):
        """(from, to) for an AX.25 frame with proper addresses, or None."""
        d = self.data
        if self.way.split()[-1] in ("AX100", "RS") or not _address(d):
            return None
        return call(d[7:14]), call(d[:7])

    @property
    def text(self):
        """The words in it, such as a name or a callsign: runs of at least six characters that can be printed."""
        return " ".join(w.decode() for w in re.findall(rb"[ -~]{6,}", self.payload))

    @property
    def payload(self):
        """What follows the addresses in an AX.25 frame, or the whole frame."""
        if not self.calls:
            return self.data
        end = 14
        while not self.data[end - 1] & 1 and end + 7 <= len(self.data) and end < 70:
            end += 7
        return self.data[end + (2 if self.data[end: end + 1] == b"\x03" else 1):]


def call(b):
    return "".join(chr(c >> 1) for c in b[:6]).strip() + (f"-{b[6] >> 1 & 15}" if b[6] >> 1 & 15 else "")


def read_frames(source, expected=None, progress=None):
    """Every frame in a recording, given as a path or an open one. expected says where to look, as in follow()."""
    rec = source if isinstance(source, Recording) else open_recording(source)
    audio = rec.channels == 1
    centre = None if audio else follow(rec, expected)
    if not audio and centre is None:
        return []
    out, size, lap = [], int(20 * rec.rate), int(4 * rec.rate)
    for at in range(0, max(1, rec.count - lap), size - lap):
        if not audio and not ((centre.times > at / rec.rate - 1) & (centre.times < (at + size) / rec.rate + 1)).any():
            continue                                          # nothing but noise here
        x, rate = (rec.read(at, size), rec.rate) if audio else channel(rec, centre, at, size)
        for when, data, way in decode(x, rate):
            when += at / rec.rate
            if not any(f.data == data and abs(f.at - when) < 0.05 for f in out):
                out.append(Frame(round(when, 3), data, way, rec.start + when if rec.start else None))
        if progress:
            progress(min(1.0, (at + size) / rec.count))
    return sorted(out, key=lambda f: f.at)


def heard_from(orbit, station, hz, rec):
    """Where to look in a recording for a satellite sending on hz, as read_frames() takes it."""
    def expected(t):
        look = orbit.look(station, rec.start + t)
        return hz * (1 + (look[3] if look else 0)) - rec.hz
    return expected


def from_kiss(data):
    """The frames in a KISS file, from this or from other software."""
    parts = [p.replace(b"\xdb\xdc", b"\xc0").replace(b"\xdb\xdd", b"\xdb") for p in bytes(data).split(b"\xc0") if len(p) > 1 and not p[0] & 15]
    return [Frame(float(i), p[1:], "KISS") for i, p in enumerate(parts)]


def kiss(frames):
    """The frames as a KISS file, which other telemetry software reads."""
    return b"".join(b"\xc0\x00" + f.data.replace(b"\xdb", b"\xdb\xdd").replace(b"\xc0", b"\xdb\xdc") + b"\xc0" for f in frames)
