// The error-correcting codes that common CubeSat radios use. The same as python/pass_margin/fec.py.

// ---- Reed-Solomon (255, 223), the CCSDS code in its conventional basis
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x187; }
const ROOTS = 32, FIRST = 112, STEP = 11, mod = n => ((n % 255) + 255) % 255;
export const multiply = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
export const power = n => EXP[mod(n)];
const at = (poly, turn) => poly.reduce((v, p, i) => (p ? v ^ EXP[mod(LOG[p] + turn * i)] : v), 0);

/** Corrects up to 16 wrong bytes. data ends in 32 check bytes. Returns it without them, or null. */
export function reedSolomon(data) {
  const n = data.length, pad = 255 - n;
  if (n <= ROOTS || n > 255) return null;
  const syndromes = Array.from({ length: ROOTS }, (_, j) => data.reduce((v, d, i) => (d ? v ^ EXP[mod(LOG[d] + (FIRST + j) * STEP * (n - 1 - i))] : v), 0));
  if (!syndromes.some(Boolean)) return data.slice(0, n - ROOTS);
  let c = [1], b = [1], size = 0, m = 1, last = 1; // Berlekamp and Massey
  for (let k = 0; k < ROOTS; k++) {
    let d = syndromes[k];
    for (let i = 1; i <= size && i < c.length; i++) d ^= multiply(c[i], syndromes[k - i]);
    if (!d) { m++; continue; }
    const f = EXP[mod(LOG[d] - LOG[last])], t = c.slice();
    while (c.length < b.length + m) c.push(0);
    b.forEach((v, i) => { c[i + m] ^= multiply(f, v); });
    if (2 * size <= k) { size = k + 1 - size; b = t; last = d; m = 1; } else m++;
  }
  while (c.length && !c.at(-1)) c.pop();
  if (size > ROOTS / 2 || c.length - 1 !== size) return null;
  const even = new Array(ROOTS).fill(0); // Forney's error evaluator
  c.forEach((v, i) => { for (let j = 0; j < ROOTS - i; j++) even[i + j] ^= multiply(v, syndromes[j]); });
  const fixed = data.slice();
  let found = 0;
  for (let i = 0; i < 255; i++) {
    const turn = mod(-STEP * (254 - i)); // the inverse of this place's locator, as a power
    if (at(c, turn)) continue;
    let slope = 0;
    for (let k = 1; k < c.length; k += 2) if (c[k]) slope ^= EXP[mod(LOG[c[k]] + turn * (k - 1))];
    if (!slope || i < pad) return null;
    const top = at(even, turn);
    if (top) fixed[i - pad] ^= EXP[mod(LOG[top] - LOG[slope] + turn * (FIRST - 1))];
    found++;
  }
  return found === size ? fixed.slice(0, n - ROOTS) : null;
}

// ---- Golay (24, 12): twelve check bits, then twelve bits of data
export const ones = n => { n -= (n >>> 1) & 0x55555555; n = (n & 0x33333333) + ((n >>> 2) & 0x33333333); return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
const ROWS = [0x8ed, 0x1db, 0x3b5, 0x769, 0xed1, 0xda3, 0xb47, 0x68f, 0xd1d, 0xa3b, 0x477, 0xffe];
export const CODES = Int32Array.from({ length: 4096 }, (_, d) => ROWS.reduce((v, r, i) => v | (ones(d & r) & 1) << (23 - i), d));
/** The twelve bits in a 24-bit word with up to 3 wrong, or null. */
export function golay(word) { const i = CODES.findIndex(c => ones(c ^ word) <= 3); return i < 0 ? null : i; }

// ---- the CCSDS scrambling sequence, x^8 + x^7 + x^5 + x^3 + 1
export const CCSDS = (() => {
  const s = new Array(8).fill(1), out = new Uint8Array(255);
  for (let i = 0; i < 2040; i++) { out[i >> 3] |= s[0] << (7 - (i & 7)); s.push(s[0] ^ s[3] ^ s[5] ^ s[7]); s.shift(); }
  return out;
})();

/** Undoes a rate 1/2 convolutional code on hard bits. */
export function viterbi(bits, polynomials = [0o31, 0o27], length = 5) {
  const states = 1 << (length - 1), n = bits.length >> 1, chosen = new Uint8Array(n * states);
  const out = polynomials.map(p => Uint8Array.from({ length: 2 * states }, (_, r) => ones(r & p) & 1));
  let cost = new Int32Array(states), next = new Int32Array(states);
  for (let k = 0; k < n; k++) {
    for (let s = 0; s < states; s++) { // the newest bit is the lowest
      const a = s >> 1, b = a | (states >> 1), ra = (a << 1) | (s & 1), rb = (b << 1) | (s & 1);
      const x = cost[a] + (out[0][ra] !== bits[2 * k]) + (out[1][ra] !== bits[2 * k + 1]), y = cost[b] + (out[0][rb] !== bits[2 * k]) + (out[1][rb] !== bits[2 * k + 1]);
      chosen[k * states + s] = y < x; next[s] = Math.min(x, y);
    }
    [cost, next] = [next, cost];
  }
  const back = new Uint8Array(n);
  let s = cost.indexOf(Math.min(...cost));
  for (let k = n - 1; k >= 0; k--) { back[k] = s & 1; s = (s >> 1) | (chosen[k * states + s] ? states >> 1 : 0); }
  return back;
}
