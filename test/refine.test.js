import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readOrbits, readOrbit, toTle, movedOrbit, findPasses, look, openRecording, refine } from '../src/index.js';
import { simulateRecording } from '../src/simulate.js';

const all = readOrbits(await readFile(new URL('../active.tle', import.meta.url), 'utf8'));
const rows = readOrbits(await readFile(new URL('../orbits.csv', import.meta.url), 'utf8'));
const place = { lat: 30.22, lon: -92.02, height: 0 };

test('an orbit survives being written as two lines and read again', () => {
  for (const o of [...all.filter((_, i) => i % 25 === 0), ...rows]) {
    const again = readOrbit(toTle(o)), t = +o.epoch + 5 * 3600000;
    toTle(o).split('\n').slice(1).forEach(l => assert.equal(l.length, 69));
    assert.ok(Math.abs(look(o, place, t).km - look(again, place, t).km) < 0.2, o.name);
  }
});

test('two passes put a wrong orbit right', async () => {
  const given = rows.find(o => o.norad === 27607), truth = movedOrbit(given, [-0.12, 1.5e-5, 0.005, 0]);
  const passes = findPasses(truth, place, { start: +given.epoch, hours: 60, minElevation: 15 }), recs = [];
  let seed = 1; const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (const p of [passes[0], passes[2]]) recs.push(await openRecording(simulateRecording(truth, place, { start: Math.round(p.rise / 1000 + 20) * 1000, seconds: 420, hz: 436500000, random })));
  const r = await refine(given, recs, place), later = passes.at(-1).peak;
  const closest = o => { let best = 0, km = Infinity; for (let t = later - 600000; t < later + 600000; t += 1000) { const d = look(o, place, t).km; if (d < km) { km = d; best = t; } } return best / 1000; };
  assert.deepEqual(r.heard.map(h => h.used), [true, true]);
  assert.ok(Math.abs(closest(given) - closest(truth)) > 60);
  assert.ok(Math.abs(closest(r.orbit) - closest(truth)) <= 5, `${closest(r.orbit) - closest(truth)} s out`);
  assert.ok(r.unsure(later) < 6);
});
