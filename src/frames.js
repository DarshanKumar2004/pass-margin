// Reads the data frames in a recording. The same method as python/pass_margin/frames.py.
//
// Nothing has to be given: it tries each common way small satellites send, and a frame counts only if its own checksum
// is right. Works on I and Q samples, and on the sound of an FM or SSB receiver.
import { makeFft, median, spectrum } from './identify.js';
import { CCSDS, golay, ones, reedSolomon, viterbi } from './fec.js';

const BAUDS = [1200, 2400, 4800, 9600, 19200], TURN = 2 * Math.PI;

const checksum = poly => data => { let c = 0xFFFF; for (const b of data) { c ^= b; for (let i = 0; i < 8; i++) c = (c >> 1) ^ (c & 1 ? poly : 0); } return c ^ 0xFFFF; };
export const crc = checksum(0x8408), crcUsb = checksum(0xA001);

/** The mean of n samples around each one. */
function smooth(x, n) {
  n = Math.max(1, Math.floor(n));
  if (n === 1) return x;
  const N = x.length, s = new Float64Array(N + 1), out = new Float32Array(N), before = n >> 1;
  for (let i = 0; i < N; i++) s[i + 1] = s[i] + x[i];
  for (let i = 0; i < N; i++) out[i] = (s[Math.min(N, i - before + n)] - s[Math.max(0, i - before)]) / n;
  return out;
}
const less = (x, y) => { const out = new Float32Array(x.length); for (let i = 0; i < x.length; i++) out[i] = x[i] - y[i]; return out; };

/** Samples a filtered signal once per symbol. The clock is the line at the baud rate in its power. */
function symbols(re, im, rate, baud, over = 80) {
  const N = re.length, e = new Float32Array(N), per = baud / rate, span = over / per;
  for (let i = 0; i < N; i++) e[i] = re[i] * re[i] + (im ? im[i] * im[i] : 0);
  const mean = smooth(e, span);
  let c = new Float32Array(N), s = new Float32Array(N);
  for (let i = 0; i < N; i++) { const a = TURN * ((i * per) % 1), p = e[i] - mean[i]; c[i] = p * Math.cos(a); s[i] = -p * Math.sin(a); }
  c = smooth(c, span); s = smooth(s, span);
  const outRe = [], outIm = [], at = [];
  let turns = 0, last = null, phase = -Infinity, k = null;
  for (let i = 0; i < N; i++) {
    const a = Math.atan2(s[i], c[i]) / TURN;
    if (last !== null) { if (a - last > 0.5) turns--; else if (a - last < -0.5) turns++; }
    last = a;
    const now = Math.max(phase, i * per + a + turns);
    if (k === null) k = Math.ceil(now);
    else while (k <= now && now > phase) { // the clock ticked between the sample before and this one
      const f = (k - phase) / (now - phase), j = i - 1;
      outRe.push(re[j] * (1 - f) + re[i] * f); if (im) outIm.push(im[j] * (1 - f) + im[i] * f);
      at.push(j + f); k++;
    }
    phase = now;
  }
  return { re: Float32Array.from(outRe), im: im && Float32Array.from(outIm), at };
}

/** NRZI: 1 where the level stays, 0 where it changes. */
const same = y => { const b = new Uint8Array(y.length); for (let i = 1; i < y.length; i++) b[i] = (y[i] > 0) === (y[i - 1] > 0); return b; };
/** G3RUH: x^17 + x^12 + 1. */
const unscramble = b => { const out = b.slice(); for (let i = 12; i < b.length; i++) out[i] ^= b[i - 12] ^ (i >= 17 ? b[i - 17] : 0); return out; };

/** Whether these bytes start with two AX.25 addresses. */
const address = d => d.length >= 15 && d.slice(0, 13).every(c => !(c & 1)) && [0, 7].every(i => /^[A-Z0-9-]{1,6} *$/i.test(String.fromCharCode(...d.slice(i, i + 6).map(c => c >> 1))));
/**
 * Frames between flags with a right checksum, as [first bit, bytes]. Noise makes so many tries that a 16-bit checksum
 * comes out right now and then. So unless a sync word came first (sure), a frame also needs callsigns, or two flags in a
 * row on one side, as transmitters send them.
 */
