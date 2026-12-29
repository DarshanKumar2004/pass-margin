import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readTable, say, watch } from '../src/index.js';

const file = path => readFileSync(new URL(path, import.meta.url), 'utf8'), sample = file('../samples/health.csv');

test('finds the same faults as the Python library', () => {
  for (const c of JSON.parse(file('watch.json'))) {
    const r = watch(c.text ?? sample, { healthy: c.healthy });
    assert.equal(r.passes, c.passes); assert.deepEqual(r.ignored, c.ignored);
    assert.deepEqual(r.findings.map(f => [f.kind, f.since, f.until, f.told, f.ongoing, `${f.field} ${say(f)}`]), c.findings.map(f => [f.kind, f.since, f.until, f.told, f.ongoing, f.said]), c.name);
    r.findings.forEach((f, i) => assert.ok(Math.abs(f.size - c.findings[i].size) < 1e-6 * f.size));
  }
});

test('reads tables as they come', () => {
  const t = readTable('\ufeffDate;"Temp; inside";mode\n2026-01-01 00:00:10;1,5;safe\n2026-01-01T00:00:00Z;;"a ""b"""\n');
  assert.deepEqual([...t.fields], [['Temp; inside', [[1767225610, '1,5']]], ['mode', [[1767225600, 'a "b"'], [1767225610, 'safe']]]]);
  assert.deepEqual([...readTable('time,struct,field,value,unit\n5,a,t,1,V\n5,b,t,2,A').fields.keys()], ['t', 'b.t']);
  assert.throws(() => readTable('a,b\n1,2'), /time/);
  assert.equal(watch('time,a\n1700000000,1\n1700000001,2.5').findings.length, 0);
});
