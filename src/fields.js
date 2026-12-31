// Turns the bytes of a frame into named readings, with the C struct from the satellite's own flight code as the description.
// The same rules as python/pass_margin/fields.py, and the tests compare both with what gcc does.

const FIXED = { u8: ['u', 1], u16: ['u', 2], u32: ['u', 4], u64: ['u', 8], s8: ['i', 1], s16: ['i', 2], s32: ['i', 4], s64: ['i', 8], bool: ['b', 1], _Bool: ['b', 1], float: ['f', 4], float32_t: ['f', 4], float64_t: ['f', 8], byte: ['u', 1], uint8: ['u', 1], uint16: ['u', 2], uint32: ['u', 4], uint64: ['u', 8], int8: ['i', 1], int16: ['i', 2], int32: ['i', 4], int64: ['i', 8] }; // the last eight are the names in NASA's cFS
for (const u of ['u', '']) for (const n of [8, 16, 32, 64]) FIXED[`${u}int${n}_t`] = [u || 'i', n / 8];
for (const u of ['u', '']) for (const n of [8, 64]) for (const w of ['least', 'fast']) FIXED[`${u}int_${w}${n}_t`] = [u || 'i', n / 8];
/** What the chip decides: bytes in int, long and double, the widest alignment, and if an enum takes as few bytes as it can. */
export const TARGETS = { arm: [4, 4, 8, 8, true], esp32: [4, 4, 8, 8, false], msp430: [2, 4, 8, 2, false], avr: [2, 4, 4, 1, false] };
const WORDS = new Set(['char', 'short', 'int', 'long', 'signed', 'unsigned', 'double']);
const IGNORE = new Set(['const', 'volatile', 'extern', 'static', 'register', 'inline', '__extension__', 'alignas', '_Alignas']);
export const HIDDEN = /^_*(pad|padding|reserved|rsvd|unused|spare|dummy)_*\d*$/i, TIME = /(^|_)(unix|epoch|time|timestamp|utc|clock|date)(_|$)/i;
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);
const fail = text => { throw Object.assign(new Error(text), { name: 'LayoutError' }); };

// ---- what a comment beside a field says about it
const UNITS = 'V|mV|uV|µV|A|mA|uA|µA|W|mW|uW|µW|J|Wh|mWh|Ah|mAh|Hz|kHz|MHz|dB|dBm|°C|C|degC|deg C|K|mK|°F|F|degF|%|percent|s|sec|seconds|ms|us|µs|min|minutes|h|hours|deg|degrees|°|rad|mrad|deg/s|dps|°/s|mdps|rad/s|rpm|T|mT|uT|µT|nT|G|mG|gauss|g|m/s|m/s2|m/s\\^2|km|m|cm|mm|Pa|hPa|kPa|bar|mbar|lux|lx|ohm|kohm|Ω|bytes|bps|bit/s|counts|km/s';
const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?', ADD = '(?:(?<sign>[+-])\\s*(?<add>\\d+\\.?\\d*|\\.\\d+))?';
const NOTE = new RegExp(`^(?:(?<by>[*x×/]|times\\b)\\s*(?<k>${NUM}(?:\\s*/\\s*${NUM})?))?\\s*${ADD}\\s*(?:\\[?\\s*(?<unit>${UNITS})\\s*\\]?)?$`);
const PER = new RegExp(`^(?<k>${NUM}(?:\\s*/\\s*${NUM})?)\\s*\\[?(?<unit>${UNITS})?\\]?\\s*(?<per>(?:per|/)\\s*(?:bit|lsb|count|step|tick|digit))?\\s*${ADD}$`, 'i');
const CLEAN = { degC: '°C', 'deg C': '°C', C: '°C', degF: '°F', F: '°F', 'deg/s': '°/s', dps: '°/s', deg: '°', degrees: '°', percent: '%', sec: 's', seconds: 's', minutes: 'min', hours: 'h', uV: 'µV', uA: 'µA', uW: 'µW', uT: 'µT', us: 'µs' };
const PLAIN = { k: 1, add: 0, unit: '', must: null };
const ratio = text => { const [a, b] = text.split('/'); return b === undefined ? Number(a) : Number(a) / (Number(b) || Infinity); };

