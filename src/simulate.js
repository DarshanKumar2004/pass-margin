// Makes a recording of a pass that never happened on air: noise, a steady local signal, and the satellite's drift.
import { look } from './passes.js';

/** snr is the signal over noise in 1 Hz, dBHz. Returns a WAV Blob with a name, start time and tuning as SDR programs write them. */
export function simulateRecording(orbit, station, { start, seconds = 300, hz, rate = 24000, offset = 0, snr = 42, baud = 1200, random = Math.random }) {
  const n = seconds * rate, out = new DataView(new ArrayBuffer(44 + 76 + n * 4)), text = (at, s) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  const u16 = (at, v) => out.setUint16(at, v, true), u32 = (at, v) => out.setUint32(at, v, true);
  text(0, 'RIFF'); u32(4, out.byteLength - 8); text(8, 'WAVEfmt '); u32(16, 16); u16(20, 1); u16(22, 2); u32(24, rate); u32(28, rate * 4); u16(32, 4); u16(34, 16);
  text(36, 'auxi'); u32(40, 68);
  const d = new Date(start);
  [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDay(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()].forEach((v, i) => { u16(44 + 2 * i, v); u16(60 + 2 * i, v); });
  u32(76, hz); text(112, 'data'); u32(116, n * 4);
  const amplitude = 10 ** (snr / 20) / Math.sqrt(rate), scale = 32000 / (6 + 2 * amplitude);
  let phase = 0, local = 0, bit = 1, from = look(orbit, station, start).doppler * hz;
  for (let i = 0, second = 0; second < seconds; second++) {
    const to = look(orbit, station, start + (second + 1) * 1000).doppler * hz, on = second % 9 < 6 ? amplitude : 0;
    for (let k = 0; k < rate; k++, i++) {
      if (i % (rate / baud) === 0) bit = random() < 0.5 ? -1 : 1;
      phase += 2 * Math.PI * (from + (to - from) * k / rate + offset) / rate; local += 2 * Math.PI * -5200 / rate;
      const size = Math.sqrt(-Math.log(1 - random())), turn = 2 * Math.PI * random();
      out.setInt16(120 + 4 * i, scale * (size * Math.cos(turn) + on * bit * Math.cos(phase) + 0.3 * amplitude * Math.cos(local)), true);
      out.setInt16(122 + 4 * i, scale * (size * Math.sin(turn) + on * bit * Math.sin(phase) + 0.3 * amplitude * Math.sin(local)), true);
    }
    from = to;
  }
  return Object.assign(new Blob([out], { type: 'audio/wav' }), { name: 'made-up pass.wav' });
}
