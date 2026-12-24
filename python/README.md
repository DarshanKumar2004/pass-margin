# pass-margin for ground stations

Tells a ground station which satellites it will hear next, then follows them: it points a rotator and corrects a receiver for Doppler through [Hamlib](https://hamlib.github.io). Python 3.9 or later. The only dependency is [`sgp4`](https://pypi.org/project/sgp4/).

```sh
pip install "pass-margin @ git+https://github.com/DarshanKumar2004/pass-margin#subdirectory=python"

pass-margin here 30.22 -92.02 --antenna yagi7   # once; leave out the position to read it from gpsd
pass-margin                                     # what you can hear in the next 12 hours
pass-margin track --rotator localhost:4533 --radio localhost:4532 --forever
```

`track` works with whatever `rotctld` and `rigctld` support. It only receives, and never sets a transmit frequency. If your rotator turns past north, say so with `--az-range 0 450` and it will not unwind in the middle of a pass.

## In your own software

```python
from pass_margin import Station, Rotator, Radio, upcoming, track

station = Station.here()              # the saved station, or gpsd
for p in upcoming(station, hours=12):
    print(p.rise, p.signal.name, f"{p.heard:.0f} s", f"{p.best:+.1f} dB")

track(upcoming(station)[0], Rotator("localhost:4533"), Radio("localhost:4532"),
      on_update=lambda s: print(s.azimuth, s.elevation, s.shift, s.margin))
```

Your own satellite:

```python
from pass_margin import Signal
mine = Signal("My CubeSat", norad=31130, mhz=437.0, mode="gfsk", baud=9600, watts=1)
upcoming(station, [mine])
```

`known(norad)` lists the signals SatNOGS has for any satellite, and a bare catalog number works anywhere a signal name does. Modes are `lora`, `gfsk`, `bpsk`, `coded`, `fm`, `afsk` and `ssb`.

Orbits come from CelesTrak, are kept for 6 hours, and the kept copy is used when the station is offline.

## What to know first

- It gives the same passes and margins as the [web page](https://darshankumar2004.github.io/WebPortfolioV2/pass-margin/), and the tests compare the two. Neither has been checked against a recorded pass.
- Rotator and radio control has been tested against simulated `rotctld` and `rigctld` servers, not real hardware. Watch the first pass.
- Most satellite powers are estimates.

`radios.json` is a shortened list from [SatNOGS DB](https://db.satnogs.org), under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The code is MIT.

Tests: `python -m unittest discover -s tests`
