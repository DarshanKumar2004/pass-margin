import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fieldsCsv, openRecording, readFields, readFrames, show, structs, values } from '../src/index.js';
import { crc32c, scale } from '../src/fields.js';

const file = path => readFileSync(new URL(path, import.meta.url)), json = path => JSON.parse(file(path)), bytes = hex => Uint8Array.from(Buffer.from(hex, 'hex'));

test('reads random structs as gcc does, in both byte orders', () => {
  for (const c of json('structs.json')) {
    const t = structs(c.header).at(-1), found = Object.fromEntries(values(t, bytes(c.data), c.big).map(f => [f.name, f.raw]));
    assert.equal(t.size, c.size, c.header);
    for (const [name, want] of c.fields) {
      const m = /^(-?)0x([01])\.?([0-9a-f]*)p([+-]\d+)$/.exec(want);
      if (/nan|inf/.test(want)) assert.ok(!Number.isFinite(found[name]));
      else if (m) { const v = (m[1] ? -1 : 1) * (Number(m[2]) + (m[3] ? parseInt(m[3], 16) / 16 ** m[3].length : 0)) * 2 ** Number(m[4]); assert.ok(Math.abs(v - found[name]) <= 1e-7 * Math.abs(v), `${name} in ${c.header}`); }
      else assert.equal(String(found[name]), want, `${name} in ${c.header}`);
    }
  }
});

test('gives the same readings as the Python library, from real satellites', () => {
  for (const c of json('readings.json')) {
    const f = readFields(c.header, c.frames.map(bytes), c.options);
    assert.deepEqual({ order: f.order, sure: f.sure, note: f.note, missed: f.missed, rows: f.rows.map(r => ({ struct: r.struct, start: r.start, left: r.left, fields: r.fields.map(x => [x.name, show(x)]) })) },
      { order: c.order, sure: c.sure, note: c.note, missed: c.missed, rows: c.rows }, c.name);
  }
});

test('goes from a recording to readings', async () => {
  const f = new Blob([file('../samples/gomx3.wav')]); f.name = 'gomx3.wav';
  const found = readFields(String(file('../samples/gomx3.h')), await readFrames(await openRecording(f)));
  const text = Object.fromEntries(found.rows[0].fields.map(x => [x.name, show(x)]));
  assert.equal(text['power.timestamp'], '2016-05-08 10:02:20 UTC'); assert.equal(text['power.battery_voltage'], '15152 mV'); assert.equal(text['radio.board_temp'], '-5.9 °C');
  assert.match(fieldsCsv(found), /gomx3_beacon_t,radio\.board_temp,-5\.9,°C,/);
});

test('takes a scale from a comment only when it is one', () => {
  for (const [text, k, add, unit] of [['// mV', 1, 0, 'mV'], ['/**< 0.1 degC */', 0.1, 0, '°C'], ['// / 20 + 3 V', 0.05, 3, 'V'], ['// bus voltage [mV]', 1, 0, 'mV'], ['// 1.25 mV per bit', 1.25, 0, 'mV'], ['// -128 degC', 1, -128, '°C'],
    ['// 3.3 V', 1, 0, ''], ['// 5V bus current', 1, 0, ''], ['// seconds since boot', 1, 0, ''], ['// range, -128', 1, 0, '']]) assert.deepEqual(scale(text), { k, add, unit, must: null }, text);
  assert.equal(scale('// = 0x42').must, 0x42n);
});

test('says what is wrong with a header', () => {
  for (const [text, why] of [['struct a { foo_t x; };', /foo_t is not defined/], ['', /no struct/], ['struct a { int *p; };', /pointer/], ['struct a { int x', /ends in the middle/], ['struct a { uint8_t x[N]; };', /N is not defined/],
    ['struct a { struct a b; };', /not defined/], ['struct a { uint8_t x : 9; };', /9 bits/], ['struct a { uint8_t x[1/0]; };', /cannot work out/]]) assert.throws(() => structs(text), { name: 'LayoutError', message: why });
  assert.throws(() => readFields('struct a { uint32_t x[9]; };', [new Uint8Array(10)]), /a is 36 bytes, and the longest frame holds 10/);
});

test('text from a radio cannot run in a spreadsheet', () => {
  assert.match(fieldsCsv(readFields('struct a { char x[8]; };', [new TextEncoder().encode('=1+1,2"3')])), /,"'=1\+1,2""3",/);
});

test('crc32c', () => assert.equal(crc32c(new TextEncoder().encode('123456789')), 0xE3069283));