/** The scale in a comment such as "mV", "0.1 degC", "/ 20 + 3 V", "bus voltage [mV]" or "= 0x01". Other comments say nothing. */
export function scale(comment) {
  const text = comment.replace(/^\s*(\/\/[/!]?|\/\*[*!]?)<?|\*\/\s*$/g, '').trim().replace(/\s+/g, ' ').replace(/[.;,]+$/, '');
  const must = /^=\s*(-?)(0[xX][0-9a-fA-F]+|\d+)\b/.exec(text);
  if (must) return { ...PLAIN, must: BigInt(must[2]) * (must[1] ? -1n : 1n) };
  const parts = [text, ...[...text.matchAll(/[[(]([^[\]()]*)[\])]/g)].map(m => m[1]), ...[...text.matchAll(/\bin (.*)$/g)].map(m => m[1]), ...text.split(/[,;:]/).reverse()];
  for (const [i, part] of parts.entries()) { const found = scaled(part.trim()); if (found && (!i || found.unit)) return found; }
  return PLAIN;
}
function scaled(text) {
  text = text.replace(/^(raw|value|val)\s*(?=[*x×/+-])/, '');
  let m = NOTE.exec(text)?.groups, k;
  if (m && text) {
    if (!m.by && !m.unit) return null;
    k = m.k ? ratio(m.k) : 1; if (m.by === '/' && k) k = 1 / k;
  } else {
    m = PER.exec(text)?.groups;
    if (!m || !(m.unit || m.per)) return null;
    k = ratio(m.k);
    if (!m.per && !(Math.abs(k) > 0 && Math.abs(k) < 1)) return null; // "3.3 V" beside a field is what it should read, not a scale
  }
  if (!k) return null;
  const unit = m.unit || '';
  return { k, add: Number(m.add || 0) * (m.sign === '-' ? -1 : 1), unit: own(CLEAN, unit) ?? unit, must: null };
}

