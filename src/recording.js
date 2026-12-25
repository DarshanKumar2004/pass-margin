// Reads radio recordings, and works out when they started and what they were tuned to from the file itself.
// Works on anything with .name, .size and .slice(a, b).arrayBuffer(): a browser File, or a Blob with a name.

const KINDS = { u8: [Uint8Array, 127.5, 127.5], i8: [Int8Array, 0, 128], i16: [Int16Array, 0, 32768], i32: [Int32Array, 0, 2147483648], f32: [Float32Array, 0, 1] };
const RAW = { cu8: 'u8', cs8: 'i8', c8: 'i8', cs16: 'i16', c16: 'i16', cf32: 'f32', fc32: 'f32', cfile: 'f32', c32: 'f32', raw: 'f32' };

/** Start time, tuning and time zone from names that SDR programs give their files. */
export function fromName(name) {
  let start = null, zone = 'unknown', hz = null;
  const shapes = [[/(?<!\d)(20\d\d)[-_]?(\d\d)[-_]?(\d\d)[-_T ]?(\d\d)[-_:h]?(\d\d)[-_:m]?(\d\d)(?!\d)(Z?)/, 'ymdHMS'],
    [/(?<!\d)(\d\d)-(\d\d)-(\d\d)[_ ](\d\d)-(\d\d)-(20\d\d)(?!\d)(Z?)/, 'HMSdmy']];
  const utcName = /^gqrx/i.test(name); // gqrx names its files in UTC
  for (const [shape, order] of shapes) {
    const m = name.match(shape);
    if (!m) continue;
    const v = Object.fromEntries([...order].map((k, i) => [k, +m[i + 1]]));
    if (v.m < 1 || v.m > 12 || v.d < 1 || v.d > 31 || v.H > 23 || v.M > 59 || v.S > 59) continue;
    start = Date.UTC(v.y, v.m - 1, v.d, v.H, v.M, v.S);
    if (m[7] || utcName) zone = 'utc';
    name = `${name.slice(0, m.index)} ${name.slice(m.index + m[0].length)}`;
    break;
  }
  let m = name.match(/(?<![\d.])(\d+(?:\.\d+)?) ?(hz|khz|mhz)/i);
  if (m) hz = m[1] * { hz: 1, khz: 1e3, mhz: 1e6 }[m[2].toLowerCase()];
  else if ((m = name.match(/(?<!\d)(\d{8,10})(?!\d)/))) hz = +m[1];
  return { start, zone, hz: hz >= 1e6 && hz <= 2e10 ? hz : null };
}

/** Opens a WAV file, or raw samples such as .cf32. start is Unix milliseconds. Values given here win over what the file says. */
export async function openRecording(file, given = {}) {
  const named = fromName(file.name), view = async (a, n) => new DataView(await file.slice(a, a + n).arrayBuffer());
  let { start, zone, hz } = named, rate = given.rate, kind, channels = 2, offset = 0, bytes = file.size;
  const head = await view(0, 12), tag = (v, i) => String.fromCharCode(v.getUint8(i), v.getUint8(i + 1), v.getUint8(i + 2), v.getUint8(i + 3));
  if (head.byteLength === 12 && ['RIFF', 'RF64'].includes(tag(head, 0)) && tag(head, 8) === 'WAVE') {
    let at = 12, fmt = null, data = null, big = null;
    while (at + 8 <= file.size) {
      const h = await view(at, 8), name = tag(h, 0);
      let n = h.getUint32(4, true);
      at += 8;
      if (name === 'ds64') big = Number((await view(at, 16)).getBigUint64(8, true));
      else if (name === 'fmt ') fmt = await view(at, Math.min(n, 40));
      else if (name === 'auxi' && n >= 36) { // SDR#, HDSDR and others write the time in UTC and the tuning here
        const v = await view(at, 36), w = i => v.getUint16(i * 2, true);
        const began = Date.UTC(w(0), w(1) - 1, w(3), w(4), w(5), w(6), w(7));
        if (w(0) > 1990 && w(1) >= 1 && w(1) <= 12 && began) { start = began; zone = 'utc'; }
        if (v.getUint32(32, true) > 1e6) hz = v.getUint32(32, true);
      } else if (name === 'data') {
        if (n === 0 || n === 0xFFFFFFFF || at + n > file.size) n = big || file.size - at; // still being written, or too long for the format
        data = [at, Math.min(n, file.size - at)];
      }
      at += n + n % 2;
    }
    if (!fmt || !data) throw new Error('This is not a complete WAV file.');
    let code = fmt.getUint16(0, true);
    if (code === 0xFFFE) code = fmt.getUint16(24, true);
    channels = fmt.getUint16(2, true); rate ||= fmt.getUint32(4, true);
    const bits = fmt.getUint16(14, true);
    kind = { '1-8': 'u8', '1-16': 'i16', '1-32': 'i32', '3-32': 'f32' }[`${code}-${bits}`];
    if (!kind || channels > 2) throw new Error(`This file holds ${channels} channels of ${bits}-bit samples, which this page cannot read.`);
    [offset, bytes] = data;
  } else {
    kind = given.kind || RAW[file.name.split('.').pop().toLowerCase()];
    if (!kind) throw new Error('This is not a WAV file, and its ending does not say what kind of samples it holds.');
    const m = file.name.match(/(?<!\d)(\d+(?:\.\d+)?) ?(k|m)?(?:sps|s\/s)/i), g = file.name.match(/gqrx_\d+_\d+_\d+_(\d+)_/i);
    rate ||= m ? m[1] * ({ k: 1e3, m: 1e6 }[(m[2] || '').toLowerCase()] || 1) : g ? +g[1] : null;
  }
  if (given.start != null) { start = given.start; zone = 'utc'; }
  const [Type, zero, scale] = KINDS[kind], size = Type.BYTES_PER_ELEMENT * channels, count = Math.floor(bytes / size);
  return {
    name: file.name, rate, channels, count, start, zone, hz: given.hz || hz, seconds: rate ? count / rate : null,
    /** Fills re and im with n samples from sample number at. Returns how many there were. */
    async read(at, n, re, im) {
      n = Math.max(0, Math.min(n, count - at));
      const x = new Type(await file.slice(offset + at * size, offset + (at + n) * size).arrayBuffer());
      if (channels === 2) for (let i = 0; i < n; i++) { re[i] = (x[2 * i] - zero) / scale; im[i] = (x[2 * i + 1] - zero) / scale; }
      else for (let i = 0; i < n; i++) { re[i] = (x[i] - zero) / scale; im[i] = 0; }
      return n;
    }
  };
}
