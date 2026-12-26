// Runs the fit away from the page, so the page keeps responding.
import { openRecording, refine, readOrbit, readOrbits, toTle, movedOrbit, findPasses } from './src/index.js';
import { simulateRecording } from './src/simulate.js';

const HOUR = 3600000;
onmessage = async ({ data: { files, place, orbitText, all, norad, zone, example } }) => {
  try {
    const progress = (stage, done) => postMessage({ stage, done });
    let orbit = orbitText ? readOrbit(orbitText) : null, made = null;
    if (example) { // a satellite whose published orbit is a couple of minutes wrong, as after a launch
      progress('Making up a launch', 0);
      const signals = await fetch('radios.json').then(r => r.json()).then(d => d.signals), able = readOrbits(all).filter(o => signals[o.norad]?.some(s => s[0] > 430 && s[0] < 440)).sort(() => Math.random() - 0.5);
      for (const o of able) {
        const side = Math.random() < 0.5 ? -1 : 1, truth = movedOrbit(o, [side * (0.08 + 0.08 * Math.random()), side * 1.5e-5 * Math.random(), 0.006 * (Math.random() - 0.5), 0]);
        const passes = findPasses(truth, place, { start: Date.now() - 40 * HOUR, hours: 38 }).filter(p => p.elevation > 20 && p.set - p.rise > 420000 && p.set - p.rise < 1200000);
        const first = passes[0], last = passes.at(-1);
        if (passes.length < 2 || last.rise - first.rise < 6 * HOUR) continue;
        orbit = o; made = o.name; files = [];
        for (const p of [first, last]) { files.push(simulateRecording(truth, place, { start: Math.round(p.peak / 1000 - 180) * 1000, seconds: 360, hz: 436500000, offset: 400 })); files.at(-1).name = `pass ${files.length}.wav`; }
        break;
      }
      if (!made) throw new Error('No satellite passed over this place twice in the last two days.');
    }
    if (!orbit) orbit = readOrbits(all).filter(o => o.norad === norad).sort((a, b) => b.epoch - a.epoch)[0];
    if (!orbit) throw new Error('There is no orbit for that satellite. Paste the one you have.');
    const recs = [];
    for (const f of files) { if (f.blob) Object.defineProperty(f.blob, 'name', { value: f.name }); recs.push(await openRecording(f.blob || f)); }
    const away = Math.min(...recs.map(r => Math.abs((r.start ?? +orbit.epoch) - orbit.epoch))) / 86400000;
    if (away > 14) throw new Error(`The orbit is ${Math.round(away)} days away from the nearest recording. Paste one from within 14 days of it.`);
    let r;
    for (const z of recs.some(x => x.zone !== 'utc' && x.start != null) ? [...new Set([0, zone])] : [0]) { // a name may hold the time in UTC or in the person's own zone
      const read = recs.map(x => x.zone === 'utc' ? x : { ...x, start: x.start - z * HOUR });
      r = await refine(orbit, read, place, { progress });
      if (r.ok) break;
    }
    const now = Date.now(), used = r.heard.filter(h => h.used), last = Math.max(...used.map(h => h.recording.start), 0);
    const next = r.ok ? findPasses(r.orbit, place, { start: now, hours: 72, minElevation: 10 }).slice(0, 6).map(p => {
      return { rise: findPasses(r.orbit, place, { start: p.rise - 1200000, hours: 0.8 }).find(q => Math.abs(q.peak - p.peak) < 60000)?.rise ?? p.rise, elevation: p.elevation, late: r.late(p.peak), unsure: r.unsure(p.peak) };
    }) : [];
    postMessage({ ok: r.ok, made, name: orbit.name, norad: orbit.norad, tle: r.ok ? toTle(r.orbit) : '', next, dayAfter: r.unsure(last + 24 * HOUR), dayLate: r.late(last + 24 * HOUR), heard: r.heard.map(h => ({
      name: h.recording.name, start: h.recording.start, seconds: h.recording.seconds, tuned: h.recording.hz, used: h.used, why: h.why, late: h.late, miss: h.miss, hz: h.hz, offset: h.offset, width: h.width, drift: h.drift, given: h.given,
      picture: h.spectrum && { z: h.spectrum.z, rows: h.spectrum.rows, cols: h.spectrum.cols, low: h.spectrum.low, step: h.spectrum.step } })) });
  } catch (e) { postMessage({ error: e.message }); }
};
