import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { onboard } from '../src/index.js';

const cases = JSON.parse(readFileSync(new URL('onboard.json', import.meta.url)));

test('writes the same C code as the Python library', () => {
  for (const { header, ...want } of cases) { const code = onboard(header, { include: 'beacon.h' }); assert.deepEqual({ ...code, leftOut: Object.fromEntries(code.leftOut) }, want); }
});
test('takes only the readings asked for, and says when there are too few', () => {
  assert.deepEqual(onboard(cases[0].header, { fields: ['temp[0]', 'current'] }).fields, ['temp[0]', 'current']);
  assert.throws(() => onboard(cases[0].header, { fields: ['current'] }), /two measurements/);
  assert.throws(() => onboard('struct a { int x, y; }; struct b { int x, y; };'), /more than one struct/);
});
