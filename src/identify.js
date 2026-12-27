// Names the satellite in a recording from how its frequency drifts. The same method as python/pass_margin/identify.py.
//
// Every orbit gives its own Doppler curve at a station. For each satellite that was up, this splits the recording's
// spectrum into a part that stays still and a part that follows that satellite's curve. The right curve explains far
// more than the wrong ones, on weak signals and on any kind of modulation, without decoding anything.
import { look } from './passes.js';

export const DRIFT = 2.6e-5; // the most Doppler a satellite in low orbit has, as a share of its frequency
export const WEAK = 25;      // noise alone stays under 5, and signals that hop about on the ground under 20
const OLD = 14;       // days between an orbit and the recording. Past this, pass times are out by more than the search allows
const CLIP = 8;       // one loud moment counts no more than this many times the noise

/** Radix-2 FFT in place. */
export function makeFft(n) {
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), flip = new Uint32Array(n), bits = Math.log2(n);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
  for (let i = 0; i < n; i++) flip[i] = bits ? (flip[i >> 1] >> 1) | ((i & 1) << (bits - 1)) : 0;
  return (re, im) => {
    for (let i = 0; i < n; i++) { const j = flip[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2, step = n / size;
      for (let a = 0; a < n; a += size) for (let k = 0, w = 0; k < half; k++, w += step) {
        const i = a + k, j = i + half, xr = re[j] * cos[w] - im[j] * sin[w], xi = re[j] * sin[w] + im[j] * cos[w];
        re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
      }
    }
  };
}

const quantile = (values, q) => { const s = Float64Array.from(values).sort(), at = q * (s.length - 1), i = Math.floor(at); return s[i] + (s[Math.min(i + 1, s.length - 1)] - s[i]) * (at - i); };
export const median = values => quantile(values, 0.5);

/** Power over time and frequency in units of the noise: 0 is average noise, 1 its standard deviation. */
export async function spectrum(rec, binHz, rowSeconds, low, high, tell, clip = CLIP) {
  const n = Math.max(64, 2 ** Math.round(Math.log2(rec.rate / binHz))), step = rec.rate / n, real = rec.channels === 1, bins = [];
  for (let i = 0; i < (real ? n / 2 : n); i++) {
    const f = real ? i * step : (i - n / 2) * step;
    if ((real ? f > 100 && f < 0.46 * rec.rate : Math.abs(f) < 0.46 * rec.rate) && (low === undefined || (f >= low && f <= high))) bins.push([f, real ? i : (i + n / 2) % n]);
  }
  if (bins.length < 16) throw new Error('The recording is too narrow to search.');
  const perRow = Math.max(1, Math.round(rowSeconds * rec.rate / n)), rows = Math.max(1, Math.floor(rec.count / (perRow * n))), cols = bins.length;
  const fft = makeFft(n), window = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  const re = new Float32Array(perRow * n), im = new Float32Array(perRow * n), a = new Float64Array(n), b = new Float64Array(n), z = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    await rec.read(r * perRow * n, perRow * n, re, im);
    for (let p = 0; p < perRow; p++) {
      for (let i = 0; i < n; i++) { a[i] = re[p * n + i] * window[i]; b[i] = im[p * n + i] * window[i]; }
      fft(a, b);
      for (let c = 0; c < cols; c++) { const k = bins[c][1]; z[r * cols + c] += a[k] * a[k] + b[k] * b[k]; }
    }
    if (tell && r % 16 === 0) tell(r / rows);
  }
  for (let r = 0; r < rows; r++) {
    const row = z.subarray(r * cols, (r + 1) * cols), m = median(row) || 1;
    for (let c = 0; c < cols; c++) row[c] /= m;
  }
  // A narrow line that is always there is on the ground or in the receiver. Take those columns out.
  const floor = new Float64Array(cols), one = new Float64Array(rows), half = Math.max(2, Math.floor(500 / step));
  for (let c = 0; c < cols; c++) { for (let r = 0; r < rows; r++) one[r] = z[r * cols + c]; floor[c] = quantile(one, 0.25); }
  for (let c = 0; c < cols; c++) if (floor[c] > 1.3 * median(floor.subarray(Math.max(0, c - half), c + half + 1))) for (let r = 0; r < rows; r++) z[r * cols + c] = 1;
  const some = Float32Array.from({ length: Math.min(z.length, 200000) }, (_, i) => z[Math.floor(i * z.length / Math.min(z.length, 200000))]), mid = median(some);
  const spread = 1.4826 * median(some.map(x => Math.abs(x - mid))) || 1;
  for (let i = 0; i < z.length; i++) z[i] = Math.max(-clip, Math.min(clip, (z[i] - 1) / spread));
  return { z, rows, cols, low: bins[0][0], step, times: Float64Array.from({ length: rows }, (_, r) => rec.start + (r + 0.5) * perRow * n / rec.rate * 1000) };
}

