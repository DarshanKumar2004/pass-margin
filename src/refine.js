// Corrects a satellite's orbit from recordings of its passes. The same method as python/pass_margin/refine.py.
//
// A satellite's Doppler says when it came closest and how fast it went by, which is enough to move the orbit onto what
// was heard. One pass fixes when the satellite comes by. Passes hours apart also fix how long it takes to go around.
import { look, movedOrbit, elements } from './passes.js';
import { DRIFT, WEAK, Matcher, curve, spectrum, median } from './identify.js';

const RAD = Math.PI / 180, TURN = 2 * Math.PI;
const LOOSE = [25 * RAD, 0.02 * TURN / 1440, RAD, 0.1 * RAD]; // how far out the orbit may be: along the track, turns per day, plane, tilt
const STEP = [1e-4, 1e-9, 1e-4, 1e-4], SIZE = [1e-1, 1e-5, 1e-2, 1e-2], LIMIT = [6 * RAD, 1e-5, 1.5 * RAD, 0.1 * RAD];
const GOOD = 40;  // Hz. Good enough for the widest signals
const FLOOR = 4;  // Hz. No measurement is trusted more than this
const plus = (a, b) => a.map((x, i) => x + b[i]);
const motion = orbit => elements(orbit).MEAN_MOTION * TURN / 1440; // rad per minute
const rest = () => new Promise(r => setTimeout(r));

/** The inverse of a small symmetric matrix. */
function inverse(m) {
  const n = m.length, a = m.map((row, i) => [...row, ...row.map((_, j) => +(i === j))]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c]; for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = a[r][c]; if (f) for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j]; }
  }
  return a.map(row => row.slice(n));
}

class Pass {
  constructor(rec, station) { this.rec = rec; this.station = station; this.parts = Math.floor(Math.min(40, Math.max(8, rec.seconds / 15))); this.still = false; }
  async open(tell) { this.coarse = new Matcher(await spectrum(this.rec, Math.max(60, this.rec.rate / 4096), Math.max(1, this.rec.seconds / 600), undefined, undefined, tell)); return this; }
  drift(orbit, matcher) { return curve(orbit, this.station, matcher.sp.times)?.ratio.map(d => d * this.rec.hz); }
  score(orbit) { const d = this.drift(orbit, this.coarse); return d ? this.coarse.score(d) : 0; }
  async lookClosely(orbit) {
    const center = this.coarse.signal(this.drift(orbit, this.coarse)).offset, span = Math.min(2 * DRIFT * this.rec.hz, 0.9 * this.rec.rate);
    this.matcher = new Matcher(await spectrum(this.rec, 25, Math.max(0.5, this.rec.seconds / 900), center - span, center + span));
  }
  shifts(orbit) { return this.matcher.shifts(this.drift(orbit, this.matcher), this.parts, this.still); }
  /** How far in Hz a signal this wide may stray and still be this satellite. A thin line shows its drift far more exactly. */
  allowed(orbit) {
    const { line } = this.matcher.signal(this.drift(orbit, this.matcher)), noise = 1.4826 * median(line.map(Math.abs)) || 1;
    let one = 0, two = 0; for (const x of line) if (x > 5 * noise) { one += x; two += x * x; }
    return Math.max(10, two ? 0.01 * one * one / two * this.matcher.sp.step : 0);
  }
}

/** The change along the track, and of the plane, that explains most of one recording. width is in seconds. */
async function search(p, orbit, from, width, tell) {
  const turn = motion(orbit) / 60, tried = [];
  let best = [];
  for (let late = -width, i = 0; late <= width; late += 3, i++) {
    if (i % 20 === 0) { tell((late + width) / (2 * width)); await rest(); }
    const change = plus(from, [-late * turn, 0, 0, 0]), o = movedOrbit(orbit, change);
    if (![0, 1, 2, 3].some(q => look(o, p.station, p.rec.start + q / 3 * p.rec.seconds * 1000)?.elevation >= 0)) continue; // below the horizon
    best.push([p.score(o), change]);
  }
  best.sort((a, b) => b[0] - a[0]);
  if (!best.length) return [0, from];
  tried.push(best[0]);
  for (const [, change] of best.slice(0, 6)) {
    await rest();
    for (const plane of [-1.5, -0.75, 0.75, 1.5]) for (const late of [-6, -3, 0, 3, 6]) { const c = plus(change, [-late * turn, 0, plane * RAD, 0]); tried.push([p.score(movedOrbit(orbit, c)), c]); }
  }
  let [score, change] = tried.reduce((a, b) => b[0] > a[0] ? b : a);
  const size = [1.5 * turn, 0, 0.4 * RAD, 0];
  for (let round = 0; round < 4; round++) {
    for (const i of [0, 2]) for (const sign of [-1, 1]) {
      const c = [...change]; c[i] += sign * size[i];
      const s = p.score(movedOrbit(orbit, c)); if (s > score) { score = s; change = c; }
    }
    size[0] /= 2; size[2] /= 2;
  }
  return [score, change];
}