export function hdlc(bits, least = 17, most = 1100, check = crc, sure = false) {
  const found = [], flag = i => i >= 0 && !bits[i] && bits[i + 7] === 0 && [1, 2, 3, 4, 5, 6].every(k => bits[i + k]);
  let data = new Uint8Array(most + 2), n = 0, run = 0, began = -1; // n counts bits since the last flag
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) {
      if (++run > 6) began = -1;
      if (n < most * 8 + 16) { if (n % 8 === 0) data[n >> 3] = 0; data[n >> 3] |= 1 << (n & 7); }
      n++;
      continue;
    }
    if (run === 6) { // a flag: 0 and six ones are already in, and this zero ends it
      const size = n - 7;
      if (began >= 0 && size % 8 === 0 && size >= least * 8 && size <= most * 8 + 16) {
        const body = data.slice(0, size / 8 - 2);
        if (check(body) === (data[size / 8 - 2] | data[size / 8 - 1] << 8) && (sure || address(body) || flag(began - 8) || flag(began - 7) || flag(i + 1) || flag(i))) found.push([began, body]);
      }
      began = i - 7; n = 0; run = 0;
      continue;
    }
    if (run !== 5) { if (n < most * 8 + 16 && n % 8 === 0) data[n >> 3] = 0; n++; } // after five ones a zero was put in
    run = 0;
  }
  return found;
}

const pack = (bits, at, n, turned) => { const out = new Uint8Array(n); for (let i = 0; i < n * 8; i++) out[i >> 3] |= (bits[at + i] ^ turned) << (7 - (i & 7)); return out; };
/** Where a 32-bit sync word comes, either way up, as [place after it, 1 if upside down]. */
function marks(bits, word, wrong = 4) {
  const found = [];
  let r = 0;
  for (let i = 0; i < bits.length; i++) {
    r = (r << 1) | bits[i];
    if (i < 31) continue;
    const off = ones((r ^ word) >>> 0);
    if (off <= wrong) found.push([i + 1, 0]); else if (off >= 32 - wrong) found.push([i + 1, 1]);
  }
  return found;
}
/** GomSpace AX100 with a Golay length field, CCSDS scrambling and Reed-Solomon. */
const ax100 = bits => marks(bits, 0x930B51DE).flatMap(([at, turned]) => {
  if (at + 24 > bits.length) return [];
  const h = pack(bits, at, 3, turned), field = golay(h[0] << 16 | h[1] << 8 | h[2]), size = field & 255;
  if (field === null || size <= 32 || at + 24 + size * 8 > bits.length) return [];
  const data = reedSolomon(pack(bits, at + 24, size, turned).map((b, i) => b ^ CCSDS[i]));
  return data ? [[at, data]] : [];
});
/** GomSpace AX100 in its Reed-Solomon mode, already unscrambled. */
const ax100Rs = bits => marks(bits, 0x930B51DE).flatMap(([at, turned]) => {
  if (at + 8 > bits.length) return [];
  const size = pack(bits, at, 1, turned)[0];
  if (size <= 33 || at + size * 8 > bits.length) return [];
  const data = reedSolomon(pack(bits, at + 8, size - 1, turned));
  return data ? [[at, data]] : [];
});
/** AX5043 with its error correction on: rate 1/2, mixed in blocks of 4 by 4, with HDLC inside. */
const ax5043 = bits => marks(bits, 0x8AE68AE6).flatMap(([at, turned]) => {
  const b = new Uint8Array(Math.min(4000, bits.length - at + 32) & ~15);
  for (let i = 0; i < b.length; i++) b[i] = bits[at - 32 + (i & ~15) + ((i & 3) << 2) + ((i & 15) >> 2)] ^ turned ^ (i % 2 ? 0 : 1);
  return hdlc(viterbi(b), 8, 1100, crcUsb, true).map(([i, data]) => [at + 2 * i, data]);
});