/**
 * Splits a spectrum into a still part and a part that follows a drift, by least squares. Along frequency a shift is a
 * turn in phase, so each spatial frequency is its own two-unknown problem with an exact answer.
 */
export class Matcher {
  constructor(sp) {
    this.sp = sp; this.n = 2 ** Math.ceil(Math.log2(sp.cols)); this.k = this.n / 2;
    const { rows, cols, z } = sp, { n, k } = this, scale = 1 / Math.sqrt(cols);
    this.fft = makeFft(n); this.re = new Float32Array(rows * k); this.im = new Float32Array(rows * k); this.sumRe = new Float64Array(k); this.sumIm = new Float64Array(k);
    const a = new Float64Array(n), b = new Float64Array(n);
    for (let r = 0; r < rows; r++) {
      a.fill(0); b.fill(0); for (let c = 0; c < cols; c++) a[c] = z[r * cols + c];
      this.fft(a, b);
      for (let i = 0; i < k; i++) { this.sumRe[i] += this.re[r * k + i] = a[i + 1] * scale; this.sumIm[i] += this.im[r * k + i] = b[i + 1] * scale; }
    }
  }

  solve(drift) {
    const { rows, step } = this.sp, { k, n, re, im } = this, mean = drift.reduce((s, d) => s + d, 0) / rows;
    const cRe = new Float64Array(k), cIm = new Float64Array(k), mRe = new Float64Array(k), mIm = new Float64Array(k);
    for (let r = 0; r < rows; r++) {
      const w = 2 * Math.PI * (drift[r] - mean) / step / n, wr = Math.cos(w), wi = Math.sin(w), at = r * k;
      let tr = 1, ti = 0;
      for (let i = 0; i < k; i++) {
        const x = tr * wr - ti * wi; ti = tr * wi + ti * wr; tr = x;
        const a = re[at + i], b = im[at + i];
        cRe[i] += tr; cIm[i] += ti; mRe[i] += tr * a - ti * b; mIm[i] += tr * b + ti * a;
      }
    }
    const room = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      const a = cRe[i] / rows, b = cIm[i] / rows;
      mRe[i] -= a * this.sumRe[i] - b * this.sumIm[i]; mIm[i] -= a * this.sumIm[i] + b * this.sumRe[i];
      room[i] = rows * (1 - a * a - b * b);
    }
    return { mRe, mIm, room, mean };
  }
  /** How much of the spectrum the drift explains, in standard deviations of what noise would give. */
  score(drift) {
    const { mRe, mIm, room } = this.solve(drift);
    let gain = 0, used = 0;
    for (let i = 0; i < this.k; i++) if (room[i] > 0.05 * this.sp.rows) { gain += (mRe[i] ** 2 + mIm[i] ** 2) / room[i]; used++; }
    return used < 8 ? 0 : (gain - used) / Math.sqrt(used);
  }
  inverse(re, im) { // of a spectrum without its first term, for a real line
    const { n, k } = this, a = new Float64Array(n), b = new Float64Array(n);
    for (let i = 1; i <= k; i++) { a[i] = re[i - 1]; b[i] = -im[i - 1]; if (i < k) { a[n - i] = re[i - 1]; b[n - i] = im[i - 1]; } else b[i] = 0; }
    this.fft(a, b); // the forward transform of the conjugate is the inverse, for a real answer
    return a.map(x => x / n);
  }
  shape(drift) {
    const s = this.solve(drift), re = new Float64Array(this.k), im = new Float64Array(this.k);
    for (let i = 0; i < this.k; i++) { const d = s.room[i] + 0.05 * this.sp.rows; re[i] = s.mRe[i] / d; im[i] = s.mIm[i] / d; }
    return { re, im, mean: s.mean };
  }
  /** The middle of the moving signal in Hz from the tuning, with the drift taken off, and its own spectrum. */
  signal(drift) {
    const { re, im, mean } = this.shape(drift), { n } = this, { step, low } = this.sp, line = this.inverse(re, im), mid = median(line);
    for (let i = 0; i < n; i++) line[i] -= mid;
    const noise = 1.4826 * median(line.map(Math.abs)) || 1, smooth = line.map((x, i) => (x + (line[i - 1] || 0) + (line[i + 1] || 0)) / 3);
    let peak = 0; for (let i = 1; i < n; i++) if (smooth[i] > smooth[peak]) peak = i;
    const least = Math.max(4 * noise / Math.sqrt(3), 0.25 * smooth[peak]), gap = Math.max(2, Math.floor(300 / step));
    let lo = peak, hi = peak;
    for (let i = lo - 1, miss = 0; i >= 0 && miss < gap; i--) if (smooth[i] > least) { lo = i; miss = 0; } else miss++;
    for (let i = hi + 1, miss = 0; i < n && miss < gap; i++) if (smooth[i] > least) { hi = i; miss = 0; } else miss++;
    lo = Math.max(0, lo - 1); hi = Math.min(n - 1, hi + 1);
    let sum = 0, at = 0; for (let i = lo; i <= hi; i++) if (line[i] > 0) { sum += line[i]; at += i * line[i]; }
    return { offset: low + (sum ? at / sum : peak) * step - mean, width: (hi - lo) * step, line };
  }
  /**
   * How far the signal sits from the drift in each part of the recording, as [time, Hz]. still takes out what stays on
   * one frequency first. That helps when a wide local station is in the way. Otherwise it is better left alone, because
   * it also takes some of a wide signal with it and pulls the answer toward the drift given.
   */
  shifts(drift, parts, still) {
    const { rows, step, times } = this.sp, { k, n } = this, mean = drift.reduce((s, d) => s + d, 0) / rows, reach = Math.min(n / 2 - 2, Math.max(3, Math.floor(1500 / step)));
    const s = still ? this.shape(drift) : { re: new Float64Array(k), im: new Float64Array(k) }, restRe = new Float64Array(k), restIm = new Float64Array(k);
    const turns = each => {
      for (let r = 0; r < rows; r++) {
        const w = 2 * Math.PI * (drift[r] - mean) / step / n, wr = Math.cos(w), wi = Math.sin(w);
        let tr = 1, ti = 0;
        for (let i = 0; i < k; i++) { const x = tr * wr - ti * wi; ti = tr * wi + ti * wr; tr = x; each(r, i, tr, ti); }
      }
    };
    if (still) {
      turns((r, i, c, d) => { restRe[i] -= c * s.re[i] + d * s.im[i]; restIm[i] -= c * s.im[i] - d * s.re[i]; });
      for (let i = 0; i < k; i++) { restRe[i] = (restRe[i] + this.sumRe[i]) / rows; restIm[i] = (restIm[i] + this.sumIm[i]) / rows; }
    }
    // the same split of rows as numpy's array_split
    const ends = Array.from({ length: parts }, (_, p) => (p + 1) * Math.floor(rows / parts) + Math.min(p + 1, rows % parts)), own = ends.map(() => [new Float64Array(k), new Float64Array(k)]);
    let part = 0;
    turns((r, i, c, d) => {
      if (!i) while (r >= ends[part]) part++;
      const a = this.re[r * k + i] - restRe[i], b = this.im[r * k + i] - restIm[i];
      own[part][0][i] += c * a - d * b; own[part][1][i] += c * b + d * a;
    });
    if (!still) for (let i = 0; i < k; i++) { for (const o of own) { s.re[i] += o[0][i]; s.im[i] += o[1][i]; } s.re[i] /= rows; s.im[i] /= rows; }
    const out = [];
    own.forEach(([a, b], p) => {
      const from = p ? ends[p - 1] : 0, count = ends[p] - from, re = new Float64Array(k), im = new Float64Array(k);
      if (count < 2) return;
      let power = 0;
      for (let i = 0; i < k; i++) { const x = s.re[i] - a[i] / rows, y = s.im[i] - b[i] / rows; re[i] = a[i] * x + b[i] * y; im[i] = b[i] * x - a[i] * y; power += x * x + y * y; }
      const line = this.inverse(re, im), value = j => line[(j + n) % n];
      let at = -reach; for (let j = -reach; j <= reach; j++) if (value(j) > value(at)) at = j;
      if (value(at) < 5 * Math.sqrt(count * power * 2) / n || Math.abs(at) === reach) return;
      const bend = value(at - 1) - 2 * value(at) + value(at + 1);
      let time = 0; for (let r = from; r < ends[p]; r++) time += times[r] / count;
      out.push([time, (at + (bend ? 0.5 * (value(at - 1) - value(at + 1)) / bend : 0)) * step]);
    });
    return out;
  }
  /** How far the signal strays from the drift, in Hz, and in how many of 16 parts of the recording it was found. */
  wander(drift, parts = 16) {
    const { rows, step } = this.sp, { k, n } = this, s = this.shape(drift), reach = Math.max(3, Math.floor(1500 / step));
    const own = Array.from({ length: parts }, () => [new Float64Array(k), new Float64Array(k), 0]), stillRe = Float64Array.from(this.sumRe), stillIm = Float64Array.from(this.sumIm);
    const turns = each => {
      for (let r = 0; r < rows; r++) {
        const w = 2 * Math.PI * (drift[r] - s.mean) / step / n, wr = Math.cos(w), wi = Math.sin(w);
        let tr = 1, ti = 0;
        for (let i = 0; i < k; i++) { const x = tr * wr - ti * wi; ti = tr * wi + ti * wr; tr = x; each(r, i, tr, ti); }
      }
    };
    turns((r, i, c, d) => { stillRe[i] -= c * s.re[i] + d * s.im[i]; stillIm[i] -= c * s.im[i] - d * s.re[i]; });
    turns((r, i, c, d) => {
      const o = own[Math.min(parts - 1, Math.floor(r * parts / rows))], a = this.re[r * k + i] - stillRe[i] / rows, b = this.im[r * k + i] - stillIm[i] / rows;
      o[0][i] += c * a - d * b; o[1][i] += c * b + d * a; if (!i) o[2]++;
    });
    let found = 0, square = 0;
    for (const [a, b, count] of own) {
      if (count < 2) continue;
      const re = new Float64Array(k), im = new Float64Array(k);
      let power = 0;
      for (let i = 0; i < k; i++) { const x = s.re[i] - a[i] / rows, y = s.im[i] - b[i] / rows; re[i] = a[i] * x + b[i] * y; im[i] = b[i] * x - a[i] * y; power += x * x + y * y; }
      const line = this.inverse(re, im), noise = Math.sqrt(count * power * 2) / n;
      let at = 0; for (let j = -reach; j <= reach; j++) if (line[(j + n) % n] > line[(at + n) % n]) at = j;
      if (line[(at + n) % n] > 5 * noise) { found++; square += (at * step) ** 2; }
    }
    return { miss: found ? Math.sqrt(square / found) : Infinity, found };
  }
}

