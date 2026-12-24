// Writes reference.json from the JavaScript library, so the Python one can be compared with it: node python/tests/make_reference.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { readOrbit, plan } from '../../src/index.js';
const saved = JSON.parse(readFileSync(new URL('../../test/orbits-2025.json', import.meta.url)));
const place = { lat: 30.2241, lon: -92.0198, height: 11, minElevation: 0, otherLoss: 1 };
const setups = [
  { satellite: { hz: 437.8e6, watts: 5, polarization: 'linear', mode: { type: 'fm' } }, station: { ...place, antenna: 'yagi3', place: 'residential', cableLoss: 2, receiverNf: 6, preamp: null, tracksDoppler: true } },
  { satellite: { hz: 437e6, watts: 0.1, polarization: 'circular', mode: { type: 'gfsk', baud: 9600 } }, station: { ...place, antenna: 'turnstile', place: 'rural', cableLoss: 3, receiverNf: 3, preamp: { gain: 20, nf: 1 }, tracksDoppler: false } },
  { satellite: { hz: 145.9e6, watts: 0.05, polarization: 'linear', mode: { type: 'lora', sf: 9, bw: 31250 } }, station: { ...place, antenna: 'whip', place: 'city', cableLoss: 1, receiverNf: 5, preamp: null, tracksDoppler: false } },
  { satellite: { hz: 435.64e6, watts: 0.5, polarization: 'linear', mode: { type: 'ssb' } }, station: { ...place, lat: -33.9, lon: 151.2, antenna: 'crossed', place: 'residential', cableLoss: 1, receiverNf: 5, preamp: null, tracksDoppler: true } }
];
const out = [];
for (const omm of saved.slice(0, 2)) for (const setup of setups) {
  const orbit = readOrbit(JSON.stringify(omm)), start = Math.round(+orbit.epoch / 1000) * 1000;
  const satellite = { ...setup.satellite, eirp: 30 + 10 * Math.log10(setup.satellite.watts) };
  const { passes } = plan(orbit, { satellite, station: setup.station }, { start, hours: 24 });
  out.push({ omm, start: start / 1000, setup, passes: passes.map(p => {
    const s = p.samples[Math.floor(p.samples.length / 3)];
    return { rise: p.rise / 1000, set: p.set / 1000, elevation: p.elevation, heard: p.heard, best: p.best,
      sample: { time: s.time / 1000, azimuth: s.azimuth, elevation: s.elevation, km: s.km, shift: s.shift, margin: s.margin } };
  }) });
}
writeFileSync(new URL('./reference.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
