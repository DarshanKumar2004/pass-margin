# Pass margin

Pass predictors tell you when a satellite is overhead. This tells you if you will hear it.

It runs a link budget through every second of each pass over your ground station, then shows how long the signal is strong enough to decode and which single change would add the most time.

## Use the page

Serve this folder and open it:

```sh
npx http-server .
```

Start with a CubeSat you are planning (altitude and inclination), pick a known satellite, or paste a two-line element set. Known satellites are loaded from [CelesTrak](https://celestrak.org) by your browser, at most once every 6 hours for each satellite. Your location and settings stay in your browser.

## Use the library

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

`readOrbit(text)` takes a two-line element set, CelesTrak CSV, or OMM JSON.

## What the numbers rest on

| Part | Source |
| --- | --- |
| Orbit | SGP4, from [satellite.js](https://github.com/shashwatak/satellite-js) 7.2.0, compiled into `vendor/` |
| Outside noise | ITU-R P.372 medians. The man-made part is published up to 250 MHz and extended above that, so UHF is an estimate |
| LoRa limits | Semtech SX1276 datasheet |
| FSK and PSK limits | Typical textbook Eb/N0, plus 2 dB for a real receiver |
| FM voice limit | A handheld with -121 dBm sensitivity |
| Antenna gains, listed satellite powers | Typical values and estimates |

Fading, terrain, rain and the ionosphere are left out. It has not been checked against a recorded pass yet. If you have signal reports from a real pass, an issue with them would help.

## Tests

```sh
npm test
```

They check the SGP4 reference case, pass times against a one-second search, Doppler against the rate of change of distance, and link budgets worked by hand.

## License

MIT. Built with Claude, Anthropic's AI model.