function fsk(x, rate, baud, level) {
  let y = smooth(x, Math.round(rate / baud * 0.9));
  if (level) y = less(y, smooth(y, level * rate / baud));
  return symbols(y, null, rate, baud);
}
/** x turned down by f and averaged over n samples, as [re, im]. x may be complex. */
function turned(re, im, f, rate, n) {
  const N = re.length, a = new Float32Array(N), b = new Float32Array(N);
  for (let i = 0; i < N; i++) { const p = TURN * ((i * f / rate) % 1), c = Math.cos(p), s = -Math.sin(p); a[i] = re[i] * c - (im ? im[i] * s : 0); b[i] = re[i] * s + (im ? im[i] * c : 0); }
  return [smooth(a, n), smooth(b, n)];
}
function tones(x, rate) {
  const n = Math.round(rate / 1200), [a, b] = turned(x, null, 2200, rate, n), [c, d] = turned(x, null, 1200, rate, n);
  const y = new Float32Array(x.length);
  for (let i = 0; i < y.length; i++) y[i] = Math.hypot(a[i], b[i]) - Math.hypot(c[i], d[i]);
  return symbols(less(y, smooth(y, 128 * rate / 1200)), null, rate, 1200);
}
/** Complex samples near 0 Hz. Whether each symbol is like the one before, which is all that NRZI needs. */
function bpsk(re, im, rate, baud) {
  const n = 2 ** Math.ceil(Math.log2(rate / 4)), half = n / 2, blocks = Math.floor(re.length / half) - 1, N = re.length;
  if (blocks < 1) return null;
  const fft = makeFft(2 * n), centre = [], found = [];
  for (let j = 0; j < blocks; j++) { // the square of BPSK has a line at twice the carrier
    const a = new Float64Array(2 * n), b = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) { const x = re[j * half + i], y = im[j * half + i], w = 0.5 - 0.5 * Math.cos(TURN * i / (n - 1)); a[i] = (x * x - y * y) * w; b[i] = 2 * x * y * w; }
    fft(a, b);
    let best = 0, most = -1;
    for (let i = 0; i < 2 * n; i++) { const f = (i < n ? i : i - 2 * n) * rate / (2 * n), p = a[i] * a[i] + b[i] * b[i]; if (Math.abs(f) <= baud * 1.2 && p > most) { most = p; best = f; } }
    centre.push(j * half + half); found.push(best / 2);
  }
  const a = new Float32Array(N), b = new Float32Array(N), drift = line(centre, found);
  let phase = 0;
  for (let i = 0; i < N; i++) { phase = (phase + drift(i) / rate) % 1; const c = Math.cos(TURN * phase), s = -Math.sin(TURN * phase); a[i] = re[i] * c - im[i] * s; b[i] = re[i] * s + im[i] * c; }
  const w = Math.round(rate / baud), y = symbols(smooth(a, w), smooth(b, w), rate, baud), bits = new Uint8Array(y.re.length);
  for (let i = 1; i < bits.length; i++) bits[i] = y.re[i] * y.re[i - 1] + y.im[i] * y.im[i - 1] > 0;
  return { bits, at: y.at };
}
/** Straight lines between points, for x that mostly goes up. */
function line(xs, ys) {
  let i = 0;
  return x => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs.at(-1)) return ys.at(-1);
    if (x < xs[i]) i = 0;
    while (xs[i + 1] < x) i++;
    return ys[i] + (ys[i + 1] - ys[i]) * (x - xs[i]) / (xs[i + 1] - xs[i]);
  };
}