/** Least squares over every recording at once, each with its own frequency error. */
async function fit(passes, orbit, change) {
  const n = 4 + passes.length;
  let last = null;
  for (let round = 0; round < 40; round++) {
    await rest();
    const here = movedOrbit(orbit, change), near = STEP.map((s, i) => movedOrbit(orbit, change.map((x, j) => x + (i === j ? s : 0)))), a = [], b = [], own = [], misses = [];
    for (const [j, p] of passes.entries()) {
      const found = p.shifts(here);
      if (found.length < 0.4 * p.parts) return null;
      const middle = median(found.map(f => f[1]));
      misses.push(1.4826 * median(found.map(f => Math.abs(f[1] - middle)))); // as things stand, before this step
      for (const [t, off] of found) {
        const base = look(here, p.station, t).doppler, row = new Array(n).fill(0);
        near.forEach((o, i) => { row[i] = (look(o, p.station, t).doppler - base) * p.rec.hz / STEP[i] * SIZE[i]; });
        row[4 + j] = 100; a.push(row); b.push(off); own.push(j);
      }
    }
    const cost = misses.reduce((s, m) => s + m, 0);
    let weight = b.map(() => 1), noise = FLOOR, x, covariance;
    for (let again = 0; again < 6; again++) { // set aside parts where something else was louder
      const m = Array.from({ length: n }, () => new Array(n).fill(0)), v = new Array(n).fill(0);
      for (let r = 0; r < b.length; r++) { const w = (weight[r] / noise) ** 2; for (let i = 0; i < n; i++) { v[i] += w * a[r][i] * b[r]; for (let k = 0; k < n; k++) m[i][k] += w * a[r][i] * a[r][k]; } }
      for (let i = 0; i < 4; i++) { m[i][i] += (SIZE[i] / LOOSE[i]) ** 2; v[i] -= SIZE[i] * change[i] / LOOSE[i] ** 2; }
      covariance = inverse(m); x = covariance.map(row => row.reduce((s, c, i) => s + c * v[i], 0));
      const left = b.map((y, r) => Math.abs(y - a[r].reduce((s, c, i) => s + c * x[i], 0)));
      noise = Math.max(FLOOR, 1.4826 * median(left)); weight = left.map(l => 1 / Math.sqrt(Math.max(1, l / (2 * noise))));
    }
    const wide = noise > FLOOR ? 4 : 1; // neighbouring parts of a wide signal are not independent
    if (!last || cost < last.cost) last = { change, misses, cost, covariance: covariance.slice(0, 4).map((row, i) => row.slice(0, 4).map((c, k) => c * SIZE[i] * SIZE[k] * wide)) };
    let jump = SIZE.map((s, i) => x[i] * s);
    const most = Math.max(1, ...jump.map((d, i) => Math.abs(d) / LIMIT[i]));
    jump = jump.map(d => d / most); change = plus(change, jump);
    if ((Math.abs(jump[0]) < 1e-5 && Math.abs(jump[2]) < 1e-5 && Math.abs(jump[1]) < 1e-9) || (round > 12 && cost > 1.02 * last.cost)) break;
  }
  return last;
}

