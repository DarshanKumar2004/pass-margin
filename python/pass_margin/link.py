"""Downlink budget for one instant. Power in dBm, frequency in Hz, distance in km.

Signal and noise are both referred to the antenna terminals, so cable loss counts as noise.
This is the same model as ../../src/link.js, and the tests compare the two.
"""
from dataclasses import dataclass
from math import cos, log10, pi, radians, sin

T0 = 290.0
BOLTZMANN_DBM = -198.599  # dBm per Hz per kelvin


def db(x):
    return 10 * log10(x)


def lin(x):
    return 10 ** (x / 10)


# ITU-R P.372 median man-made noise, c - d log10(MHz). Published up to 250 MHz and extended above that.
PLACES = {"city": (76.8, 27.7), "residential": (72.5, 27.7), "rural": (67.2, 27.7)}
GALAXY = (52, 23)

LORA_SNR = {5: -2.5, 6: -5, 7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20}


def _whip(el):
    c = cos(radians(el))
    return -15.0 if c < 1e-6 else max(-15.0, 2.15 + 20 * log10(max(1e-9, abs(cos(pi / 2 * sin(radians(el))) / c))))


# name: (polarization, gain in dBi toward an elevation in degrees)
ANTENNAS = {
    "whip": ("linear", _whip),
    "turnstile": ("circular", lambda el: 5 + 20 * log10((1 + sin(radians(el))) / 2)),
    "yagi3": ("linear", lambda el: 7.0),
    "yagi7": ("linear", lambda el: 11.0),
    "crossed": ("circular", lambda el: 13.0),
}


def path_loss(km, hz):
    return 32.4478 + 20 * log10(km) + 20 * log10(hz / 1e6)


def antenna_temperature(hz, place):
    return sum(T0 * lin(c - d * log10(hz / 1e6)) for c, d in (PLACES[place], GALAXY))


def system_temperature(hz, station):
    cable = T0 * (lin(station.cable_loss) - 1) + lin(station.cable_loss) * T0 * (lin(station.receiver_nf) - 1)
    if station.preamp:
        gain, nf = station.preamp
        cable = T0 * (lin(nf) - 1) + cable / lin(gain)
    return antenna_temperature(hz, station.place) + cable


def needs(signal):
    """C/N0 the signal needs in dBHz, and how far off frequency it can be in Hz."""
    m, baud = signal.mode, signal.baud
    if m == "lora":
        return LORA_SNR[signal.sf] + db(signal.bw), signal.bw / 4
    if m == "fm":
        return 5 + db(15000), 3000.0
    if m == "afsk":
        return 10 + db(15000), 3000.0
    if m == "ssb":
        return 6 + db(2400), 200.0
    ebno = {"gfsk": 13, "bpsk": 9.6, "coded": 4.5}
    if m not in ebno:
        raise ValueError(f"Unknown mode {m!r}. Use one of lora, gfsk, bpsk, coded, fm, afsk, ssb.")
    if not baud:
        raise ValueError(f"A {m} signal needs a baud rate.")
    return ebno[m] + 2 + db(baud), baud / 4


@dataclass(frozen=True)
class Budget:
    received: float  # dBm at the antenna
    noise: float     # dBm in 1 Hz
    cn0: float       # dBHz
    margin: float    # dB over what the signal needs
    heard: bool


def budget(km, elevation, shift, signal, station):
    polarization, gain = ANTENNAS[station.antenna]
    mismatch = 0 if signal.pol == polarization == "circular" else 3
    received = (30 + db(signal.watts)) - path_loss(km, signal.hz) - mismatch - station.other_loss + gain(max(0.0, elevation))
    noise = BOLTZMANN_DBM + db(system_temperature(signal.hz, station))
    need, tolerance = needs(signal)
    margin = received - noise - need
    return Budget(received, noise, received - noise, margin,
                  margin >= 0 and (station.tracks_doppler or abs(shift) <= tolerance))
