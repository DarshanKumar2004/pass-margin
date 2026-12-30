// Writes the C code that lets a satellite watch its own readings, from the struct in its flight code. The same as python/pass_margin/onboard.py.
import { HIDDEN, TIME, structs } from './fields.js';

const times = dims => dims.reduce((a, b) => a * b, 1);
const place = (i, dims) => { let out = ''; for (const d of [...dims].reverse()) { out = `[${i % d}]${out}`; i = Math.floor(i / d); } return out; };
/** [name, why it is left out or ''] of every single value in a struct. */
function* walk(t, path = '') {
  for (const m of t.members) {
    const name = path && m.name ? `${path}.${m.name}` : m.name || path, { kind, size, names } = m.type, many = times(m.dims);
    if (HIDDEN.test(m.name || '')) continue;
    if (kind === 'n') { yield [name || 'union', 'it is a union, so it is not always the same reading']; continue; }
    if (kind === 'c' || (m.dims.length && m.dims[0] === 0) || (kind === 'u' && size === 1 && many > 16)) { yield [name, 'text or bytes']; continue; }
    for (let i = 0; i < many; i++) {
      const called = name + place(i, m.dims);
      if (kind === 's') { yield* walk(m.type, called); continue; }
      yield [called, m.scale.must !== null ? 'always the same' : names?.size ? 'a state, not a measurement' : kind === 'b' || m.bits === 1 ? 'on or off, not a measurement'
        : 'ui'.includes(kind) && (size === 8 || (size >= 4 && TIME.test(m.name))) ? 'a time or a long counter' : ''];
    }
  }
}
/** Bytes of a watch_t for k readings. */
export const memory = k => 2 * (Math.ceil((34 + k) / 4) * 4 + 4 * (k * (k + 1) / 2 + k * k + 21 * k) + 4) + 12;
/** The C code for the struct in a header. fields = the readings to watch, all measurements if left out. Returns { file, source, fields, leftOut: Map(name, why), memory }. */
export function onboard(header, { include = '', name = null, fields = null, target = 'arm' } = {}) {
  const found = structs(header, { target }).filter(t => name === null || t.name === name);
  if (!found.length) throw new Error(`There is no struct ${name} in this`);
  if (found.length > 1) throw new Error(`There is more than one struct here: ${found.map(t => t.name).join(', ')}. Keep only the one your satellite sends`);
  const t = found[0], watched = [], leftOut = new Map();
  for (const [called, why] of walk(t)) {
    if (fields ? fields.includes(called) && !/^(text|it is a union)/.test(why) : !why) watched.push(called);
    else leftOut.set(called, why || 'not asked for');
  }
  if (watched.length < 2) throw new Error('This needs at least two measurements, to judge one by the other');
  const short = t.name.replace(/_t$/, ''), up = short.toUpperCase();
  return { file: `${short}_watch.h`, fields: watched, leftOut, memory: memory(watched.length), source: `/* Watches the readings in ${t.name}. Written by: pass-margin onboard
 *
 *     static watch_t watch;                            // zeros, or memory that outlives a reset
 *     watch_event_t e;
 *     if (${short}_watch(&watch, &${short}, &e))         // at a steady pace, such as once a minute
 *         ...                                          // ${short}_watch_names[e.field] is wrong
 *
 * Values are as in the struct, before any scale. Put e.field in your beacon, and the ground knows between passes.
 */
#ifndef ${up}_WATCH_H
#define ${up}_WATCH_H
${include ? `#include "${include}"` : `/* include the header with ${t.name} before this one */`}
#define WATCH_FIELDS ${watched.length}
#include "watch.h"

static const char *const ${short}_watch_names[WATCH_FIELDS] = {
${watched.map(f => `    "${f}"`).join(',\n')}
};

/* Returns 1 and fills e while something is wrong. */
static inline int ${short}_watch(watch_t *w, const ${t.name} *b, watch_event_t *e) {
    const float x[WATCH_FIELDS] = {
${watched.map(f => `        (float)b->${f}`).join(',\n')}
    };
    return watch_step(w, x, e);
}
#endif
` };
}