/** The best fit from several places to start, with the still part left in or taken out. */
async function bestFit(passes, orbit, guesses) {
  const newest = passes.at(-1);
  let found = null, keep = false;
  for (const still of [false, true]) {
    newest.still = still;
    for (const guess of guesses) { const got = await fit(passes, orbit, guess); if (got && (!found || got.cost < 0.95 * found.cost)) { found = got; keep = still; } }
    if (found && Math.max(...found.misses) < GOOD) break;
  }
  newest.still = keep;
  return found;
}

/**
 * Moves an orbit onto what was heard in one or more recordings of the same satellite, from one station. recordings come
 * from openRecording. late is how many seconds early or late to look. progress gets (text, share done).
 * Returns { ok, orbit, heard, late(time), unsure(time) }, where the last two are seconds along the track at a Unix time in ms.
 */
export async function refine(orbit, recordings, station, { late = 600, progress = () => {} } = {}) {
  for (const r of recordings) {
    if (r.start == null || !r.hz || !r.rate) throw new Error(`${r.name} does not say ${r.start == null ? 'when it was recorded' : !r.hz ? 'what it was tuned to' : 'its sample rate'}.`);
    if (r.seconds < 90) throw new Error(`${r.name} is too short. This needs at least 90 seconds, and the middle of the pass matters most.`);
  }
  const epoch = +orbit.epoch, minutes = t => (t - epoch) / 60000, turn = motion(orbit), done = [], heard = new Map(), recs = [...recordings].sort((a, b) => Math.abs(a.start - epoch) - Math.abs(b.start - epoch));
  let change = [0, 0, 0, 0], covariance = LOOSE.map((s, i) => LOOSE.map((_, k) => i === k ? s * s : 0)), misses = [];
  const spread = t => { const m = minutes(t); return Math.sqrt(covariance[0][0] + 2 * m * covariance[0][1] + m * m * covariance[1][1]) / turn * 60; };
  for (const [i, r] of recs.entries()) {
    const tell = share => progress(recs.length > 1 ? `Looking for it in recording ${i + 1} of ${recs.length}` : 'Looking for it in the recording', (i + share) / recs.length);
    const p = await new Pass(r, station).open(f => tell(0.25 * f));
    const width = Math.min(late, done.length ? 30 + 4 * spread(r.start) : 30 * TURN / turn); // the fit so far says where to look
    const [score, from] = await search(p, orbit, change, width, f => tell(0.25 + 0.5 * f));
    if (score < WEAK) { heard.set(r, { recording: r, used: false, strength: score, why: 'nothing in it moves like this satellite' }); continue; }
    tell(0.8); await p.lookClosely(movedOrbit(orbit, from));
    const guesses = [from];
    if (done.length) { // a shift found along the track in a later pass can be a wrong start or a wrong time per turn
      const first = minutes(done[0].rec.start), slope = (from[0] - change[0]) / (minutes(r.start) - first);
      guesses.unshift(plus(change, [-slope * first, slope, 0, 0]));
    }
    const all = [...done, p], got = await bestFit(all, orbit, guesses), moved = got && movedOrbit(orbit, got.change);
    if (!got || all.some((q, k) => got.misses[k] > q.allowed(moved)) || [2, 3].some(k => Math.abs(got.change[k]) > 3 * LOOSE[k])) {
      heard.set(r, { recording: r, used: false, strength: score, why: `it moves, but does not keep to one orbit${done.length ? ' together with the others' : ''}` }); continue;
    }
    ({ change, covariance, misses } = got); done.push(p);
    heard.set(r, { recording: r, used: true, strength: score });
  }
  const final = movedOrbit(orbit, change), behind = t => -(change[0] + change[1] * minutes(t)) / turn * 60;
  done.forEach((p, i) => {
    const d = p.drift(final, p.matcher), { offset, width } = p.matcher.signal(d);
    Object.assign(heard.get(p.rec), { miss: misses[i], late: behind(p.rec.start + p.rec.seconds * 500), offset, width, hz: p.rec.hz + offset, drift: d, given: p.drift(orbit, p.matcher), spectrum: p.matcher.sp });
  });
  progress('Done', 1);
  return { ok: done.length > 0, orbit: final, late: behind, unsure: t => Math.hypot(1, spread(t)), heard: recs.map(r => heard.get(r)).sort((a, b) => a.recording.start - b.recording.start) };
}
