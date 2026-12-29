// Says when a satellite's readings stop looking like they used to. The same as python/pass_margin/watch.py.
export const LEAST = 20; // passes to learn from before judging
const DENSE = 12, SURE = 2, SETTLED = 20; // passes in a row after which something odd is taken as how it is now
const WHAT = ['level', 'level', 'level', 'level', 'level', 'range', 'noise', 'noise', 'jump', 'noise', 'noise', 'outliers', 'outliers', 'stuck', 'noise', 'wave', 'jump'];
const SAYS = {
  level: ['reads higher than it used to', 'reads lower than it used to'], range: ['moves more than it used to', 'moves less than it used to'],
  noise: ['is noisier than it used to be', 'is smoother than it used to be'], jump: ['jumps in a way it did not before', 'changes in smaller steps than before'],
  outliers: ['spends its time at other values than it used to', 'spends its time at other values than it used to'],
  stuck: ['stands still for longer than it used to', 'stands still less than it used to'], wave: ['goes up and down more often than it used to', 'goes up and down less often than it used to'],
};

// ---- numbers
const sum = a => { let s = 0; for (const v of a) s += v; return s; };
const mean = a => sum(a) / a.length;
const std = a => { const m = mean(a); let s = 0; for (const v of a) s += (v - m) ** 2; return Math.sqrt(s / a.length); };
const sorted = a => Float64Array.from(a).sort();
function at(s, q) { const x = q * (s.length - 1), i = Math.floor(x); return i + 1 < s.length ? s[i] + (x - i) * (s[i + 1] - s[i]) : s[i]; }
const quantile = (a, q) => at(sorted(a), q);
const median = a => quantile(a, .5);
const column = (rows, j) => rows.map(r => r[j]);
function inverse(m) {
  const n = m.length, a = m.map((r, i) => { const w = new Float64Array(2 * n); w.set(r); w[n + i] = 1; return w; });
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    [a[i], a[p]] = [a[p], a[i]];
    const d = a[i][i];
    for (let c = i; c < 2 * n; c++) a[i][c] /= d;
    for (let r = 0; r < n; r++) if (r !== i && a[r][i]) { const f = a[r][i]; for (let c = i; c < 2 * n; c++) a[r][c] -= f * a[i][c]; }
  }
  return a.map(r => r.slice(n));
}
/** z' z / by, plus ridge on the diagonal. */
function spread(z, by, ridge) {
  const k = z[0].length, out = Array.from({ length: k }, () => new Float64Array(k));
  for (const r of z) for (let i = 0; i < k; i++) { const v = r[i], o = out[i]; if (v) for (let j = i; j < k; j++) o[j] += v * r[j]; }
  for (let i = 0; i < k; i++) { for (let j = i; j < k; j++) out[j][i] = out[i][j] /= by; out[i][i] += ridge; }
  return out;
}
const clip = v => Math.max(-20, Math.min(20, v));

