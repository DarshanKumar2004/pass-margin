import { budget } from './link.js';
import { findPasses, look } from './passes.js';
export * from './link.js';
export { readPlace, readCities, searchCities } from './places.js';
export { identify } from './identify.js';
export { refine } from './refine.js';
export { readFrames, kiss } from './frames.js';
export { readFields, structs, values, show, fieldsCsv } from './fields.js';
export { watch, say, table as readTable } from './watch.js';
export { onboard } from './onboard.js';
export { openRecording, fromName } from './recording.js';
export { passEvent } from './calendar.js';
export { readOrbit, readOrbits, toTle, movedOrbit, plannedOrbit, look, findPasses } from './passes.js';

/** Runs the link budget through a pass. step is in seconds. */
export function runPass(pass, orbit, setup, step = 1) {
  const samples = [];
  const add = t => {
    const at = look(orbit, setup.station, t);
    if (!at) return;
    const shift = at.doppler * setup.satellite.hz;
    samples.push({ ...at, shift, ...budget({ km: at.km, elevation: Math.max(0, at.elevation), shift }, setup) });
  };
  for (let t = pass.rise; t < pass.set; t += step * 1000) add(t);
  add(pass.set);
  let heard = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i], seconds = (b.time - a.time) / 1000;
    if (a.heard && b.heard) heard += seconds;
    else if (a.heard !== b.heard) { // it starts or stops between the two: find where the margin crosses zero
      const [on, off] = a.heard ? [a, b] : [b, a];
      heard += seconds * (off.margin < 0 ? on.margin / (on.margin - off.margin) : 0.5);
    }
  }
  return { ...pass, samples, heard, duration: (pass.set - pass.rise) / 1000, best: Math.max(...samples.map(s => s.margin)) };
}

/** Every pass in the window, with seconds heard. */
export function plan(orbit, setup, { start, hours = 48, step = 5 } = {}) {
  const passes = findPasses(orbit, setup.station, { start, hours, minElevation: setup.station.minElevation })
    .map(p => runPass(p, orbit, setup, step));
  return { passes, heard: passes.reduce((s, p) => s + p.heard, 0), visible: passes.reduce((s, p) => s + p.duration, 0) };
}

/** Tries one change at a time and reports the time each would add. */
export function upgrades(orbit, setup, options) {
  const { station, satellite } = setup;
  const tries = [];
  const st = (name, change) => tries.push({ name, setup: { satellite, station: { ...station, ...change } } });
  const sa = (name, change) => tries.push({ name, setup: { station, satellite: { ...satellite, ...change } } });
  if (!station.preamp) st('Add a preamp at the antenna', { preamp: { gain: 20, nf: 1 } });
  if (station.cableLoss > 0.5) st('Put the receiver at the antenna', { cableLoss: 0.2 });
  const next = { whip: ['turnstile', 'yagi3'], turnstile: ['yagi3', 'yagi7'], yagi3: ['yagi7', 'crossed'], yagi7: ['crossed'], crossed: [] }[station.antenna];
  const names = { turnstile: 'Use a turnstile or QFH', yagi3: 'Aim a 3-element Yagi by hand', yagi7: 'Use a 7-element Yagi on a rotator', crossed: 'Use a crossed Yagi on a rotator' };
  for (const a of next) st(names[a], { antenna: a });
  if (!station.tracksDoppler) st('Retune for Doppler during the pass', { tracksDoppler: true });
  const m = satellite.mode;
  if (m.type === 'lora' && m.sf < 12) sa(`Go from SF${m.sf} to SF${m.sf + 1}`, { mode: { ...m, sf: m.sf + 1 } });
  if (m.type === 'gfsk' || m.type === 'bpsk') sa('Halve the data rate', { mode: { ...m, baud: m.baud / 2 } });
  if (m.type === 'bpsk') sa('Add error correction', { mode: { ...m, type: 'coded' } });
  sa('Double the satellite power', { eirp: satellite.eirp + 3.01 });
  const now = plan(orbit, setup, options).heard;
  return tries.map(t => ({ name: t.name, added: plan(orbit, t.setup, options).heard - now })).sort((a, b) => b.added - a.added);
}