/** Doppler as a ratio at each time, from points 5 seconds apart. late is in seconds. */
export function curve(orbit, station, times, late = 0) {
  const first = times[0], last = times[times.length - 1], n = Math.max(3, Math.floor((last - first) / 5000) + 2), h = (last - first) / (n - 1), d = new Float64Array(n);
  let top = -90;
  for (let i = 0; i < n; i++) { const s = look(orbit, station, first + i * h - late * 1000); if (!s) return null; d[i] = s.doppler; top = Math.max(top, s.elevation); }
  const slope = i => i === 0 ? (-3 * d[0] + 4 * d[1] - d[2]) / 2 : i === n - 1 ? (3 * d[n - 1] - 4 * d[n - 2] + d[n - 3]) / 2 : (d[i + 1] - d[i - 1]) / 2;
  return { top, ratio: Float64Array.from(times, x => {
    const i = Math.min(n - 2, Math.max(0, Math.floor((x - first) / h))), t = (x - first) / h - i;
    return (1 + 2 * t) * (1 - t) ** 2 * d[i] + t * (1 - t) ** 2 * slope(i) + t * t * (3 - 2 * t) * d[i + 1] + t * t * (t - 1) * slope(i + 1);
  }) };
}

// Internet satellites. There are thousands, and none sends anything below 3 GHz.
const broadband = name => /^(STARLINK|ONEWEB|KUIPER|LEO-|QIANFAN|HULIANWANG)/i.test(name);

