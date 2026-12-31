# pass-margin for ground stations

Tells a ground station which satellites it will hear next, then follows them: it points a rotator and corrects a receiver for Doppler through [Hamlib](https://hamlib.github.io). Python 3.9 or later. The only dependency is [`sgp4`](https://pypi.org/project/sgp4/).

```sh
pip install "pass-margin @ git+https://github.com/DarshanKumar2004/pass-margin#subdirectory=python"

pass-margin here 30.22 -92.02 --antenna yagi7   # once; leave out the position to read it from gpsd
pass-margin                                     # what you can hear in the next 12 hours
pass-margin track --rotator localhost:4533 --radio localhost:4532 --forever
```

`track` works with whatever `rotctld` and `rigctld` support. It only receives, and never sets a transmit frequency. If your rotator turns past north, say so with `--az-range 0 450` and it will not unwind in the middle of a pass.

## Let the station correct the orbit itself

With `--record`, each pass is recorded, its frames are read, the orbit is corrected from what was heard, and the next pass uses the corrected orbit:

```sh
pip install "pass-margin[identify] @ git+https://github.com/DarshanKumar2004/pass-margin#subdirectory=python"
pass-margin add launch.tle --mhz 436.5 --baud 9600 --name "My CubeSat"   # your satellite, from the orbit you were given
pass-margin track "My CubeSat" --rotator localhost:4533 --record --forever
```

It records with `rtl_fm` and an RTL-SDR, about 115 MB for ten minutes. For another receiver, give its command with `{file}`, `{hz}` and `{seconds}` where they belong:

```sh
pass-margin track --record "my-recorder --freq {hz} --time {seconds} --out {file}.wav" --forever
```

The recording must stay on one frequency, so use a receiver other than the one `--radio` tunes. A correction is used for 3 days after the satellite was last heard, until a newer orbit is published, and only while it is clearly better than the published orbit. After one pass that is often just the next few hours. Nothing is recorded with less than 2 GB free, and old recordings are not deleted.

In a trial with 36 simulated satellites whose given orbits were a median of 78 seconds off and up to 6 minutes, judged against orbits measured later, the next pass was a median of 2.5 seconds off after one recorded pass (100 at worst) and at most 4 seconds off after three. It has not been run with a real receiver yet, so watch the first pass.

In Python, `Recorder` records a pass, `learn(norad)` corrects the orbit, and `upcoming()` uses it. `pass-margin refine ... --use` does the same with recordings you already have.

## Read the frames in a recording

```sh
pass-margin read pass.wav                       # I and Q, or the sound of an FM or SSB receiver
pass-margin read pass.wav --hex --kiss pass.kss  # every byte, and a KISS file for other telemetry software
```

It finds the baud rate and format by itself: AX.25 over FSK, AFSK and BPSK, with or without G3RUH, GomSpace AX100, and AX5043 with error correction. A frame counts only if its checksum or error correction holds. `track --record` does this after each pass and saves the frames beside the recording.

```python
from pass_margin import read_frames
for f in read_frames("pass.wav"):
    print(f.time, f.way, f.calls, f.text, f.data)
```

On 92 real recordings in a [public collection](https://github.com/daniestevez/satellite-recordings) it read 198 frames from 44, CAPE-3 among them. Most of the others use formats it does not know.

## Turn the bytes into readings

Give the C header from your flight code, and the frames become named values with units:

```sh
pass-margin read pass.wav --struct beacon.h --csv pass.csv   # or a .kss file from other software
pass-margin layout "My CubeSat" beacon.h                      # from now on, after each recorded pass
```

With `layout`, `track --record` prints the newest values after each pass and adds them all to `readings/<catalog number>.csv` in the data folder (`~/.local/share/pass-margin`, or `PASS_MARGIN_DATA`).

A comment beside a field gives its scale and unit, such as `// mV`, `// 0.1 degC` or `// / 20 + 3 V`. `// = 1` is a value the field always has, which tells kinds of frames apart. Where the struct starts and which byte comes first are worked out from the frames. If that goes wrong, say `--skip` and `--order`. `--target` is the chip the code runs on, `arm` unless given: `esp32`, `msp430` or `avr`. The `msp430` and `avr` sizes have not been compared with their own compilers.

```python
from pass_margin import read_fields, read_frames
found = read_fields(open("beacon.h").read(), read_frames("pass.wav"))
for f in found.rows[-1].fields:
    print(f.name, f.value, f.unit, f.label)
```

This part needs nothing but the standard library. Try it with `samples/gomx3.wav` and `samples/gomx3.h`.

## Find faults in the readings

Once a satellite has a `layout`, `track --record` also checks each pass against the passes before it, and says what stands out:

```
This stands out:
  2025-08-13 18:09  panel_temp[2] has stood still at -1.5, for 4 passes, still
```

There are no limits to set. The first 20 passes teach it what is normal. To look back over everything, or at a CSV from other software (a time column, and a column for each reading):

```sh
pass-margin check 43017                              # the readings kept for a satellite
pass-margin check readings.csv --healthy 2026-11-01   # it was well until then, so learn only from that
pass-margin check readings.csv --json                 # for other software
```

```python
from pass_margin import check, watch
for f in check(43017).now:             # what is wrong in the newest pass
    print(f.field, f.kind, f.text)
watch(open("readings.csv").read()).findings
```

It needs numpy. After 20 odd passes in a row it takes the new way as normal, unless you gave `--healthy`. How often it is right and wrong is in the [main README](../README.md#find-faults-in-the-readings). Try it with `samples/health.csv`, which is made up.

To find faults between passes, put the check on the satellite. This writes C code for the struct in your flight code, about 5 KB of memory for 15 readings:

```sh
pass-margin onboard beacon.h                                   # beacon_watch.h and watch.h, for your flight code
pass-margin onboard beacon.h --only battery_voltage temp       # only these readings
```

For NASA's core Flight System it makes a whole app, [Fault Watch](pass_margin/cfs/fault_watch/), and fills in its table: `pass-margin onboard --cfs EPS_HK_TLM_MID --build build --folder apps`.

How to call it, and how often it is right, is [here](../README.md#find-faults-on-the-satellite-itself).

## Name the satellite in a recording

After a launch, or when an unknown signal turns up, this says which satellite a recording holds:

```sh
pip install "pass-margin[identify] @ git+https://github.com/DarshanKumar2004/pass-margin#subdirectory=python"
pass-margin identify SDRSharp_20261225_041015Z_437500000Hz_IQ.wav
```

It reads the start time and tuning from the file or its name, and compares the signal's drift with every satellite that was above the station. It works on any kind of signal, since nothing is decoded. For a file that says neither, add `--start 2026-12-25T04:10:15 --mhz 437.5`, and `--rate 48000` for raw samples. In Python:

```python
from pass_margin import identify
found = identify("pass.wav")
if found.best:                          # None if nothing fits
    print(found.verdict, found.best.name, found.best.hz)
```

What it needs:

- At least 45 seconds, and a few minutes is better.
- A receiver that stays on one frequency. Software that corrects for Doppler removes what this looks for.
- A station position within 50 km, and a clock within 15 seconds.
- Orbits from within 14 days. For an older recording pass `--orbits` a CelesTrak CSV or a file of two-line elements saved around that day.

Satellites launched together can be too alike to tell apart, and then the verdict is `close` and lists them. In 160 simulated passes with 1,491 satellites to choose from, the right one came first 146 times, and all 94 `clear` answers were right. It has not been tried on a recording from a real radio yet. If you have one, an issue with the result would help.

## Correct an orbit from recordings

If your satellite comes early or late against its published orbit, as often happens after a launch, record it and let this move the orbit onto what you heard:

```sh
pass-margin refine 43017 pass1.wav pass2.wav > corrected.tle   # or a file with the orbit you were given
pass-margin refine launch.tle pass1.wav pass2.wav --late 900    # look up to 15 minutes early and late
```

```python
from pass_margin import refine
fixed = refine(orbit, ["pass1.wav", "pass2.wav"])
if fixed.ok:
    print(fixed.tle(), fixed.late(t), fixed.unsure(t))   # seconds late against the old orbit, and how sure
```

Two passes some hours apart do far better than one. In 60 simulated tests with two passes 6 to 24 hours apart, judged against orbits measured on another day, the corrected orbit was within 2 seconds a day later. With one pass it was up to 6 minutes off, and `unsure` says so. All 40 recordings of noise, voice, ground signals or a different satellite were refused, but a neighbour from the same launch on nearly the same path can fit. The orbit's shape and drag stay as given. It has not been tried on a recording from a real radio yet.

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
