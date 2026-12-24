import test from 'node:test';
import assert from 'node:assert/strict';
import { pathLoss, systemTemperature, antennaTemperature, budget, MODES, ANTENNAS, loraBitrate } from '../src/link.js';

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} should be within ${tol} of ${b}`);

test('path loss matches (4 pi d / wavelength)^2', () => {
  for (const [km, hz] of [[400, 145.8e6], [2300, 437.8e6], [36000, 10.489e9]]) {
    near(pathLoss(km, hz), 20 * Math.log10(4 * Math.PI * km * 1000 * hz / 299792458), 0.001);
  }
});

test('a receiver with no cable or preamp adds its own noise figure', () => {
  const s = { hz: 437e6, place: 'rural', cableLoss: 0, receiverNf: 3 };
  near(systemTemperature(s) - antennaTemperature(437e6, 'rural'), 288.6, 0.5);
});

test('cable in front of the receiver adds its loss to the noise figure', () => {
  const s = { hz: 437e6, place: 'rural', cableLoss: 3, receiverNf: 3 };
  near(systemTemperature(s) - antennaTemperature(437e6, 'rural'), 290 * (10 ** 0.6 - 1), 0.5);
});

test('a preamp hides most of the cable', () => {
  const s = { hz: 437e6, place: 'rural', cableLoss: 3, receiverNf: 6 };
  const quiet = systemTemperature({ ...s, preamp: { gain: 20, nf: 1 } }), loud = systemTemperature(s);
  assert.ok(loud / quiet > 5);
});

test('LoRa need agrees with the SX1276 sensitivity table', () => {
  // Datasheet: SF12 at 125 kHz is -136 or -137 dBm, SF7 is -123 dBm, with a receiver noise figure of about 6 or 7 dB.
  const sensitivity = sf => -174 + 6 + MODES.lora({ sf, bw: 125000 }).need;
  near(sensitivity(12), -137, 1);
  near(sensitivity(7), -124, 1.5);
  near(loraBitrate(7, 125000), 5469, 1);
  near(loraBitrate(12, 125000), 293, 1);
});

test('antenna shapes', () => {
  near(ANTENNAS.whip.gain(0), 2.15, 0.01);
  assert.equal(ANTENNAS.whip.gain(90), -15);
  near(ANTENNAS.turnstile.gain(90), 5, 0.01);
});

test('a whole budget worked by hand', () => {
  // 1 W, 437 MHz, 1000 km: 30 dBm - 145.26 - 3 - 0 + 7 = -111.26 dBm
  const b = budget({ km: 1000, elevation: 20 }, {
    satellite: { hz: 437e6, eirp: 30, polarization: 'circular', mode: { type: 'gfsk', baud: 9600 } },
    station: { antenna: 'yagi3', place: 'rural', cableLoss: 0, receiverNf: 3, otherLoss: 0, tracksDoppler: true }
  });
  near(b.received, -111.26, 0.02);
  near(b.temperature, 73.5 + 38.7 + 288.6, 2);
  near(b.need, 54.8, 0.05);
  near(b.margin, b.received - (-198.6 + 10 * Math.log10(b.temperature)) - b.need, 0.01);
  assert.ok(b.heard);
});

test('a LoRa signal further off than a quarter of its bandwidth is not heard', () => {
  const setup = tracksDoppler => ({
    satellite: { hz: 437e6, eirp: 40, polarization: 'circular', mode: { type: 'lora', sf: 10, bw: 31250 } },
    station: { antenna: 'yagi7', place: 'rural', cableLoss: 0, receiverNf: 3, otherLoss: 0, tracksDoppler }
  });
  assert.equal(budget({ km: 800, elevation: 30, shift: 9000 }, setup(false)).heard, false);
  assert.equal(budget({ km: 800, elevation: 30, shift: 9000 }, setup(true)).heard, true);
  assert.equal(budget({ km: 800, elevation: 30, shift: 5000 }, setup(false)).heard, true);
});

test('FM voice need agrees with a typical handheld, -121 dBm for 12 dB SINAD', () => {
  near(-174 + 6 + MODES.fm().need, -121, 1);
});
