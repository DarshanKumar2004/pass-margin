// Downlink budget for one instant. dB everywhere, power in dBm, frequency in Hz, distance in km.
// Signal and noise are both referred to the antenna terminals, so cable loss counts as noise, not as lost signal.

const T0 = 290;
const BOLTZMANN_DBM = -198.599; // dBm per Hz per kelvin
const db = x => 10 * Math.log10(x);
const lin = x => 10 ** (x / 10);
const rad = d => d * Math.PI / 180;

export const pathLoss = (km, hz) => 32.4478 + 20 * Math.log10(km) + 20 * Math.log10(hz / 1e6);

// ITU-R P.372 median man-made noise: Fam = c - d log10(MHz). Published for 0.3 to 250 MHz.
// Above that the same line is extended, which makes UHF figures an estimate.
export const PLACES = {
  city: { name: 'City', c: 76.8, d: 27.7 },
  residential: { name: 'Suburb', c: 72.5, d: 27.7 },
  rural: { name: 'Countryside', c: 67.2, d: 27.7 }
};
const GALAXY = { c: 52, d: 23 };

export function antennaTemperature(hz, place) {
  const mhz = hz / 1e6;
  const t = ({ c, d }) => T0 * lin(c - d * Math.log10(mhz));
  return t(PLACES[place]) + t(GALAXY);
}

// Cascade: antenna, optional preamp at the antenna, cable, receiver.
export function systemTemperature({ hz, place, cableLoss, receiverNf, preamp }) {
  const cable = T0 * (lin(cableLoss) - 1) + lin(cableLoss) * T0 * (lin(receiverNf) - 1);
  const front = preamp ? T0 * (lin(preamp.nf) - 1) + cable / lin(preamp.gain) : cable;
  return antennaTemperature(hz, place) + front;
}

// Gain in dBi toward an elevation in degrees. Aimed antennas are assumed to follow the satellite.
// Fixed ones use textbook free-space shapes; a real roof changes them by several dB.
export const ANTENNAS = {
  whip: {
    name: 'Vertical whip or ground plane', fixed: true, polarization: 'linear',
    gain: el => { // half-wave dipole, with the deep null overhead limited to -15 dBi
      const c = Math.cos(rad(el));
      return c < 1e-6 ? -15 : Math.max(-15, 2.15 + 20 * Math.log10(Math.abs(Math.cos(Math.PI / 2 * Math.sin(rad(el))) / c)));
    }
  },
  turnstile: {
    name: 'Turnstile or QFH', fixed: true, polarization: 'circular',
    gain: el => 5 + 20 * Math.log10((1 + Math.sin(rad(el))) / 2)
  },
  yagi3: { name: 'Handheld 3-element Yagi', polarization: 'linear', gain: () => 7 },
  yagi7: { name: '7-element Yagi on a rotator', polarization: 'linear', gain: () => 11 },
  crossed: { name: 'Crossed Yagi on a rotator', polarization: 'circular', gain: () => 13 }
};

// SX1276 and SX1262 datasheet demodulator limits, dB SNR in the LoRa bandwidth.
export const LORA_SNR = { 5: -2.5, 6: -5, 7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20 };
export const loraBitrate = (sf, bw, cr = 4 / 5) => sf * bw / 2 ** sf * cr;

// What a signal needs: C/N0 in dBHz, and how far off frequency it can be before decoding stops.
// Eb/N0 figures are typical textbook values plus 2 dB for a real receiver.
export const MODES = {
  lora: m => ({ need: LORA_SNR[m.sf] + db(m.bw), tolerance: m.bw / 4, rate: loraBitrate(m.sf, m.bw) }),
  gfsk: m => ({ need: 13 + 2 + db(m.baud), tolerance: m.baud / 4, rate: m.baud }),
  bpsk: m => ({ need: 9.6 + 2 + db(m.baud), tolerance: m.baud / 4, rate: m.baud }),
  coded: m => ({ need: 4.5 + 2 + db(m.baud), tolerance: m.baud / 4, rate: m.baud }),
  // A handheld's usual -121 dBm for 12 dB SINAD, with a 6 dB noise figure, is about 5 dB over the noise in 15 kHz.
  fm: () => ({ need: 5 + db(15000), tolerance: 3000, rate: null }),
  afsk: () => ({ need: 10 + db(15000), tolerance: 3000, rate: 1200 }),
  // Voice you can follow, 6 dB over the noise in 2.4 kHz.
  ssb: () => ({ need: 6 + db(2400), tolerance: 200, rate: null })
};
export const MODE_NAMES = {
  lora: 'LoRa', gfsk: 'FSK or GFSK', bpsk: 'BPSK or QPSK', coded: 'BPSK or QPSK with error correction', fm: 'FM voice', afsk: 'Packet radio, 1200 baud AFSK', ssb: 'SSB voice'
};

/** Link budget at one point of a pass. */
export function budget({ km, elevation, shift = 0 }, { satellite, station }) {
  const { hz } = satellite;
  const antenna = ANTENNAS[station.antenna];
  const mode = MODES[satellite.mode.type](satellite.mode);
  const satCircular = satellite.polarization === 'circular';
  const polarization = satCircular && antenna.polarization === 'circular' ? 0 : 3;
  const loss = pathLoss(km, hz);
  const gain = antenna.gain(elevation);
  const received = satellite.eirp - loss - polarization - station.otherLoss + gain;
  const temperature = systemTemperature({ hz, ...station });
  const noise = BOLTZMANN_DBM + db(temperature);
  const cn0 = received - noise;
  const offFrequency = !station.tracksDoppler && Math.abs(shift) > mode.tolerance;
  const margin = cn0 - mode.need;
  return { eirp: satellite.eirp, pathLoss: loss, polarization, otherLoss: station.otherLoss, gain, received,
    temperature, noise, cn0, need: mode.need, margin, offFrequency, heard: margin >= 0 && !offFrequency };
}
