"""The error-correcting codes that common CubeSat radios use, worked out from their published definitions."""
import numpy as np

# ---- Reed-Solomon (255, 223), the CCSDS code in its conventional basis
_EXP, _LOG = [0] * 512, [0] * 256
_x = 1
for _i in range(255):
    _EXP[_i] = _EXP[_i + 255] = _x
    _LOG[_x] = _i
    _x <<= 1
    if _x & 256:
        _x ^= 0x187
ROOTS, FIRST, STEP = 32, 112, 11
_POWER = np.array([[_EXP[(FIRST + j) * STEP * (254 - i) % 255] for i in range(255)] for j in range(ROOTS)])
_LOGS = np.array(_LOG)
_EXPS = np.array(_EXP)


def _mul(a, b):
    return _EXP[_LOG[a] + _LOG[b]] if a and b else 0


def reed_solomon(data):
    """Corrects up to 16 wrong bytes. data ends in 32 check bytes. Returns (data without them, bytes corrected), or None."""
    n = len(data)
    if not ROOTS < n <= 255:
        return None
    block = np.frombuffer(bytes(255 - n) + bytes(data), np.uint8)
    use = np.nonzero(block)[0]
    syndromes = [int(np.bitwise_xor.reduce(_EXPS[_LOGS[block[use]] + _LOGS[_POWER[j, use]]])) if len(use) else 0 for j in range(ROOTS)]
    if not any(syndromes):
        return bytes(data[:-ROOTS]), 0
    c, b, size, m, last = [1], [1], 0, 1, 1                   # Berlekamp and Massey
    for k in range(ROOTS):
        d = syndromes[k]
        for i in range(1, size + 1):
            if i < len(c):
                d ^= _mul(c[i], syndromes[k - i])
        if not d:
            m += 1
            continue
        f = _EXP[(_LOG[d] - _LOG[last]) % 255]
        t = c[:]
        c = c + [0] * (len(b) + m - len(c))
        for i, v in enumerate(b):
            c[i + m] ^= _mul(f, v)
        if 2 * size <= k:
            size, b, last, m = k + 1 - size, t, d, 1
        else:
            m += 1
    while c and not c[-1]:
        c.pop()
    if size > ROOTS // 2 or len(c) - 1 != size:
        return None
    even = [0] * ROOTS                                        # Forney's error evaluator
    for i, v in enumerate(c):
        for j in range(ROOTS - i):
            even[i + j] ^= _mul(v, syndromes[j])
    fixed, found = bytearray(block.tobytes()), 0
    for at in range(255):
        turn = -STEP * (254 - at) % 255                       # the inverse of this place's locator, as a power
        if _at(c, turn):
            continue
        slope = 0
        for i in range(1, len(c), 2):
            if c[i]:
                slope ^= _EXP[(_LOG[c[i]] + turn * (i - 1)) % 255]
        top = _at(even, turn)
        if not slope or at < 255 - n:
            return None
        if top:
            fixed[at] ^= _EXP[(_LOG[top] - _LOG[slope] + turn * (FIRST - 1)) % 255]
        found += 1
    if found != size:
        return None
    return bytes(fixed[255 - n: -ROOTS]), found


def _at(poly, power):
    v = 0
    for i, p in enumerate(poly):
        if p:
            v ^= _EXP[(_LOG[p] + power * i) % 255]
    return v


# ---- Golay (24, 12): twelve check bits, then twelve bits of data
_ROWS = (0x8ed, 0x1db, 0x3b5, 0x769, 0xed1, 0xda3, 0xb47, 0x68f, 0xd1d, 0xa3b, 0x477, 0xffe)
_WORDS = np.arange(4096)
_CODES = _WORDS.copy()
for _i, _r in enumerate(_ROWS):
    _CODES |= (np.bitwise_count(_WORDS & _r).astype(np.int64) & 1) << (23 - _i)


def golay(word):
    """The twelve bits in a 24-bit word with up to 3 wrong, or None."""
    wrong = np.bitwise_count(_CODES ^ word)
    i = int(wrong.argmin())
    return i if wrong[i] <= 3 else None


# ---- the CCSDS scrambling sequence, x^8 + x^7 + x^5 + x^3 + 1
def _sequence(n):
    s, out = [1] * 8, []
    for _ in range(n * 8):
        out.append(s[0])
        s = s[1:] + [s[0] ^ s[3] ^ s[5] ^ s[7]]
    return np.packbits(out)


CCSDS = _sequence(255)


def viterbi(bits, polynomials=(0o31, 0o27), length=5):
    """Undoes a rate 1/2 convolutional code on hard bits."""
    states = 1 << length - 1
    s = np.arange(states)
    came = np.array([s >> 1, s >> 1 | states >> 1])           # the two states before each one; the newest bit is the lowest
    register = np.array([c << 1 | s & 1 for c in came])
    out = [np.bitwise_count(register & p) & 1 for p in polynomials]
    cost = np.zeros(states, np.int64)
    pairs = np.asarray(bits[: len(bits) // 2 * 2]).reshape(-1, 2)
    chosen = np.zeros((len(pairs), states), np.uint8)
    for k, (a, b) in enumerate(pairs):
        both = cost[came] + (out[0] != a) + (out[1] != b)
        chosen[k] = both[1] < both[0]
        cost = both.min(axis=0)
    state, back = int(cost.argmin()), np.zeros(len(pairs), np.uint8)
    for k in range(len(pairs) - 1, -1, -1):
        back[k] = state & 1
        state = int(came[chosen[k, state], state])
    return back