const rivals = (best, other) => { const ratio = other.score / best.score; return ratio > 0.985 || (ratio > 0.9 && Math.abs(other.late) < Math.abs(best.late) + 2); };
const follows = m => Math.abs(m.late) <= 15 && m.found >= 4 && m.span > 40 && m.miss < Math.max(Math.min(30, 0.2 * m.span), Math.min(300, 0.07 * m.span));

/**
 * Which satellite is in a recording from openRecording. orbits are from readOrbit, each with a norad number.
 * zones are UTC offsets in hours to try when the file does not say its time is UTC. progress gets (text, share done).
 */
export async function identify(rec, station, orbits, { zones = [0], progress = () => {}, signals = {} } = {}) {
  if (rec.start == null) throw new Error('The file does not say when it was recorded.');
  if (!rec.hz) throw new Error('The file does not say what it was tuned to.');
  if (!rec.rate) throw new Error('The file does not say its sample rate.');
  if (rec.seconds < 45) throw new Error('This needs at least 45 seconds of recording. A few minutes is better.');
  const away = o => Math.abs(o.epoch - rec.start) / 86400000, fresh = orbits.filter(o => away(o) < OLD);
  if (orbits.length && !fresh.length) throw new Error(`The orbits are ${Math.round(orbits.reduce((least, o) => Math.min(least, away(o)), Infinity))} days away from the recording. It needs orbits from within ${OLD} days of it.`);
  const newest = new Map(); // one orbit for each satellite, so that none is its own rival
  for (const o of fresh) if (!(newest.get(o.norad)?.epoch >= o.epoch)) newest.set(o.norad, o);
  orbits = [...newest.values()].filter(o => rec.hz > 3e9 || !broadband(o.name));
  const coarse = await spectrum(rec, Math.max(60, rec.rate / 4096), Math.max(1, rec.seconds / 600), undefined, undefined, f => progress('Reading the recording', 0.45 * f));
  let matcher = new Matcher(coarse);
  const leaders = [], offsets = rec.zone === 'utc' ? [0] : [...new Set(zones)];
  let tried = 0;
  for (const zone of offsets) {
    const moved = -zone * 3600000, times = coarse.times.map(t => t + moved), first = times[0], last = times[times.length - 1], probes = Math.max(3, Math.floor((last - first) / 120000) + 1);
    for (let i = 0; i < orbits.length; i++) {
      if (i % 200 === 0) { progress('Comparing it with every satellite that was up', 0.45 + 0.25 * (offsets.indexOf(zone) + i / orbits.length) / offsets.length); await new Promise(r => setTimeout(r)); }
      let up = false;
      for (let p = 0; p < probes && !up; p++) { const s = look(orbits[i], station, first + p * (last - first) / (probes - 1)); if (!s) break; up = s.elevation > 0; }
      const c = up && curve(orbits[i], station, times);
      if (!c) continue;
      tried++;
      const drift = c.ratio.map(d => d * rec.hz);
      leaders.push({ score: matcher.score(drift), drift, moved, orbit: orbits[i] });
      if (leaders.length > 60) { leaders.sort((a, b) => b.score - a.score); leaders.length = 30; }
    }
  }
  leaders.sort((a, b) => b.score - a.score);
  const best = leaders[0];
  if (!best || best.score < WEAK / 4) return { verdict: 'none', best: null, likely: false, rivals: 0, matches: [], tried, strength: best?.score || 0, start: rec.start, spectrum: coarse };
  // Look again at the leaders, closely, and let the clock be a few seconds out.
  const center = matcher.signal(best.drift).offset, span = Math.min(2 * DRIFT * rec.hz, 0.9 * rec.rate);
  const fine = await spectrum(rec, 25, Math.max(0.5, rec.seconds / 900), center - span, center + span, f => progress('Looking closely at the best ones', 0.7 + 0.2 * f));
  matcher = new Matcher(fine);
  const finals = [], close = leaders.slice(0, 20).filter(l => l.score >= 0.3 * best.score);
  for (const l of close) {
    progress('Looking closely at the best ones', 0.9 + 0.1 * finals.length / close.length); await new Promise(r => setTimeout(r));
    const times = fine.times.map(t => t + l.moved), tries = new Map();
    const drift = late => curve(l.orbit, station, times, late)?.ratio.map(d => d * rec.hz);
    const attempt = late => { if (!tries.has(late)) { const d = drift(late); tries.set(late, d ? matcher.score(d) : 0); } };
    const top = () => [...tries].reduce((a, b) => b[1] > a[1] ? b : a)[0];
    for (let late = -12; late <= 12; late += 4) attempt(late);
    for (const size of [2, 1, 0.5, 0.25]) { const at = top(); attempt(at - size); attempt(at + size); }
    const late = top(), d = drift(late), { offset, width, line } = matcher.signal(d), hz = rec.hz + offset;
    const near = (signals[l.orbit.norad] || []).reduce((a, s) => !a || Math.abs(s[0] * 1e6 - hz) < Math.abs(a[0] * 1e6 - hz) ? s : a, null);
    finals.push({ name: l.orbit.name, norad: l.orbit.norad, orbit: l.orbit, score: tries.get(late), late, offset, hz, width, line, listed: near, ...matcher.wander(d),
      span: Math.max(...d) - Math.min(...d), elevation: curve(l.orbit, station, times, late).top, drift: d, moved: l.moved });
  }
  // Fresh orbits are good to a second or two, so of two that fit, the one that is on time comes first.
  finals.sort((a, b) => b.score / (1 + (b.late / 12) ** 2) - a.score / (1 + (a.late / 12) ** 2));
  const strength = Math.max(...finals.map(m => m.score));
  for (const m of finals) m.score /= strength;
  const alike = finals.filter(m => m === finals[0] || rivals(finals[0], m)), on = alike.filter(m => m.listed && Math.abs(m.listed[0] * 1e6 - m.hz) < 10000);
  const verdict = strength < WEAK || !follows(finals[0]) ? 'weak' : alike.length > 1 ? 'close' : 'clear';
  // Of several that fit equally, the only one listed on that frequency is the likely one.
  const answer = verdict === 'clear' ? finals[0] : verdict === 'close' ? (on.length === 1 ? on[0] : finals[0]) : null;
  progress('Done', 1);
  return { verdict, best: answer, likely: verdict === 'close' && on.length === 1, rivals: alike.length, matches: finals, tried, strength, start: rec.start + finals[0].moved, spectrum: fine };
}
