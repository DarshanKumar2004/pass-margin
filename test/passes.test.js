import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readOrbit, plannedOrbit, look, findPasses, plan, upgrades, runPass } from '../src/index.js';

const saved = JSON.parse(readFileSync(new URL('./orbits-2025.json', import.meta.url)));
const lafayette = { lat: 30.2241, lon: -92.0198, height: 11 };
const iss = readOrbit(JSON.stringify(saved[0]));
const start = +iss.epoch;
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} should be within ${tol} of ${b}`);

test('reads the same orbit from JSON and CSV', () => {
  const o = saved[0], keys = Object.keys(o);
  const csv = readOrbit(keys.join(',') + '\r\n' + keys.map(k => o[k]).join(',') + '\r\n');
  assert.deepEqual(look(csv, lafayette, start), look(iss, lafayette, start));
});

test('refuses a two-line element set with a changed digit', () => {
  const good = `ISS (ZARYA)
1 25544U 98067A   08264.51782528 -.00002182  00000-0 -11606-4 0  2927
2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537`;
  assert.equal(readOrbit(good).name, 'ISS (ZARYA)');
  assert.throws(() => readOrbit(good.replace('51.6416', '51.6417')), /checksum/);
  assert.throws(() => readOrbit('hello'), /does not look like/);
});

test('distance and elevation agree with plain geometry on a round Earth', () => {
  for (let m = 0; m < 1500; m += 7) {
    const l = look(iss, lafayette, start + m * 60000);
    if (l.elevation < 5) continue;
    const e = l.elevation * Math.PI / 180, R = 6373, h = 422;
    const km = -R * Math.sin(e) + Math.sqrt((R * Math.sin(e)) ** 2 + 2 * R * h + h * h);
    near(l.km / km, 1, 0.06);
  }
});

test('Doppler agrees with how fast the distance changes', () => {
  for (let m = 0; m < 200; m += 3) {
    const t = start + m * 60000;
    const rate = (look(iss, lafayette, t + 500).km - look(iss, lafayette, t - 500).km) * 1000;
    near(look(iss, lafayette, t).doppler * 299792458, -rate, 1.5);
  }
});

test('finds every pass that a one-second search finds', () => {
  for (const orbit of [iss, readOrbit(JSON.stringify(saved[1]))]) {
    for (const minElevation of [0, 10, 30]) {
      const hours = 24, found = findPasses(orbit, lafayette, { start, hours, minElevation });
      const slow = [];
      let up = null;
      for (let s = 0; s <= hours * 3600; s++) {
        const above = look(orbit, lafayette, start + s * 1000).elevation > minElevation;
        if (above && up === null) up = s;
        if (!above && up !== null) { slow.push([up, s]); up = null; }
      }
      if (up !== null) slow.push([up, hours * 3600]);
      const long = slow.filter(([a, b]) => b - a > 2);
      assert.equal(found.length, long.length);
      found.forEach((p, i) => {
        near((p.rise - start) / 1000, long[i][0], 1.1);
        near((p.set - start) / 1000, long[i][1], 1.1);
      });
    }
  }
});

test('a planned 500 km orbit goes round in 94.6 minutes', () => {
  const o = plannedOrbit({ altitude: 500, inclination: 97.4, epoch: new Date(start) });
  near(2 * Math.PI / o.rec.no, 94.6, 0.2);
  assert.ok(findPasses(o, lafayette, { start, hours: 24 }).length >= 4);
});

const setup = {
  satellite: { hz: 437e6, eirp: 20, polarization: 'linear', mode: { type: 'gfsk', baud: 9600 } },
  station: { ...lafayette, antenna: 'whip', place: 'residential', cableLoss: 2, receiverNf: 6, otherLoss: 1, minElevation: 0, tracksDoppler: false }
};

test('time heard never exceeds time in view, and more power never hurts', () => {
  const a = plan(iss, setup, { start, hours: 24 });
  const b = plan(iss, { ...setup, satellite: { ...setup.satellite, eirp: 30 } }, { start, hours: 24 });
  assert.ok(a.passes.length > 3);
  for (const p of b.passes) assert.ok(p.heard <= p.duration + 1e-6);
  assert.ok(b.heard >= a.heard);
});

test('ten-second and one-second steps agree', () => {
  const s = { ...setup, satellite: { ...setup.satellite, eirp: 33 } };
  for (const p of findPasses(iss, lafayette, { start, hours: 12 })) {
    near(runPass(p, iss, s, 10).heard, runPass(p, iss, s, 1).heard, 2);
  }
});

test('upgrades come back best first and none make things worse', () => {
  const u = upgrades(iss, setup, { start, hours: 24 });
  assert.ok(u.length >= 5);
  u.forEach((x, i) => { assert.ok(x.added >= 0, x.name); if (i) assert.ok(u[i - 1].added >= x.added); });
});

test('SGP4 gives the published position for the standard check satellite', async () => {
  // Vallado et al., "Revisiting Spacetrack Report #3", satellite 00005 at epoch, km in TEME.
  const { propagate } = await import('../vendor/satellite/index.js');
  const o = readOrbit(`1 00005U 58002B   00179.78495062  .00000023  00000-0  28098-4 0  4753
2 00005  34.2682 348.7242 1859667 331.7664  19.3264 10.82419157413667`);
  const { position: p } = propagate(o.rec, o.epoch);
  near(p.x, 7022.465, 0.05); near(p.y, -1400.083, 0.05); near(p.z, 0.04, 0.05);
});