// ---- the C header
const TOKEN = /\s+|(?<note>\/\/[^\n]*|\/\*[^]*?\*\/)|(?<text>"(?:\\[^]|[^"\\])*")|(?<char>'(?:\\[^]|[^'\\])')|(?<num>0[xX][0-9a-fA-F]+[uUlL]*|0[bB][01]+[uUlL]*|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uUlLfF]*)|(?<word>[A-Za-z_]\w*)|(?<op><<|>>|\[\[|\]\]|<=|>=|==|!=|&&|\|\||::|[^])/g;
function tokens(text, line = 1) {
  const out = []; let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    for (; at < m.index; at++) if (text[at] === '\n') line++;
    const kind = Object.keys(m.groups).find(k => m.groups[k] !== undefined);
    if (kind) out.push([kind, m[0], line]);
  }
  return out;
}
function whole(text) {
  text = /^0[xXbB]/.test(text) ? text.replace(/[uUlL]+$/, '') : text.replace(/[uUlLfF]+$/, m => (/[fF]/.test(m) ? m : ''));
  if (/^0[xXbB]/.test(text)) return BigInt(text);
  if (/^0[0-7]+$/.test(text)) return BigInt(`0o${text.slice(1)}`);
  return /^\d+$/.test(text) ? BigInt(text) : fail(`${text} is not a whole number`);
}
const up = (n, unit) => Math.ceil(n / unit) * unit;
const RANK = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
const WORK = { '||': (a, b) => BigInt(!!(a || b)), '&&': (a, b) => BigInt(!!(a && b)), '|': (a, b) => a | b, '^': (a, b) => a ^ b, '&': (a, b) => a & b, '==': (a, b) => BigInt(a === b), '!=': (a, b) => BigInt(a !== b),
  '<': (a, b) => BigInt(a < b), '>': (a, b) => BigInt(a > b), '<=': (a, b) => BigInt(a <= b), '>=': (a, b) => BigInt(a >= b), '<<': (a, b) => a << (b > 64n ? 64n : b), '>>': (a, b) => a >> b, '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a % b };

class Header {
  constructor(text, target, force, otherEnums) {
    const chip = own(TARGETS, target) || fail(`Target ${target} is not one of ${Object.keys(TARGETS).join(', ')}`);
    [this.int, this.long, this.double, this.most, this.short] = chip; this.short = this.short !== otherEnums;
    Object.assign(this, { types: new Map(), tags: new Map(), consts: new Map(), macros: new Map(), found: [], used: new Set(), pack: 0, stack: [], force, i: 0 });
    this.all = this.directives(text);
    while (this.i < this.all.length) this.top();
  }
  // -- the preprocessor, as far as a header needs it
  directives(text) {
    const out = [], live = []; let plain = [], inside = false; // inside a comment that runs over several lines
    const lines = text.replace(/\r\n/g, '\n').replace(/\\\n/g, ' ').split('\n');
    const flush = upto => { if (plain.length) out.push(...this.expand(tokens(plain.join('\n'), upto - plain.length))); plain = []; };
    lines.forEach((one, i) => {
      const n = i + 1, m = inside ? null : /^\s*#\s*(\w+)\s*(.*)/.exec(one), bare = inside ? one : one.replace(/\/\/.*|"(?:\\.|[^"\\])*"/g, '');
      inside = bare.lastIndexOf('/*') > bare.lastIndexOf('*/') || (inside && !bare.includes('*/'));
      const on = live.every(x => x[0]);
      if (!m) { if (on) plain.push(one); else flush(n); return; }
      flush(n);
      const word = m[1], rest = m[2].replace(/\/\/.*|\/\*.*?(\*\/|$)/g, '').trim();
      if (['if', 'ifdef', 'ifndef'].includes(word)) { const yes = word === 'if' ? this.true(rest) : this.macros.has(rest.split(/\s/)[0]) === (word === 'ifdef'); live.push([yes, yes]); }
      else if (['elif', 'else'].includes(word) && live.length) { const last = live.at(-1), yes = !last[1] && (word === 'else' || this.true(rest)); live[live.length - 1] = [yes, last[1] || yes]; }
      else if (word === 'endif') live.pop();
      else if (!on) return;
      else if (word === 'define') { const d = /^(\w+)(\()?\s*(.*)/.exec(rest); if (d && !d[2]) this.macros.set(d[1], tokens(d[3], n).filter(t => t[0] !== 'note')); } // one with arguments cannot size a field
      else if (word === 'undef') this.macros.delete(rest);
      else if (word === 'pragma' && rest.startsWith('pack')) out.push(['pack', rest.slice(4).replace(/\s/g, ''), n]);
    });
    flush(lines.length + 1);
    return out;
  }
  expand(list, within = []) { return list.flatMap(t => (t[0] === 'word' && this.macros.has(t[1]) && !within.includes(t[1]) ? this.expand(this.macros.get(t[1]), [...within, t[1]]).map(([k, v]) => [k, v, t[2]]) : [t])); }
  true(text) {
    text = text.replace(/\bdefined\s*(?:\(\s*(\w+)\s*\)|(\w+))/g, (_, a, b) => String(+this.macros.has(a || b)));
    try { return !!this.value(this.expand(tokens(text)).filter(t => t[0] !== 'note'), 0n); } catch { return false; }
  }
  /** A constant expression. */
  value(list, unknown) {
    let i = 0; const wrong = () => fail(`Line ${list[0]?.[2] ?? '?'}: cannot work out ${list.map(t => t[1]).join(' ')}`);
    const one = () => {
      const [kind, v, line] = list[i++] || wrong();
      if (kind === 'num') return whole(v);
      if (kind === 'char') return BigInt((v[1] === '\\' ? { n: '\n', t: '\t', r: '\r', 0: '\0' }[v[2]] ?? v[2] : v[1]).charCodeAt(0));
      if (v === '(') { const r = level(0); if (list[i++]?.[1] !== ')') wrong(); return r; }
      if (v === '-') return -one(); if (v === '+') return one(); if (v === '~') return ~one(); if (v === '!') return BigInt(!one());
      if (kind === 'word' && this.consts.has(v)) return this.consts.get(v);
      if (kind === 'word' && unknown !== undefined) return unknown;
      return fail(`Line ${line}: ${v} is not defined here`);
    };
    const level = r => {
      if (r === RANK.length) return one();
      let a = level(r + 1);
      while (list[i]?.[0] === 'op' && RANK[r].includes(list[i][1])) { const op = list[i++][1], b = level(r + 1); if ((op === '/' || op === '%') && !b) wrong(); a = WORK[op](a, b); }
      return a;
    };
    const out = level(0);
    return i === list.length ? out : wrong();
  }
  // -- reading tokens
  look() {
    for (; this.i < this.all.length && ['note', 'pack'].includes(this.all[this.i][0]); this.i++) if (this.all[this.i][0] === 'pack') this.pragma(this.all[this.i][1]);
    return this.i < this.all.length ? this.all[this.i][1] : '';
  }
  next() { const v = this.look() || fail('The header ends in the middle of a struct'); this.i++; return v; }
  line() { return this.all.length ? this.all[Math.min(this.i, this.all.length - 1)][2] : 0; }
  need(what) { const got = this.next(); if (got !== what) { this.i--; fail(`Line ${this.line()}: expected ${what} but found ${got}`); } }
  pragma(text) {
    let inner = text.replace(/[()]/g, ''); inner = inner ? inner.split(',') : [];
    if (inner[0] === 'push') { this.stack.push(this.pack); inner = inner.slice(1); }
    else if (inner[0] === 'pop') { this.pack = this.stack.pop() || 0; return; }
    else if (!inner.length) this.pack = 0;
    for (const v of inner) if (/^\d+$/.test(v)) this.pack = Number(v);
  }
  until(...ends) {
    const out = []; let deep = 0;
    while (deep || !ends.includes(this.look())) { const v = this.next(); if ('([{'.includes(v)) deep++; if (')]}'.includes(v)) deep--; out.push(this.all[this.i - 1]); }
    return out;
  }
  /** Reads __attribute__((...)) and the like, and gives [packed, aligned]. */
  attributes() {
    let packed = false, aligned = 0;
    for (;;) {
      const v = this.look();
      if (['__attribute__', '__attribute', '__declspec'].includes(v)) {
        this.next(); this.need('('); const inside = this.until(')'); this.need(')');
        const words = inside.map(t => t[1].replace(/^_+|_+$/g, '')), at = words.indexOf('aligned');
        packed ||= words.includes('packed');
        if (at >= 0) { let deep = 0; const value = []; for (const t of inside.slice(at + 1)) { deep += (t[1] === '(') - (t[1] === ')'); value.push(t); if (!deep) break; } aligned = value.length > 2 ? Number(this.value(value)) : 8; }
      } else if (['__packed', '__packed__', 'PACKED', 'PACKED_STRUCT', '_PACKED', '__PACKED'].includes(v)) { this.next(); packed = true; }
      else if (v === '[[') { this.next(); packed = this.until(']]').some(t => t[1] === 'packed') || packed; this.need(']]'); }
      else return [packed, aligned];
    }
  }
  top() {
    const v = this.look();
    if (!v) { this.i = this.all.length; return; }
    if (v === ';' || v === '}') { this.i++; return; }
    if (v === 'typedef') { this.next(); this.declaration((name, type, dims) => { if (dims && 'sn'.includes(type.kind) && !type.name) type.name = name; this.types.set(name, dims && [type, dims]); }); return; } // null for a pointer or a function, which no frame can hold
    if (['struct', 'union', 'enum', 'class'].includes(v) || v.startsWith('__attribute')) {
      const keep = this.i;
      try { this.declaration(null); } catch (e) {
        if (e.name !== 'LayoutError' || (this.all.slice(keep, this.i).some(t => t[1] === '{') && !v.startsWith('_') && v !== 'class')) throw e;
        this.i = keep; this.skip();
      }
    } else this.skip();
  }
  /** Past something that is not a type: a function, a variable, extern "C" {. */
  skip() {
    if (this.look() === 'extern') { this.next(); if (this.look().startsWith('"')) { this.next(); if (this.look() === '{') this.next(); return; } }
    while (this.look()) { const v = this.next(); if (v === ';') return; if (v === '{') { this.until('}'); this.need('}'); if (this.look() !== ';') return; } }
  }
  /** A type and the names that follow it, up to the semicolon. */
  declaration(each) {
    const [type, dims, line] = this.type(), group = 'sn'.includes(type.kind), tighten = ([packed]) => { if (packed && group && !type.packed) this.layout(type, true, 0); return packed; };
    tighten(this.attributes());
    if (each && this.look() === ';' && group && !type.name) each('', type, dims, null, false, 0, line); // its members belong to the struct around it
    while (this.look() !== ';') {
      const [name, more, bits] = this.declarator(), a = this.attributes(); tighten(a);
      if (group && !type.name && !each) type.name = name;
      each?.(name, type, more && dims && [...more, ...dims], bits, a[0], a[1], line);
      if (this.look() === '=') this.until(',', ';');
      if (this.look() !== ',') break;
      this.next();
    }
    this.need(';');
  }
  declarator() {
    let pointer = false, bits = null;
    while (['*', 'const', 'volatile'].includes(this.look())) pointer = this.next() === '*' || pointer;
    if (this.look() === '(') { this.until(';', ','); return ['', null, null]; } // a pointer to a function
    const name = [':', ';', ','].includes(this.look()) ? '' : this.next(), dims = [];
    if (name && !/^[A-Za-z_]/.test(name)) { this.i--; fail(`Line ${this.line()}: expected a name but found ${name}`); }
    while (this.look() === '[') {
      this.next(); const inside = this.until(']'); this.need(']');
      dims.push(inside.length ? Number(this.value(inside)) : 0);
      if (dims.at(-1) < 0 || dims.at(-1) > 65536) fail(`Line ${this.line()}: ${name} has ${dims.at(-1)} items`);
    }
    if (this.look() === '(') { this.until(';', ',', '{'); pointer = true; } // a function
    if (this.look() === ':') { this.next(); bits = Number(this.value(this.until(',', ';', '__attribute__'))); }
    return [name, pointer ? null : dims, bits];
  }
  type() {
    const words = []; let line;
    for (;;) {
      const [packed] = this.attributes(), v = this.look(); line = this.line();
      if (IGNORE.has(v)) { this.next(); if (/lignas$/.test(v)) fail(`Line ${line}: ${v} is not supported`); }
      else if (['struct', 'union', 'class'].includes(v) && !words.length) { this.next(); return [this.struct(v === 'union' ? 'n' : 's', packed), [], line]; }
      else if (v === 'enum' && !words.length) { this.next(); return [this.enum(packed), [], line]; }
      else if (WORDS.has(v)) words.push(this.next());
      else if (words.length) break;
      else if (v === 'void') { this.next(); return [{ kind: 'v', size: 0 }, null, line]; }
      else if (this.types.has(v)) { this.next(); const t = this.types.get(v); return t ? [...t, line] : [{ kind: 'v', size: 0 }, null, line]; }
      else if (own(FIXED, v)) { this.next(); return [this.basic(...FIXED[v]), [], line]; }
      else if (['size_t', 'uintptr_t', 'time_t'].includes(v)) { this.next(); return [this.basic(v === 'time_t' ? 'i' : 'u', v === 'time_t' ? this.long : this.int), [], line]; }
      else fail(`Line ${line}: the type ${v} is not defined here. Paste its definition too`);
    }
    const has = w => words.includes(w);
    if (has('double')) return [this.basic('f', this.double), [], line];
    if (has('char')) return [this.basic(has('unsigned') ? 'u' : has('signed') ? 'i' : 'c', 1), [], line];
    return [this.basic(has('unsigned') ? 'u' : 'i', has('short') ? 2 : words.filter(w => w === 'long').length > 1 ? 8 : has('long') ? this.long : this.int), [], line];
  }
  basic(kind, size) { return { kind, size, align: Math.min(size, this.most) }; }
  enum(packed) {
    packed = this.attributes()[0] || packed;
    if (['class', 'struct'].includes(this.look())) this.next();
    const tag = ['{', ':'].includes(this.look()) ? '' : this.next(); let base = null;
    if (this.look() === ':') { this.next(); [base] = this.type(); }
    if (this.look() !== '{') return this.tags.get(tag) || fail(`Line ${this.line()}: enum ${tag} is not defined here. Paste its definition too`);
    this.next();
    const names = new Map(); let value = 0n, low = 0n, high = 0n, first = true;
    while (this.look() !== '}') {
      const name = this.next();
      if (this.look() === '=') { this.next(); value = this.value(this.until(',', '}')); }
      if (!names.has(String(value))) names.set(String(value), name);
      if (first || value < low) low = value; if (first || value > high) high = value; first = false;
      this.consts.set(name, value); value++;
      if (this.look() === ',') this.next();
    }
    this.need('}');
    packed = this.attributes()[0] || packed || this.short;
    const size = packed ? [1, 2, 4, 8].find(n => (low >= 0n ? high < 1n << BigInt(8 * n) : -(1n << BigInt(8 * n - 1)) <= low && high < 1n << BigInt(8 * n - 1))) || 8 : this.int;
    const type = { ...(base || this.basic(low < 0n ? 'i' : 'u', size)), names };
    if (tag) { this.tags.set(tag, type); if (!this.types.has(tag)) this.types.set(tag, [type, []]); }
    return type;
  }
  struct(kind, packed) {
    let [more, aligned] = this.attributes(), also; packed ||= more;
    const tag = this.look() === '{' ? '' : this.next();
    [more, also] = this.attributes(); packed ||= more; aligned = Math.max(aligned, also);
    const fresh = () => ({ kind, size: 0, align: 1, name: tag, members: [], open: 0 });
    if (this.look() !== '{') { if (!this.tags.has(tag)) this.tags.set(tag, fresh()); return this.tags.get(tag); }
    this.next();
    const type = this.tags.get(tag) || fresh(), pack = this.pack, fields = [];
    const each = (name, inner, dims, bits, tight, wide, line) => {
      if (!dims) fail(`Line ${line}: ${name || 'a member'} is a pointer or a function, which means nothing on the ground`);
      if ('sn'.includes(inner.kind) && !inner.size) fail(`Line ${line}: struct ${inner.name} is empty or not defined here. Paste its definition too`);
      this.used.add(inner); fields.push({ name, inner, dims, bits, tight, wide, scale: PLAIN });
    };
    while (this.look() !== '}') {
      const before = fields.length;
      if (this.look() === ';') { this.next(); continue; }
      if (['static_assert', '_Static_assert'].includes(this.look())) { this.until(';'); continue; }
      // a comment on the same line, or on a line of its own just above, is about these fields
      const j = this.i - 1, above = j > 0 && this.all[j][0] === 'note' && this.all[j][2] > this.all[j - 1][2] ? this.all[j][1] : '';
      this.declaration(each);
      const t = this.all[this.i]; let note = above;
      if (t?.[0] === 'note' && t[2] === this.all[this.i - 1][2]) { this.i++; note = t[1]; }
      if (note) for (const f of fields.slice(before)) f.scale = scale(note);
    }
    this.need('}');
    [more, also] = this.attributes();
    Object.assign(type, { raw: fields, pack }); this.layout(type, packed || more, Math.max(aligned, also));
    if (tag) { this.tags.set(tag, type); if (!this.types.has(tag)) this.types.set(tag, [type, []]); }
    this.found.push(type);
    return type;
  }
  /** Places the members as gcc does for a little endian chip. A big endian one places them the same, counted from the other end. */
  layout(t, packed, aligned) {
    t.packed = packed ||= this.force;
    const limit = packed ? 1 : t.pack || 99, out = []; let at = 0, end = 0, align = 1;
    t.raw.forEach(({ name, inner, dims, bits, tight, wide, scale: note }, i) => {
      const mine = Math.max(tight || packed ? 1 : Math.min(inner.align, limit), wide), size = inner.size * 8; let start;
      if (bits !== null) {
        if (!'uib'.includes(inner.kind) || bits > size || bits < 0) fail(`${name || 'A bit field'} cannot have ${bits} bits`);
        if (!bits) { at = up(at, size); return; }
        if (limit === 99 && !tight) { const unit = 8 * inner.align; if (at % unit + bits > size) at = up(at, unit); } // any packing lets bit fields run on from each other
        if (name) align = Math.max(align, t.pack && !this.force ? Math.min(inner.align, t.pack) : mine);
        start = at; at += bits;
      } else {
        start = at = up(at, 8 * mine);
        if (dims.length && !dims[0]) {
          if (i !== t.raw.length - 1 || t.kind === 'n') fail(`${name} has no length, which only works for the last field`);
          t.open = inner.size * dims.slice(1).reduce((a, b) => a * b, 1);
        }
        at += size * dims.reduce((a, b) => a * b, 1); align = Math.max(align, mine);
      }
      if (name || ('sn'.includes(inner.kind) && bits === null)) out.push({ name, type: inner, at: start, dims, bits: bits || 0, scale: note });
      end = Math.max(end, at); if (t.kind === 'n') at = 0;
    });
    t.members = out; t.align = Math.max(align, aligned); t.size = up(end, 8 * t.align) / 8;
  }
}

/** The structs in a C header that are not part of another one. packed leaves out all padding, otherEnums sizes them as the chip's compiler does not. */
export function structs(text, { target = 'arm', packed = false, otherEnums = false } = {}) {
  const h = new Header(text, target, packed, otherEnums), out = h.found.filter(t => !h.used.has(t) && t.name && t.members.length);
  return out.length ? out : fail('There is no struct in this');
}

// ---- reading values
function bitsOf(data, at, n, big) {
  const first = at >> 3, last = (at + n - 1 >> 3) + 1; let v = 0n;
  for (let i = 0; i < last - first; i++) v = v << 8n | BigInt(data[big ? first + i : last - 1 - i]);
  return v >> BigInt(big ? 8 * last - at - n : at - 8 * first) & (1n << BigInt(n)) - 1n;
}
const length = v => (v < 0n ? ~v : v).toString(2).length - ((v < 0n ? ~v : v) === 0n ? 1 : 0);
const plain = v => (typeof v === 'bigint' && v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v);
const stamp = s => new Date(s * 1000).toISOString().slice(0, 19).replace('T', ' ');
function one(name, m, data, at, big) {
  const { type: t, scale: s } = m, size = m.bits || 8 * t.size; let raw, odd, label = '';
  if (t.kind === 'f' && at % 8 === 0) {
    const view = new DataView(data.buffer, data.byteOffset + at / 8, t.size), a = Math.abs(raw = t.size === 4 ? view.getFloat32(0, !big) : view.getFloat64(0, !big));
    odd = raw === 0 || (a > 1e-7 && a < 1e10) ? 0 : 1;
    if (raw && t.size === 4 && Number.isFinite(raw)) raw = Number(raw.toPrecision(8)); // no more digits than a float holds
  } else {
    raw = bitsOf(data, at, size, big);
    if (t.kind === 'i' && raw >> BigInt(size - 1)) raw -= 1n << BigInt(size);
    odd = length(raw) / size;
    if (t.names) { label = t.names.get(String(raw)) || ''; odd = label ? 0 : 1; }
    raw = plain(raw);
    if (t.kind === 'b') label = raw ? 'true' : 'false';
    else if (!t.names && t.size === 4 && !m.bits && ['', 's'].includes(s.unit) && s.k === 1 && TIME.test(name.split('.').at(-1).split('[')[0]) && raw >= 946684800 && raw < 2 ** 31) { label = `${stamp(raw)} UTC`; odd = 0; }
  }
  const value = s.k !== 1 || s.add ? Number((Number(raw) * s.k + s.add).toPrecision(12)) : raw;
  return { name, value, unit: s.unit, raw, label, odd, weight: t.size > 1 && !(m.bits && m.bits <= 8) ? t.size : 0 };
}
const index = (i, dims) => { let out = ''; for (const d of [...dims].reverse()) { out = `[${i % d}]${out}`; i = Math.floor(i / d); } return out; };

/** The fields of struct t in data, from bit at: name, value, unit, raw and label. */
export function values(t, data, big = false, at = 0, prefix = '') {
  const out = [];
  for (const m of t.members) {
    if (HIDDEN.test(m.name)) continue;
    const name = prefix && m.name ? `${prefix}.${m.name}` : m.name || prefix, start = at + m.at; let dims = m.dims;
    if (dims.length && !dims[0]) dims = [Math.floor((data.length - start / 8) / t.open), ...dims.slice(1)];
    const many = dims.reduce((a, b) => a * b, 1);
    if ((m.type.kind === 'c' && dims.length) || (m.type.kind === 'u' && m.type.size === 1 && !m.type.names && !m.bits && many > 16)) {
      const row = dims.at(-1);
      for (let i = 0; row && i < many / row; i++) {
        const b = data.slice(start / 8 + i * row, start / 8 + (i + 1) * row), called = name + index(i, dims.slice(0, -1));
        if (m.type.kind === 'c') {
          const stop = b.indexOf(0), text = Array.from(stop < 0 ? b : b.slice(0, stop), c => (c > 31 && c < 127 ? String.fromCharCode(c) : '\uFFFD')).join('');
          out.push({ name: called, value: text, unit: '', raw: text, label: text, odd: text.split('\uFFFD').length - 1 ? (text.split('\uFFFD').length - 1) / text.length : 0, weight: 0 });
        } else out.push({ name: called, value: b, unit: '', raw: b, label: '', odd: 0, weight: 0 });
      }
    } else for (let i = 0; i < many; i++) {
      const called = name + index(i, dims), where = start + i * m.type.size * 8;
      if ('sn'.includes(m.type.kind)) out.push(...values(m.type, data, big, where, called)); else out.push(one(called, m, data, where, big));
    }
  }
  return out;
}
/** A field as text, such as "8.2 V". */
export const show = f => (f.value instanceof Uint8Array ? Array.from(f.value, b => b.toString(16).padStart(2, '0')).join(' ') : f.label || `${typeof f.value === 'number' && !Number.isInteger(f.value) ? Number(f.value.toPrecision(7)) : f.value}${f.unit ? ` ${f.unit}` : ''}`);

const musts = (t, at = 0) => t.members.flatMap(m => (m.scale.must !== null && !m.dims.length && !'snf'.includes(m.type.kind) ? [[m, at + m.at]] : m.type.kind === 's' && !m.dims.length ? musts(m.type, at + m.at) : []));
/** True if each value the header asks for is there, null if one is not, false if it asks for none. */
function agrees(t, data, big) {
  const list = musts(t);
  return list.every(([m, at]) => { const n = m.bits || 8 * m.type.size; return bitsOf(data, at, n, big) === BigInt.asUintN(n, m.scale.must); }) ? list.length > 0 : null;
}

// ---- finding where the struct is in the frames
const CASTAGNOLI = Uint32Array.from({ length: 256 }, (_, i) => { for (let k = 0; k < 8; k++) i = i & 1 ? i >>> 1 ^ 0x82F63B78 : i >>> 1; return i >>> 0; });
export function crc32c(data) { let c = 0xFFFFFFFF; for (const b of data) c = c >>> 8 ^ CASTAGNOLI[(c ^ b) & 255]; return ~c >>> 0; }
/** [bytes, places the struct may start, places it may end]. A CubeSat Space Protocol header is 4 bytes, its checksum 4 more. */
function inside(f) {
  const data = f instanceof Uint8Array ? f : f.payload || f.data, n = data.length;
  if (f.from || n < 8) return [data, [0], [n]];
  const last = new DataView(data.buffer, data.byteOffset + n - 4, 4).getUint32(0);
  if (last === crc32c(data.subarray(4, n - 4)) || last === crc32c(data.subarray(0, n - 4))) return [data, [4, 0], [n - 4, n]];
  return [data, /(AX100|RS)$/.test(f.way || '') ? [4, 0] : [0, 4], [n]];
}
const before = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; };
/** For each frame, the best struct in it. */
function match(types, frames, big, skip, strict) {
  const every = frames.map(f => {
    const [data, starts, ends] = inside(f); let best = null;
    for (const t of types) for (const [rank, s] of (skip === null ? starts : [skip]).entries()) for (const e of ends) {
      const left = e - s - t.size;
      if (left < 0 || s < 0) continue;
      const exact = (!left && skip === null) || (t.open > 0 && left % t.open === 0), body = data.slice(s, e), must = agrees(t, body, big);
      if (must === null || (strict && !exact && !must)) continue;
      const fields = values(t, body, big), sum = g => fields.reduce((a, x) => a + g(x), 0), weight = sum(x => x.weight), odd = sum(x => x.odd * x.weight), text = sum(x => (x.weight ? 0 : x.odd));
      const rate = [+!must, +!exact, (odd + text) / Math.max(1, weight) + 0.02 * rank, left];
      if (!best || before(rate, best.rate)) best = { rate, odd, weight, type: t, start: s, left: t.open ? 0 : left, fields };
    }
    return best;
  });
  // where some frames are just as long as the struct, longer ones that begin alike are something else
  const same = new Set(every.filter(m => m && !m.rate[1]).map(m => m.type));
  return every.map(m => (m && m.rate[1] && same.has(m.type) ? null : m));
}
/** How odd the values are, from 0 to 1: numbers that nearly fill their field, dates far away, and big jumps from frame to frame. */
function unlikely(found) {
  let odd = 0, weight = 0; const last = new Map();
  for (const m of found) {
    odd += m.odd; weight += m.weight;
    for (const f of m.fields) if (f.weight && (typeof f.raw === 'bigint' || Number.isInteger(f.raw))) {
      const key = `${m.type.name} ${f.name}`, was = last.get(key) ?? f.raw;
      if (was !== f.raw) { const step = BigInt(f.raw) - BigInt(was); odd += f.weight * Math.min(1, (step < 0n ? -step : step).toString(2).length / (8 * f.weight)); weight += f.weight; }
      last.set(key, f.raw);
    }
  }
  return odd / Math.max(1, weight);
}

/** Reads frames from readFrames(), or plain bytes, with the structs in a C header. order is 'little' or 'big', skip the bytes before the struct.
 *  Where the struct starts and which byte comes first are worked out from the frames, unless given. */
export function readFields(header, frames, { order = null, skip = null, name = null, target = 'arm' } = {}) {
  if (order && !['little', 'big'].includes(order)) fail('The byte order is "little" or "big"');
  if (!frames.length) fail('There are no frames to read');
  const kinds = [], enums = TARGETS[target]?.[4] ? 'the full int' : 'the smallest';
  for (const [packed, otherEnums, note] of [[false, false, ''], [false, true, `It only fits if the compiler gave each enum ${enums} size.`], [true, false, 'It only fits without the padding a compiler adds, as in a packed struct.'],
    [true, true, `It only fits without the padding a compiler adds, and with ${enums} size for each enum.`]]) {
    const types = structs(header, { target, packed, otherEnums }).filter(t => !name || t.name === name), sizes = types.map(t => t.size).join();
    if (!types.length) fail(`There is no struct ${name} in this`);
    if (!kinds.some(k => k.sizes === sizes)) kinds.push({ types, note, sizes });
  }
  // An exact fit counts for more than one with bytes left over, and the header as written for more than one read another way
  let tries = [], used = null;
  for (const strict of [true, false]) for (const k of kinds) {
    if (used || (strict && skip !== null)) continue;
    tries = (order ? [order] : ['little', 'big']).map(o => ({ order: o, every: match(k.types, frames, o === 'big', skip, strict) })).filter(t => t.every.some(Boolean));
    if (tries.length) used = k;
  }
  if (!used) {
    const longest = Math.max(...frames.map(f => inside(f)[0].length)), types = kinds[0].types;
    fail(`No frame fits. ${types.map(t => `${t.name} is ${t.size} bytes`).join(', ')}, and the longest frame holds ${longest}.${types.some(t => t.size <= longest) ? ' None begins with the values the header asks for.' : ''}`);
  }
  for (const t of tries) { const found = t.every.filter(Boolean); t.count = found.length; t.odd = unlikely(found); t.weight = found.reduce((a, m) => a + m.weight, 0); }
  tries.sort((a, b) => b.count - a.count || a.odd - b.odd);
  const [best, other] = tries, rows = best.every.flatMap((m, i) => (m ? [{ frame: frames[i], struct: m.type.name, start: m.start, left: m.left, fields: m.fields }] : []));
  return { rows, order: best.order, sure: !!order || !other || other.count < best.count || other.odd - best.odd > 0.08 || !best.weight, note: used.note, missed: frames.length - rows.length };
}

/** One line for each value: time, struct, field, value, unit, meaning. */
export function fieldsCsv({ rows }) {
  const cell = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const safe = v => (typeof v === 'string' && /^[=+\-@\t]/.test(v) ? `'${v}` : v instanceof Uint8Array ? Array.from(v, b => b.toString(16).padStart(2, '0')).join('') : v); // text from a radio must not run as a formula in a spreadsheet
  return ['time,struct,field,value,unit,meaning', ...rows.flatMap(r => r.fields.map(f => [r.frame.time ? new Date(r.frame.time).toISOString() : (typeof r.frame.at === 'number' ? r.frame.at : 0).toFixed(3), r.struct, f.name, safe(f.value), f.unit, f.label === f.value ? '' : f.label].map(cell).join(',')))].join('\n') + '\n';
}
