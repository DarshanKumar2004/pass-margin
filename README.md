# Pass margin

Pass predictors tell you when a satellite is overhead. This tells you if you will hear it.

It runs a link budget through every second of each pass over your ground station, then shows how long the signal is strong enough to decode and which single change would add the most time.

## Use the page

Serve this folder and open it:

```sh
npx http-server .
```

It opens on what you can hear next, using the area of your time zone until you give it a place. You can also start with a CubeSat you are planning (altitude and inclination), pick a known satellite, find another by name or catalog number (its frequency and mode are filled in), or paste a two-line element set. Orbits are loaded from [CelesTrak](https://celestrak.org) by your browser, at most once every 6 hours for each satellite. If CelesTrak refuses, the pages use `orbits.csv` and `active.tle` (from SatNOGS DB), rebuilt with `tools/orbits.py`. A GitHub job does that every 3 days on the `orbits` branch, and the pages read that copy first.

Set your station with a city, a grid square, coordinates or your browser's location. The city list ships with the page, and your location and settings stay in your browser.

For a real satellite the page counts down to the next pass you can hear. During a pass it shows where to point the antenna, updated every second. Any upcoming pass can be saved as a calendar event.

## Name the satellite in a recording

`identify.html` takes a radio recording and says which satellite is in it. It needs only the file and your place: the start time and the tuning come from the file or its name. Each satellite's signal drifts in its own way as it flies past, so the page compares the recording with every satellite that was up. Nothing is decoded and nothing is uploaded.

In code:

```js
import { openRecording, identify, readOrbits } from './src/index.js';
const found = await identify(await openRecording(file), { lat: 30.22, lon: -92.02 }, readOrbits(celestrakCsv));
found.verdict;          // 'clear', 'close', 'weak' or 'none'
found.matches[0].name;
```

## Read what the satellite sent

The same page reads the data frames in the recording. You don't say the baud rate or the format: it tries each common one, and a frame counts only if its checksum or error correction holds. Besides I and Q, it takes the sound of an FM or SSB receiver.

| Sent as | Baud |
| --- | --- |
| AX.25 over FSK, plain or G3RUH | 1200 to 19200 |
| AX.25 over AFSK | 1200 |
| AX.25 over BPSK, plain or G3RUH | 1200, 9600 |
| GomSpace AX100, both modes | 1200 to 19200 |
| AX5043 with error correction, as CAPE-3 uses | 1200 to 19200 |

```js
import { openRecording, readFrames, kiss } from './src/index.js';
for (const f of await readFrames(await openRecording(file))) console.log(f.at, f.way, f.from, f.to, f.text, f.data);
```

## Turn the bytes into readings

Paste the C struct your satellite sends, straight from its flight code, and each field gets its name, value and unit. You don't say where the struct starts or which byte comes first: both are worked out from the frames.

```c
typedef struct __attribute__((packed)) {
    uint8_t  kind;               // = 1            a value it always has
    uint16_t battery_voltage;    // mV
    int16_t  temp[2];            // 0.1 degC
    uint8_t  bus_voltage;        // / 20 + 3 V
    mode_t   mode : 4;           //                enums show their names
} beacon_t;
```

```js
import { readFields, show } from './src/index.js';
const found = readFields(headerText, frames);
for (const f of found.rows[0].fields) console.log(f.name, show(f));
```

It follows gcc's layout: padding, `packed`, `#pragma pack`, bit fields, unions, nested structs, enums, `#define` and `#if`. In 11,000 random structs, in both byte orders, every field read as gcc reads it. It also gave sensible values for real beacons of GOMX-3, MYSAT-1, KR01 and VZLUSAT-2, with structs written from the public descriptions of them. A satellite that mixes byte orders in one struct is not supported. When the byte order is a guess, it says so.

On 92 real recordings in a [public collection](https://github.com/daniestevez/satellite-recordings), it read 198 frames from 44, among them CAPE-3 (`samples/cape3.wav`). Most of the others use formats it does not know. In 95 minutes of noise it found none. Its reading of I and Q was tested by putting those real signals back on a carrier with Doppler and noise. It gives you the bytes: what each one means is up to the satellite's own telemetry format.

## Find faults in the readings

`watch.html` takes the readings of many passes, saved as CSV, and says what went wrong and when. There are no limits to set. It learns how the readings move together and names the one that stopped fitting, often while it is still inside its limits.

```js
import { watch, say } from './src/index.js';
const { findings } = watch(csvText);  // any CSV with a time column
for (const f of findings) console.log(new Date(f.since * 1000), f.field, say(f), f.ongoing);
```

The first 20 passes teach it. After that each pass is judged by the ones before it. It also reports a value that stopped moving, a counter that went back, and a mode never seen before.

How good it is:

| Test | Result |
| --- | --- |
| 100 made-up CubeSats without faults, 60 days each | A false alarm about once in 86 days for each |
| 480 faults in made-up CubeSats: offset, stuck, drift, noise | 449 found, and the right reading named first in 424. Drift took a median of 4 passes, the others 0 to 2 |
| 529 pieces of real data labelled by ESA's operators, learning from good pieces only | 87% of the odd ones found, 2.4% false alarms, area under the ROC curve 0.984 |
| The same satellite in time order, with nobody saying what is good | 24% found, 8.6% false alarms |
| A Mars rover's data without faults | About one pass in six stood out, because a rover does new things every day |

So if you know a time when the satellite was well, pass `{ healthy: seconds }`. The real data is [OPSSAT-AD](https://doi.org/10.5281/zenodo.15108715) by Ruszczak, Kotowski, Evans and Nalepa (CC BY 4.0), using their split into training and test pieces. The settings were partly chosen on it, so expect a little less on your own satellite. Nearest neighbours and hyperdimensional computing were tried on it too, and did worse (0.92 and 0.89).

## Correct an orbit from your recordings

In the first days after a launch, published orbits can be minutes wrong. `refine.html` takes recordings of your satellite and moves its orbit until the Doppler shift fits all of them, then gives you corrected two-line elements and the next pass times.

```js
import { refine, toTle } from './src/index.js';
const fixed = await refine(readOrbit(tle), [await openRecording(a), await openRecording(b)], { lat: 30.22, lon: -92.02 });
if (fixed.ok) { toTle(fixed.orbit); fixed.late(Date.now()); fixed.unsure(Date.now()); }  // seconds
```

## From one page to the next

The pages work as one. A recording you name goes on to the orbit page with one click, and a satellite or a corrected orbit goes on to the pass page with its frequency and your place filled in. It all stays in your browser.

## Find faults on the satellite itself

A CubeSat talks to the ground for minutes a day. [`onboard/watch.h`](onboard/watch.h) does the same check between passes: one C99 header, no heap, nothing to set. The struct in your flight code fills it in, on [the page](https://darshankumar2004.github.io/WebPortfolioV2/pass-margin/watch.html) or with a command:

```sh
pass-margin onboard beacon.h      # writes beacon_watch.h and watch.h
```
```c
static watch_t watch;             // zeros, or memory that outlives a reset
watch_event_t e;
if (beacon_watch(&watch, &beacon, &e))    // once a minute
    beacon.fault = e.field + 1;           // the reading that is wrong
```

It learns for `WATCH_LEARN` steps (a week at one a minute) and sets its own limits for as long again. Then it names the reading that stopped fitting, stopped moving or left what it always was. It keeps two copies of what it learned, each with a checksum, and repairs one from the other when a bit flips.

| For 12 readings | |
|---|---|
| Memory | 3.9 KB, or half with `WATCH_COPIES` 1 |
| Code | Cortex-M4 3.2 KB, Cortex-M0+ 3.4, RISC-V 3.8, MSP430 4.9, AVR 7.3 |
| 60 made-up satellites, 2,880 faults | 2,614 found, the right sensor named first in 2,387 |
| False alarms on them | about one in 71 days each |
| Median time to find | half an hour for a shift or a stuck sensor, about two days for a slow drift |

On 14 years of real readings from ESA's [Mission 1](https://doi.org/10.5281/zenodo.12528696), in five groups of sensors, it found 276 of 330 faults added to them, and raised 119 alarms on the data as it was, 45 of them where ESA had marked nothing. Some settings were chosen with this data in view. It has been compiled for these chips but not yet run on one, or in space. A fault that was there while it learned looks normal to it.

### In NASA's core Flight System

[Fault Watch](python/pass_margin/cfs/fault_watch/) is the same check as a cFS app. It listens to telemetry packets already on the software bus and sends an event that names the broken sensor. One command makes the app and fills in its table from your mission's own headers:

```sh
pass-margin onboard --cfs EPS_HK_TLM_MID --build build --folder apps
```

It ran in cFS 7 on Linux with a made-up satellite (`onboard/cfs-trial/run.sh`), kept what it learned through a processor reset, and has not run on a flight computer.

## Run a ground station

The [Python library](python/) does the same without anyone at the desk. It lists the next passes, points a rotator, corrects a receiver for Doppler through Hamlib, records each pass, reads the frames in it, checks the readings for faults, corrects the orbit from what it heard and uses that on the next pass.

## Use the JavaScript library

Plain JavaScript modules with no install step and no dependencies to fetch. They work in browsers and Node 20 or later.

```js
import { plannedOrbit, plan, upgrades } from './src/index.js';

const orbit = plannedOrbit({ altitude: 500, inclination: 97.4 });
const setup = {
  satellite: { hz: 437e6, eirp: 30, polarization: 'linear', mode: { type: 'gfsk', baud: 9600 } }, // eirp in dBm
  station: { lat: 30.22, lon: -92.02, antenna: 'yagi3', place: 'residential', cableLoss: 2, receiverNf: 6,
             otherLoss: 1, minElevation: 0, preamp: null, tracksDoppler: true }
};

plan(orbit, setup, { hours: 48 });      // passes, with seconds heard and margin at each step
upgrades(orbit, setup, { hours: 48 });  // one change at a time, best first
```

`readPlace(text)` reads coordinates or a grid square, and `passEvent({ rise, set, title, text })` returns a calendar file.

`readOrbit(text)` takes a two-line element set, CelesTrak CSV, or OMM JSON.

## What the numbers rest on

| Part | Source |
| --- | --- |
| Orbit | SGP4, from [satellite.js](https://github.com/shashwatak/satellite-js) 7.2.0, compiled into `vendor/` |
| Outside noise | ITU-R P.372 medians. The man-made part is published up to 250 MHz and extended above that, so UHF is an estimate |
| LoRa limits | Semtech SX1276 datasheet |
| FSK and PSK limits | Typical textbook Eb/N0, plus 2 dB for a real receiver |
| FM voice limit | A handheld with -121 dBm sensitivity |
| Signals heard lately (`satellites.json`) | AMSAT and USRadioguy, December 2026 |
| All other signals (`radios.json`) | [SatNOGS DB](https://db.satnogs.org), CC BY-SA 4.0, shortened. Rebuild it with `python3 tools/radios.py` |
| Cities | [Natural Earth](https://www.naturalearthdata.com), public domain |
| Antenna gains, listed satellite powers | Typical values and estimates |

Fading, terrain, rain and the ionosphere are left out. It has not been checked against a recorded pass yet. If you have signal reports from a real pass, an issue with them would help.

## Tests

```sh
npm test
```

They check the SGP4 reference case, pass times against a one-second search, Doppler against the rate of change of distance, link budgets worked by hand, and the recording tools on simulated passes.

## License

MIT, except the recordings in `samples/` and `test/recordings/`, which are in the public domain, and `radios.json` and `active.tle`, which are [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) from SatNOGS DB. Built with Claude, Anthropic's AI model.
