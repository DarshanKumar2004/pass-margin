import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openRecording, readFrames, kiss } from '../src/index.js';
import { decode, hdlc } from '../src/frames.js';
import { CODES, golay, multiply, power, reedSolomon } from '../src/fec.js';

const open = (path, name = path.split('/').pop()) => { const f = new Blob([readFileSync(new URL(path, import.meta.url))]); f.name = name; return openRecording(f); };

test('reads real recordings without being told how they were sent', async () => {
  for (const [path, way, sizes, from] of [['../samples/cape3.wav', 'FSK 1200 AX5043', [200], null], ['recordings/ops_sat.wav', 'FSK 9600 G3RUH', [110], 'DP0OPS'],
    ['recordings/swiatowid-ax25.wav', 'AFSK 1200', [69, 71], 'SR6SAT-6'], ['recordings/ty_2.wav', 'FSK 9600 AX100', [88, 168, 88], null],
    ['recordings/tw_1b.wav', 'FSK 4800 AX100 RS', [207], null], ['recordings/picsat.wav', 'BPSK 1200 G3RUH', [130], 'PICSAT-2']]) {
    const frames = await readFrames(await open(path));
    assert.deepEqual(frames.map(f => f.data.length), sizes, path);
    assert.ok(frames.every(f => f.way === way && f.from === from), path);
  }
  assert.match((await readFrames(await open('../samples/cape3.wav')))[0].text, /CAPE-3 W5UL/);
});

test('reads the same signal from I and Q as it drifts, at two sample rates', async () => {
  const sound = await open('recordings/ops_sat.wav'), x = new Float32Array(sound.count);
  await sound.read(0, x.length, x, new Float32Array(x.length));
  const top = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  for (const times of [1, 4]) {
    const rate = 48000 * times, n = rate * 6, out = new Int16Array(2 * n);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const s = i / times - 48000 * 2, k = Math.floor(s), on = k >= 0 && k + 1 < x.length;
      if (on) phase += 2 * Math.PI * ((x[k] + (x[k + 1] - x[k]) * (s - k)) / top * 4000 + 5000 - 300 * i / rate) / rate;
      out[2 * i] = (on ? 9000 * Math.cos(phase) : 0) + 400 * (Math.random() - 0.5); out[2 * i + 1] = (on ? 9000 * Math.sin(phase) : 0) + 400 * (Math.random() - 0.5);
    }
    const f = new Blob([out]); f.name = `20261227_040000Z_437500000Hz_${rate}sps.cs16`;
    const frames = await readFrames(await openRecording(f));
    assert.equal(frames.length, 1); assert.equal(frames[0].from, 'DP0OPS');
    assert.ok(Math.abs(frames[0].time - Date.UTC(2026, 11, 27, 4, 0, 2)) < 200);
  }
});

test('finds nothing in noise', () => {
  const noise = () => Float32Array.from({ length: 480000 }, () => Math.random() + Math.random() + Math.random() - 1.5);
  assert.deepEqual(decode(noise(), null, 48000), []); assert.deepEqual(decode(noise(), noise(), 48000), []);
  assert.deepEqual(hdlc(new Uint8Array(10)), []);
});

test('Reed-Solomon corrects 16 wrong bytes and refuses more; Golay corrects 3 bits', () => {
  let g = [1];
  for (let j = 0; j < 32; j++) { const longer = [...g, 0]; g.forEach((v, i) => { longer[i + 1] ^= multiply(v, power((112 + j) * 11)); }); g = longer; }
  const data = Uint8Array.from({ length: 120 }, (_, i) => i * 7), rest = [...data, ...new Array(32).fill(0)];
  for (let i = 0; i < data.length; i++) { const q = rest[i]; g.forEach((v, k) => { rest[i + k] ^= multiply(v, q); }); }
  const block = Uint8Array.from([...data, ...rest.slice(-32)]), hurt = n => { const b = block.slice(); for (let i = 0; i < n; i++) b[i * 9 + 1] ^= i + 1; return b; };
  for (const n of [0, 1, 9, 16]) assert.deepEqual(reedSolomon(hurt(n)), data);
  assert.equal(reedSolomon(hurt(17)), null);
  assert.equal(golay(CODES[0x5FF] ^ 0x800401), 0x5FF);
});

test('KISS files escape their marker bytes', () => {
  assert.deepEqual([...kiss([{ data: Uint8Array.of(1, 0xC0, 0xDB) }])], [0xC0, 0, 1, 0xDB, 0xDC, 0xDB, 0xDD, 0xC0]);
});
