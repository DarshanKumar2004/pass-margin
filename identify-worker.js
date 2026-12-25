// Runs the search away from the page, so the page keeps responding.
import { openRecording, identify, readOrbits, findPasses } from './src/index.js';
import { simulateRecording } from './src/simulate.js';

onmessage = async ({ data: { file, name, given, place, orbits: text, zones, example } }) => {
  try {
    const signals = await fetch('radios.json').then(r => r.json()).then(d => d.signals).catch(() => ({}));
    const orbits = readOrbits(text), progress = (stage, done) => postMessage({ stage, done });
    let made = null;
    if (example) { // a satellite with a listed UHF signal that really did pass over this place in the last day
      progress('Making up a recording', 0);
      const able = orbits.filter(o => signals[o.norad]?.some(s => s[0] > 430 && s[0] < 440)).sort(() => Math.random() - 0.5);
      for (const o of able) {
        const pass = findPasses(o, place, { start: Date.now() - 86400000, hours: 22 }).find(p => p.elevation > 20 && p.set - p.rise > 360000 && p.set - p.rise < 1500000);
        if (!pass) continue;
        const hz = signals[o.norad].find(s => s[0] > 430 && s[0] < 440)[0] * 1e6;
        file = simulateRecording(o, place, { start: Math.round(pass.peak / 1000 - 140 - 40 * Math.random()) * 1000, hz: Math.round(hz / 5000) * 5000 });
        made = o.name; name = file.name;
        break;
      }
      if (!made) throw new Error('No satellite passed over this place in the last day.');
    }
    if (file.name !== name) Object.defineProperty(file, 'name', { value: name });
    const rec = await openRecording(file, given);
    const about = { rate: rec.rate, start: rec.start, hz: rec.hz, zone: rec.zone, seconds: rec.seconds };
    const need = [rec.start == null && 'start', !rec.hz && 'hz', !rec.rate && 'rate'].filter(Boolean);
    if (need.length) return postMessage({ need, about });
    const r = await identify(rec, place, orbits, { zones, progress, signals });
    const sp = r.spectrum;
    postMessage({ about, made, verdict: r.verdict, bestAt: r.matches.indexOf(r.best), likely: r.likely, rivals: r.rivals, tried: r.tried, strength: r.strength, start: r.start, matches: r.matches.slice(0, 8).map(({ orbit, line, ...m }) => ({ ...m, epoch: +orbit.epoch })),
      picture: { z: sp.z, rows: sp.rows, cols: sp.cols, low: sp.low, step: sp.step, times: sp.times } }, [sp.z.buffer]);
  } catch (e) { postMessage({ error: e.message }); }
};