// ---- reading a table
function when(text) {
  text = text.trim();
  if (/^-?\d+(\.\d*)?$/.test(text)) { const v = +text; return v > 1e11 ? v / 1000 : v; }
  if (!/^\d{4}-\d\d-\d\d/.test(text)) return null;
  const t = Date.parse(text.length > 10 ? text.replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/i.test(text) ? '' : 'Z') : text);
  return Number.isFinite(t) ? t / 1000 : null;
}
function lines(text) {
  const start = text.slice(0, 2000), by = [',', ';', '\t'].map(c => [c, start.split(c).length]).reduce((a, b) => b[1] > a[1] ? b : a)[0], out = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += c; i++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === by) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); if (row.length > 1 || cell) out.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out;
}
/** { fields: Map(name, [[seconds, value]]), units } from a CSV that readings were saved to, or from any CSV with a time column. */
export function table(text) {
  const rows = lines(text.replace(/^\ufeff/, ''));
  if (rows.length < 2) throw new Error('There is nothing in this table');
  const names = rows[0].map(h => h.trim()), head = names.map(h => h.toLowerCase()), time = head.findIndex(h => /time|date|utc|epoch/.test(h));
  if (time < 0) throw new Error('The table needs a column with the time');
  const fields = new Map(), units = {}, owner = {}, long = head.findIndex(h => ['field', 'channel', 'name', 'parameter', 'sensor'].includes(h)), value = head.indexOf('value');
  const [struct, meaning, unit] = ['struct', 'meaning', 'unit'].map(h => head.indexOf(h));
  for (const r of rows.slice(1)) {
    const t = time < r.length ? when(r[time]) : null;
    if (t === null) continue;
    let cells = [];
    if (long >= 0 && value >= 0) {
      if (r.length > Math.max(long, value)) {
        let name = r[long].trim();
        if (struct >= 0 && (owner[name] ??= r[struct]) !== r[struct]) name = `${r[struct]}.${name}`;
        const means = meaning >= 0 && r[meaning] || '';
        cells = [[name, means && !means.endsWith('UTC') ? means : r[value]]];
        if (unit >= 0 && r[unit] !== undefined) units[name] = r[unit];
      }
    } else cells = r.slice(0, names.length).map((v, i) => [names[i], v]).filter((_, i) => i !== time);
    for (let [name, v] of cells) {
      v = v.trim();
      if (!v || /^(nan|null|none)$/i.test(v)) continue;
      if (/^[+-]?(inf|infinity)$/i.test(v)) continue;
      if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v)) v = +v;
      if (!fields.has(name)) fields.set(name, []);
      fields.get(name).push([t, v]);
    }
  }
  if (!fields.size) throw new Error('No row in this table has a time that can be read');
  for (const v of fields.values()) v.sort((a, b) => a[0] - b[0]);
  return { fields, units };
}
/** Where each pass begins. A gap of over 20 minutes parts two passes. Without gaps, 200 samples are taken together. */
export function split(times) {
  const all = sorted(new Set(times)), starts = all.filter((t, i) => !i || t - all[i - 1] > 1200);
  return [...(starts.length < LEAST && all.length > 200 * LEAST ? all.filter((_, i) => i % 200 === 0) : starts)];
}