/** Frames in samples held in memory, as { at (seconds), data, way }. Leave out im for the sound of a receiver. */
export function decode(re, im, rate) {
  const out = [], N = re.length;
  if (N < 0.02 * rate) return out;
  const add = (way, i, data, at) => {
    const when = at[Math.min(i, at.length - 1)] / rate;
    if (!out.some(f => Math.abs(f.at - when) < 0.05 && alike(f.data, data))) out.push({ at: when, data, way });
  };
  const take = (way, bits, at, raw) => {
    for (const [i, data] of hdlc(bits)) add(way, i, data, at);
    for (const [i, data] of hdlc(unscramble(bits))) add(`${way} G3RUH`, i, data, at);
    if (raw) for (const [kind, find, b] of [['AX100', ax100, raw], ['AX100 RS', ax100Rs, unscramble(raw)], ['AX5043', ax5043, raw]]) for (const [i, data] of find(b)) add(`${way} ${kind}`, i, data, at);
  };
  let band = null;
  if (im) { // the signal through filters of different widths, all from one transform
    const n = 2 ** Math.ceil(Math.log2(N)), fft = makeFft(n), a = new Float64Array(n), b = new Float64Array(n);
    a.set(re); b.set(im); fft(a, b);
    band = half => {
      const c = new Float64Array(n), d = new Float64Array(n), edge = Math.min(n / 2 - 1, Math.floor(half * n / rate));
      for (let k = -edge; k <= edge; k++) { const i = (k + n) % n; c[i] = a[i] / n; d[i] = -b[i] / n; } // the inverse is the transform of the conjugate
      fft(c, d);
      const x = new Float32Array(N), y = new Float32Array(N);
      for (let i = 0; i < N; i++) { x[i] = c[i]; y[i] = -d[i]; }
      return [x, y];
    };
  } else { let mean = 0; for (const v of re) mean += v / N; re = re.map(v => v - mean); }
  const heard = new Map();
  const fm = half => { // what an FM receiver would put out
    if (!im) return re;
    if (!heard.has(half)) { const [x, y] = band(half), d = new Float32Array(N - 1); for (let i = 1; i < N; i++) d[i - 1] = Math.atan2(y[i] * x[i - 1] - x[i] * y[i - 1], x[i] * x[i - 1] + y[i] * y[i - 1]); heard.set(half, d); }
    return heard.get(half);
  };
  for (const baud of BAUDS) {
    if (rate / baud < 2.4) continue;
    for (const level of [128, 0]) { // following the middle level, or trusting it to be zero
      const y = fsk(fm(Math.max(3000, 1.1 * baud)), rate, baud, level);
      take(`FSK ${baud}`, same(y.re), y.at, y.re.map(v => v > 0));
    }
  }
  const t = tones(fm(7000), rate);
  take('AFSK 1200', same(t.re), t.at);
  for (const [baud, carrier] of im ? [[1200, 0], [9600, 0]] : [[1200, 1500], [1200, 12000], [9600, 12000]]) {
    if (carrier + baud / 2 >= rate / 2) continue;
    const r = bpsk(...(im ? band(baud * 1.2) : turned(re, null, carrier, rate, rate / baud / 2)), rate, baud);
    if (r) take(`BPSK ${baud}`, r.bits, r.at);
  }
  return out.sort((a, b) => a.at - b.at);
}
const alike = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Where the strongest signal is over time, in Hz from the tuning, as a function of seconds into the recording. */
async function follow(rec, wide = 9000) {
  const { z, rows, cols, low, step, times } = await spectrum(rec, 250, 0.25, undefined, undefined, null, 1e6), n = Math.max(1, Math.floor(wide / step));
  const at = [], where = [];
  for (let r = 0; r < rows; r++) {
    const row = z.subarray(r * cols, (r + 1) * cols), total = smooth(row, n);
    let best = 0, sum = 0, mean = 0;
    for (let c = 1; c < cols; c++) if (total[c] > total[best]) best = c;
    if (total[best] * Math.sqrt(n) <= 8) continue;
    for (let c = 0; c < cols; c++) if (Math.abs(c - best) * step < wide / 2 + 1500) { const p = Math.max(row[c] - 1, 0); sum += p; mean += p * (low + c * step); }
    at.push((times[r] - rec.start) / 1000); where.push(sum ? mean / sum : low + best * step);
  }
  return at.length ? { times: at, centre: line(at, where.map((_, i) => median(where.slice(Math.max(0, i - 2), i + 3)))) } : null;
}
/** n samples from at with the signal brought to the middle, at 48 to 96 thousand a second if the recording is faster. */
async function channel(rec, centre, at, n) {
  const down = Math.max(0, Math.floor(Math.log2(rec.rate / 48000)));
  n = Math.min(n, rec.count - at);
  const re = new Float32Array(n), im = new Float32Array(n);
  await rec.read(at, n, re, im);
  for (let i = 0, phase = 0, f = 0; i < n; i++) {
    if (i % 64 === 0) f = centre((at + i + 32) / rec.rate) / rec.rate;
    const c = Math.cos(TURN * phase), s = -Math.sin(TURN * phase), x = re[i];
    re[i] = x * c - im[i] * s; im[i] = x * s + im[i] * c; phase = (phase + f) % 1;
  }
  if (!down) return [re, im, rec.rate];
  const size = 2 ** (down + 12), keep = size >> down, edge = size / 4, fft = makeFft(size), back = makeFft(keep), N = n >> down, x = new Float32Array(N), y = new Float32Array(N);
  for (let i = 0, o = 0; i < n; i += size / 2) { // overlapping blocks, each cut down in frequency
    const a = new Float64Array(size), b = new Float64Array(size), c = new Float64Array(keep), d = new Float64Array(keep);
    for (let k = 0; k < size; k++) { const j = i - edge + k; if (j >= 0 && j < n) { a[k] = re[j]; b[k] = im[j]; } }
    fft(a, b);
    for (let k = 0; k < keep; k++) { const j = k < keep / 2 ? k : size - keep + k; c[k] = a[j] / size; d[k] = -b[j] / size; }
    back(c, d);
    for (let k = keep / 4; k < 3 * keep / 4 && o < N; k++, o++) { x[o] = c[k]; y[o] = -d[k]; }
  }
  return [x, y, rec.rate / 2 ** down];
}

