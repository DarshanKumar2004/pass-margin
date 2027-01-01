import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spareOrbits } from '../src/spare.js';

const files = { 'orbits.csv': await readFile(new URL('../orbits.csv', import.meta.url), 'utf8'), 'active.tle': await readFile(new URL('../active.tle', import.meta.url), 'utf8') };
const reply = text => ({ ok: text != null, text: async () => text });

test('takes the fresh orbits first', async () => {
  const asked = [];
  assert.equal(await spareOrbits('active.tle', async u => (asked.push(u), reply(files['active.tle']))), files['active.tle']);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^https:.*\/orbits\/active\.tle$/);
});
test('falls back to the shipped orbits when the fresh ones fail, are missing or are not orbits', async () => {
  for (const name of Object.keys(files)) for (const bad of [() => { throw new TypeError('offline'); }, () => reply(null), () => reply('<html>sorry</html>'), () => reply('')])
    assert.equal(await spareOrbits(name, async u => u.startsWith('http') ? bad() : reply(files[name])), files[name]);
});
test('says so when nothing loads', async () => {
  await assert.rejects(spareOrbits('orbits.csv', async () => reply(null)), /did not load/);
});