// ---- two models: a row of numbers against the rows before it, and each reading against the others
function shape(x) {
  const steps = a => { const o = new Float64Array(Math.max(0, a.length - 1)); for (let i = 0; i < o.length; i++) o[i] = a[i + 1] - a[i]; return o; };
  const d = steps(x), dd = steps(d), a = d.map(Math.abs), tiny = 1e-12, own = std(x), s = own + 1e-30, m = mean(x), k = Math.max(1, Math.floor(x.length / 20));
  const c = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) c[i + 1] = c[i] + x[i];
  const smooth = Float64Array.from({ length: x.length + 1 - k }, (_, i) => (c[i + k] - c[i]) / k);
  const peaks = v => { let n = 0; for (let i = 1; i < v.length - 1; i++) if (v[i] > v[i - 1] && v[i] > v[i + 1]) n++; return n; };
  const o = sorted(x), big = a.reduce((p, q) => Math.max(p, q), 0), ds = std(d), dds = std(dd);
  let z3 = 0, z4 = 0;
  for (const v of x) { const z = (v - m) / s; z3 += z ** 3; z4 += z ** 4; }
  return [at(o, 0), at(o, .1), at(o, .5), at(o, .9), at(o, 1), own, Math.log(ds + tiny), Math.log(dds + tiny), Math.log(big + tiny), Math.log((ds + tiny) / (s + tiny)), Math.log((dds + tiny) / (ds + tiny)),
    z3 / x.length, z4 / x.length, a.filter(v => v < tiny).length / a.length, peaks(x) / (x.length - 2), peaks(smooth), big / (mean(a) + 1e-30)];
}
class Shape {
  constructor(a) {
    const n = a.length, cols = a[0].map((_, j) => column(a, j));
    this.middle = cols.map(median);
    this.scale = cols.map((c, j) => Math.max(1.4826 * median(c.map(v => Math.abs(v - this.middle[j]))), .3 * std(c), 1e-12));
    const z = a.map(r => this.z(r)), out = new Float64Array(n);
    [this.mean, this.p] = this.fit(z);
    for (let f = 0; f < 10; f++) { // each row judged by a model that has not seen it
      const [m, p] = this.fit(z.filter((_, i) => i % 10 !== f));
      for (let i = f; i < n; i += 10) out[i] = this.far(z[i], m, p);
    }
    this.usual = median(out);
    this.limit = Math.max(1.1 * quantile(out, .98), 1.5 * this.usual);
  }
  z(r) { return r.map((v, j) => clip((v - this.middle[j]) / this.scale[j])); }
  fit(z) { const m = z[0].map((_, j) => mean(column(z, j))); return [m, inverse(spread(z.map(r => r.map((v, j) => v - m[j])), Math.max(1, z.length - 1), .3))]; }
  far(z, m, p) { const d = z.map((v, j) => v - m[j]); return Math.sqrt(sum(d.map((v, i) => v * sum(d.map((w, j) => w * p[i][j]))))); }
  judge(row) {
    const z = this.z(row), pull = z.map((_, i) => sum(z.map((v, j) => this.p[i][j] * (v - this.mean[j]))) / Math.sqrt(this.p[i][i]));
    return { size: (this.far(z, this.mean, this.p) - this.usual) / (this.limit - this.usual), apart: pull };
  }
}
class Others {
  constructor(blocks) {
    const cols = blocks[0][0].map((_, j) => blocks.flatMap(b => column(b, j)));
    this.middle = cols.map(mean);
    this.scale = cols.map(c => { const u = sorted(new Set(c)); let step = u.length > 1 ? Infinity : 0; for (let i = 1; i < u.length; i++) step = Math.min(step, u[i] - u[i - 1]); return Math.max(std(c), step, 1e-12); });
    this.w = this.fit(blocks);
    const s = [];
    for (let f = 0; f < 5; f++) { // each pass judged by a model that has not seen it
      const w = this.fit(blocks.filter((_, i) => i % 5 !== f));
      for (let i = f; i < blocks.length; i += 5) s[i] = this.sum(blocks[i], w);
    }
    this.usual = [0, 1].map(k => cols.map((_, j) => median(s.map(v => v[k][j]))));
    this.limit = [0, 1].map(k => cols.map((_, j) => 1.3 * s.reduce((m, v) => Math.max(m, Math.abs(v[k][j] - this.usual[k][j])), 0) + .02));
  }
  fit(blocks) {
    const z = blocks.flatMap(b => b.map(r => r.map((v, j) => (v - this.middle[j]) / this.scale[j]))), p = inverse(spread(z, z.length, .003));
    return p.map((r, i) => r.map((v, j) => v / p[j][j])); // z times this = each reading less what the others make of it
  }
  sum(block, w) {
    const k = this.middle.length, r = Array.from({ length: k }, () => []);
    for (const row of block) { const z = row.map((v, j) => clip((v - this.middle[j]) / this.scale[j])); for (let j = 0; j < k; j++) { let s = 0; for (let i = 0; i < k; i++) s += z[i] * w[i][j]; r[j].push(s); } }
    return [r.map(mean), r.map(std)];
  }
  judge(block) {
    const s = this.sum(block, this.w);
    let size = -1, top = 0, noisy = false;
    for (const k of [0, 1]) for (let j = 0; j < this.middle.length; j++) {
      const d = (s[k][j] - this.usual[k][j]) / this.limit[k][j], f = k ? Math.max(0, d) : Math.abs(d);
      if (f > size) { size = f; top = j; noisy = k === 1; }
    }
    let off = 0;
    if (!noisy) { // one wrong reading also spoils what is made of the others: which one explains it all?
      const e = s[0].map((v, j) => (v - this.usual[0][j]) / this.limit[0][j]);
      let best = -1;
      this.w.forEach((row, i) => {
        const mark = row.map((v, j) => v / this.limit[0][j]), long = Math.sqrt(sum(mark.map(v => v * v))), match = sum(mark.map((v, j) => v * e[j])) / long;
        if (Math.abs(match) > best) { best = Math.abs(match); top = i; off = match / long * this.scale[i]; }
      });
    }
    const reads = mean(column(block, top));
    return { size, top, noisy, reads, should: reads - off };
  }
}
/** For each pass a block of the readings at each moment (at most 60), each reading held until the next. null where one is missing. */
function frames(data, fields, starts) {
  const all = sorted(new Set(fields.flatMap(k => data.get(k).map(p => p[0])))), held = fields.map(() => ({ i: 0 })), out = [];
  let a = 0;
  starts.forEach((start, n) => {
    const end = starts[n + 1] ?? Infinity, times = [];
    while (a < all.length && all[a] < start) a++;
    while (a < all.length && all[a] < end) times.push(all[a++]);
    let block = times.map(() => []), whole = times.length > 0;
    fields.forEach((k, f) => {
      const p = data.get(k), h = held[f];
      while (h.i < p.length && p[h.i][0] < start) h.i++;
      if (h.i >= p.length || p[h.i][0] >= end) { whole = false; return; }
      times.forEach((t, j) => { while (h.i + 1 < p.length && p[h.i + 1][0] <= t) h.i++; block[j].push(p[h.i][1]); });
    });
    if (whole && block.length > 60) block = Array.from({ length: 60 }, (_, i) => block[Math.floor(i * block.length / 60)]);
    out.push(whole ? block : null);
  });
  return out;
}
class Kept {
  constructor(make) { this.make = make; this.rows = []; this.run = []; this.model = null; this.at = 0; }
  ready() {
    const n = this.rows.length;
    if (n < LEAST) return null;
    if (!this.model || n >= 1.1 * this.at) { this.model = this.make(this.rows.slice(-1000)); this.at = n; }
    return this.model;
  }
  /** Odd passes teach nothing, until there are so many in a row that this is how it is now. A single one just over the limit was chance. */
  keep(row, size, closed) {
    if (closed) return;
    if (size <= 1) { if (this.run.length === 1 && this.run[0][1] < SURE) this.rows.push(this.run[0][0]); this.run = []; this.rows.push(row); return; }
    this.run.push([row, size]);
    if (this.run.length === SETTLED) { for (const [r] of this.run) this.rows.push(r); this.at = 0; this.run = []; }
  }
}
function number(v, unit = '') {
  if (typeof v === 'string') return v;
  const s = Math.abs(v) < 1e4 ? (Math.abs(v) < 1e-4 && v ? v.toExponential(3).replace(/\.?0*e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2') : String(+v.toPrecision(4))) : v.toFixed(0);
  return s + (unit ? ` ${unit}` : '');
}
function kindOf(values) {
  const some = new Set(values);
  if (values.some(v => typeof v === 'string')) return some.size <= 12 ? 'state' : 'text';
  const whole = [...some].every(Number.isInteger);
  if (some.size <= 6 && whole) return 'state';
  let up = 0, down = 0;
  for (let i = 1; i < values.length; i++) { if (values[i] > values[i - 1]) up++; else if (values[i] < values[i - 1]) down++; }
  return whole && up >= 5 && down <= .05 * (up + down) && (some.size > 20 || !down) ? 'up' : 'measure';
}

/** Judges each pass against the ones before it. data is CSV text, or what table() returns. healthy = Unix seconds up to which the satellite is
    known to have been well: it learns from all of that and from nothing after it. Returns { findings, passes, judged, ignored, starts, fields, units }. */
export function watch(data, { healthy = null } = {}) {
  const { fields: all, units } = typeof data === 'string' ? table(data) : data, starts = split([...all.values()].flatMap(v => v.map(p => p[0]))), n = starts.length;
  const kinds = new Map([...all].map(([k, v]) => [k, kindOf(v.map(p => p[1]))])), parts = new Map(), marks = [];
  for (const [k, p] of all) { let i = 0; parts.set(k, starts.map((_, j) => { const o = [], end = starts[j + 1] ?? Infinity; while (i < p.length && p[i][0] < end) o.push(p[i++][1]); return o; })); }
  const free = healthy === null ? 0 : Math.max(LEAST, starts.filter(t => t < healthy).length), closed = i => free > 0 && i >= free;
  for (const [k, kind] of kinds) {
    const u = units[k] || '';
    if (kind === 'state') {
      const seen = new Set();
      let passes = 0, before;
      parts.get(k).forEach((vs, i) => {
        const fresh = [...new Set(vs)].filter(v => !seen.has(v));
        if (fresh.length && passes >= LEAST) {
          if (typeof before === 'number' && fresh.length === 1 && fresh[0] === before + 1 && fresh[0] > Math.max(...seen)) marks.push([i, k, 'count', .5, `went up from ${number(before)} to ${number(fresh[0])}`]);
          else marks.push([i, k, 'state', 2, `is ${number(fresh[0], u)} for the first time, it was ${number(before, u)}`]);
        }
        vs.forEach(v => seen.add(v));
        if (vs.length) { before = vs.at(-1); passes++; }
      });
    } else if (kind === 'up') {
      const steps = all.get(k).map((p, i, a) => i ? Math.abs(p[1] - a[i - 1][1]) : 0).filter(v => v), least = 3 * median(steps); // frames in the wrong order are no restart
      let last = null;
      parts.get(k).forEach((vs, i) => { for (const v of vs) { if (last !== null && (v < last - least || v < last / 2)) marks.push([i, k, 'back', 1.5, `went back from ${number(last)} to ${number(v)}, as after a restart`]); last = v; } });
    } else if (kind === 'measure') { // one that moved in every pass and has stopped
      let moved = 0, count = 0, still = [];
      parts.get(k).forEach((vs, i) => {
        if (vs.length < 3) return;
        const stuck = vs.every(v => v === vs[0]);
        still = stuck ? [...still, i] : [];
        if (still.length >= 3 && count >= LEAST && moved / count > .95) {
          const text = `has stood still at ${number(vs[0], u)}`;
          if (still.length === 3) for (const j of still.slice(0, 2)) marks.push([j, k, 'still', .5, text]);
          marks.push([i, k, 'still', 2 + still.length / 4, text]);
        }
        else { count++; moved += !stuck; }
      });
    }
  }
  const measures = [...kinds.keys()].filter(k => kinds.get(k) === 'measure'), dense = measures.filter(k => median(parts.get(k).filter(v => v.length).map(v => v.length)) >= DENSE);
  for (const k of dense) { // the shape of each reading, where a pass has enough samples
    const kept = new Kept(rows => new Shape(rows));
    parts.get(k).forEach((vs, i) => {
      if (vs.length < DENSE) return;
      const row = shape(vs), model = i >= free && kept.ready();
      let size = 0;
      if (model) {
        const j = model.judge(row);
        size = j.size;
        if (size > 1) { const top = j.apart.reduce((b, v, q) => Math.abs(v) > Math.abs(j.apart[b]) ? q : b, 0); marks.push([i, k, WHAT[top], size, SAYS[WHAT[top]][+(j.apart[top] < 0)]]); }
      }
      kept.keep(row, size, closed(i));
    });
  }
  const fit = measures.filter(k => parts.get(k).filter(v => v.length).length >= .8 * n);
  if (fit.length) { // how the readings fit together
    const kept = new Kept(rows => new Others(rows)), who = fit.length > 1 ? 'the other readings point' : 'earlier passes point';
    frames(all, fit, starts).forEach((block, i) => {
      if (!block) return;
      const model = i >= free && kept.ready();
      let size = 0;
      if (model) {
        const j = model.judge(block), u = units[fit[j.top]] || '';
        size = j.size;
        if (size > 1) marks.push([i, fit[j.top], 'apart', size, j.noisy ? 'jumps about more than the other readings explain' : `reads ${number(j.reads, u)}, where ${who} to about ${number(j.should, u)}`]);
      }
      kept.keep(block, size, closed(i));
    });
  }
  let last = -Infinity;
  for (const v of all.values()) last = Math.max(last, v.at(-1)[0]);
  return { findings: join(marks, starts, last), passes: n, judged: Math.max(0, n - LEAST), ignored: [...kinds.keys()].filter(k => kinds.get(k) === 'text' || (kinds.get(k) === 'measure' && !dense.includes(k) && !fit.includes(k))), starts, fields: all, units };
}
/** A finding as a sentence without its time and field. */
export const say = f => f.text + (f.passes > 1 ? `, for ${f.passes} passes` : '') + (f.ongoing && f.passes > 1 ? ', still' : f.passes >= SETTLED && f.kind !== 'still' ? ', and since then that is taken as normal' : '');
/** One finding for each stretch of passes in which the same reading is odd. */
function join(marks, starts, last) {
  const out = [], alone = ['state', 'back', 'count'], group = kind => SAYS[kind] ? 'shape' : kind;
  for (const name of new Set(marks.map(m => m[1]))) for (const g of ['state', 'back', 'count', 'still', 'apart', 'shape']) {
    let open = null, seen = -9;
    for (const [i, , kind, size, text] of marks.filter(m => m[1] === name && group(m[2]) === g).sort((a, b) => a[0] - b[0])) {
      const end = starts[i + 1] ?? last;
      if (open && i - seen <= 2 && !alone.includes(kind)) { open.until = end; open.passes++; if (size > open.size) Object.assign(open, { size, text, kind }); }
      else out.push(open = { field: name, kind, since: starts[i], until: end, passes: 1, size, text, told: 0 });
      seen = i;
      open.ongoing = i === starts.length - 1;
      if (!open.told && ((open.passes > 1 && kind !== 'still') || open.size >= SURE || alone.includes(kind))) open.told = starts[i];
    }
  }
  return out.filter(f => f.told).sort((a, b) => a.since - b.since || b.size - a.size);
}
