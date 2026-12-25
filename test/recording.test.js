import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fromName, openRecording, readOrbits } from '../src/index.js';
import { makeFft } from '../src/identify.js';

const t = Date.UTC(2026, 11, 25, 4, 10, 15);
test('start time and tuning come from the names SDR programs give', () => {
  for (const [name, zone, hz] of [['SDRSharp_20261225_041015Z_437500000Hz_IQ.wav', 'utc', 437.5e6], ['baseband_437500000Hz_04-10-15_25-12-2026.wav', 'unknown', 437.5e6],
    ['gqrx_20261225_041015_437500000_48000_fc.raw', 'utc', 437.5e6], ['HDSDR_20261225_041015Z_437500kHz_RF.wav', 'utc', 437.5e6], ['2026-12-25T04-10-15 437.5 MHz.wav', 'unknown', 437.5e6]])
    assert.deepEqual(fromName(name), { start: t, zone, hz }, name);
  assert.deepEqual(fromName('pass.wav'), { start: null, zone: 'unknown', hz: null });
});

test('raw samples are read, and the rate comes from the gqrx name', async () => {
  const file = new Blob([new Float32Array([0.5, -0.25, 0, 1])]); file.name = 'gqrx_20261225_041015_437500000_48000_fc.raw';
  const rec = await openRecording(file), re = new Float32Array(2), im = new Float32Array(2);
  assert.equal(rec.rate, 48000); assert.equal(await rec.read(0, 9, re, im), 2);
  assert.deepEqual([...re, ...im], [0.5, 0, -0.25, 1]);
});

test('files that are not recordings are refused in plain words', async () => {
  const file = new Blob(['hello there, not a recording']); file.name = 'notes.txt';
  await assert.rejects(openRecording(file), /not a WAV file/);
  assert.throws(() => readOrbits('hello'), /no orbits in that file/);
});

test('a file of two-line elements is read, with catalog numbers past 99999', async () => {
  const text = await readFile(new URL('../active.tle', import.meta.url), 'utf8'), all = readOrbits(text);
  assert.ok(all.length > 1000); assert.ok(all.some(o => o.norad > 100000)); assert.ok(all.find(o => o.norad === 25544).name.startsWith('ISS'));
});

test('the FFT matches the sum it stands for', () => {
  const n = 16, x = Float64Array.from({ length: n }, (_, i) => Math.sin(i * i)), y = Float64Array.from(x, (_, i) => Math.cos(3 * i)), a = x.slice(), b = y.slice();
  makeFft(n)(a, b);
  for (let k = 0; k < n; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) { const w = -2 * Math.PI * i * k / n; re += x[i] * Math.cos(w) - y[i] * Math.sin(w); im += x[i] * Math.sin(w) + y[i] * Math.cos(w); }
    assert.ok(Math.hypot(a[k] - re, b[k] - im) < 1e-9);
  }
});