const callsign = b => String.fromCharCode(...b.slice(0, 6).map(c => c >> 1)).trim() + (b[6] >> 1 & 15 ? `-${b[6] >> 1 & 15}` : '');
/** Adds what can be said about a frame without knowing the satellite: who it is from and to, and any words in it. */
function describe({ at, data, way }, start) {
  const ax25 = !/AX100/.test(way) && address(data);
  let end = 0;
  if (ax25) { end = 14; while (!(data[end - 1] & 1) && end + 7 <= data.length && end < 70) end += 7; end += data[end] === 3 ? 2 : 1; }
  const payload = data.slice(end), text = (Array.from(payload, c => String.fromCharCode(c)).join('').match(/[ -~]{6,}/g) || []).join(' ');
  return { at: Math.round(at * 1000) / 1000, time: start == null ? null : start + at * 1000, data, way, from: ax25 ? callsign(data.slice(7, 14)) : null, to: ax25 ? callsign(data.slice(0, 7)) : null, payload, text };
}

/** Every frame in a recording from openRecording(). progress gets a share from 0 to 1 and the frames so far. */
export async function readFrames(rec, { progress } = {}) {
  if (!rec.rate) throw new Error('The file does not say its sample rate.');
  const sound = rec.channels === 1, lead = sound ? null : await follow(rec), out = [];
  if (!sound && !lead) return out;
  const size = Math.floor(20 * rec.rate), lap = Math.floor(4 * rec.rate);
  for (let at = 0; at < Math.max(1, rec.count - lap); at += size - lap) {
    if (lead && !lead.times.some(t => t > at / rec.rate - 1 && t < (at + size) / rec.rate + 1)) continue; // nothing but noise here
    let x, y = null, rate = rec.rate;
    if (sound) { x = new Float32Array(Math.min(size, rec.count - at)); await rec.read(at, x.length, x, new Float32Array(x.length)); } else [x, y, rate] = await channel(rec, lead.centre, at, size);
    for (const f of decode(x, y, rate)) { f.at += at / rec.rate; if (!out.some(o => Math.abs(o.at - f.at) < 0.05 && alike(o.data, f.data))) out.push(f); }
    progress?.(Math.min(1, (at + size) / rec.count), out.length);
  }
  return out.sort((a, b) => a.at - b.at).map(f => describe(f, rec.start));
}

/** The frames as a KISS file, which other telemetry software reads. */
export const kiss = frames => Uint8Array.from(frames.flatMap(f => [0xC0, 0, ...Array.from(f.data).flatMap(b => (b === 0xDB ? [0xDB, 0xDD] : b === 0xC0 ? [0xDB, 0xDC] : [b])), 0xC0]));
