import { json2satrec, twoline2satrec, propagate, gstime, eciToEcf, geodeticToEcf, ecfToLookAngles, dopplerFactor } from '../vendor/satellite/index.js';

const DEG = 180 / Math.PI;
const C = 299792458;
const MU = 398600.4418, EARTH = 6378.137;

/** Reads a two-line element set (with or without a name line), a CelesTrak CSV, or OMM JSON. */
export function readOrbit(text) {
  const lines = text.trim().split(/\r?\n/).map(l => l.trimEnd());
  if (lines[0].startsWith('{') || lines[0].startsWith('[')) {
    const omm = [].concat(JSON.parse(text))[0];
    return fromOmm(omm);
  }
  if (lines[0].includes('MEAN_MOTION')) {
    if (!lines[1]) throw new Error('That file has a header but no satellite in it.');
    const values = lines[1].split(',');
    return fromOmm(Object.fromEntries(lines[0].split(',').map((h, i) => [h, values[i]])));
  }
  const at = lines.findIndex((l, i) => /^\s*1 /.test(l) && /^\s*2 /.test(lines[i + 1] || ''));
  if (at < 0) throw new Error('That does not look like orbit data. Paste a two-line element set, or CelesTrak CSV or JSON.');
  const [one, two] = [lines[at].trim(), lines[at + 1].trim()];
  for (const l of [one, two]) {
    const sum = [...l.slice(0, 68)].reduce((s, c) => s + (c === '-' ? 1 : c >= '0' && c <= '9' ? +c : 0), 0) % 10;
    if (l.length < 69 || sum !== +l[68]) throw new Error(`Line ${l[0]} fails its checksum, so a character is missing or changed.`);
  }
  const rec = twoline2satrec(one, two);
  return finish(rec, at > 0 ? lines[at - 1].replace(/^0 /, '').trim() : `Satellite ${+one.slice(2, 7) || one.slice(2, 7)}`);
}

const catalogNumber = text => { // five characters, where a letter stands for 10 and up, without I and O
  const at = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.indexOf(text[0]);
  return at < 0 ? +text : (at + 10) * 10000 + +text.slice(1);
};
/** Every orbit in a CelesTrak CSV or a file of two-line element sets, each with its catalog number as norad. Rows that cannot be used are left out. */
export function readOrbits(text) {
  const [head, ...rows] = text.trim().split(/\r?\n/), id = head.split(',').indexOf('NORAD_CAT_ID');
  if (id < 0) {
    const lines = [head, ...rows], sets = lines.flatMap((l, i) => l.startsWith('1 ') && lines[i + 1]?.startsWith('2 ') ? [i] : []);
    if (!sets.length) throw new Error('There are no orbits in that file.');
    return sets.flatMap(i => { try { return [{ ...readOrbit(lines.slice(Math.max(0, i - 1), i + 2).join('\n')), norad: catalogNumber(lines[i].slice(2, 7)) }]; } catch { return []; } });
  }
  return rows.flatMap(row => { try { return [{ ...readOrbit(`${head}\n${row}`), norad: +row.split(',')[id] }]; } catch { return []; } });
}

function fromOmm(omm) {
  for (const k of ['EPOCH', 'MEAN_MOTION', 'ECCENTRICITY', 'INCLINATION', 'RA_OF_ASC_NODE', 'ARG_OF_PERICENTER', 'MEAN_ANOMALY', 'BSTAR', 'NORAD_CAT_ID'])
    if (omm[k] === undefined || omm[k] === '') throw new Error(`The orbit data has no ${k}.`);
  return finish(json2satrec({ MEAN_MOTION_DOT: 0, MEAN_MOTION_DDOT: 0, ...omm }), omm.OBJECT_NAME || `Satellite ${omm.NORAD_CAT_ID}`);
}

function finish(rec, name) {
  if (rec.error) throw new Error('That orbit is not usable. It may have decayed.');
  return { name, rec, epoch: new Date((rec.jdsatepoch - 2440587.5) * 86400000) };
}

/** A circular orbit for a satellite that has not launched yet. */
export function plannedOrbit({ altitude, inclination, epoch = new Date(), node = 0 }) {
  const a = EARTH + altitude;
  const orbit = fromOmm({
    OBJECT_NAME: `Planned, ${altitude} km`, NORAD_CAT_ID: 0, EPOCH: epoch.toISOString(),
    MEAN_MOTION: Math.sqrt(MU / a ** 3) * 86400 / (2 * Math.PI), ECCENTRICITY: 0.0001,
    INCLINATION: inclination, RA_OF_ASC_NODE: node, ARG_OF_PERICENTER: 0, MEAN_ANOMALY: 0, BSTAR: 0
  });
  return { ...orbit, planned: true };
}

/** Where the satellite is from a station: azimuth and elevation in degrees, distance in km, Doppler as a ratio. */
export function look(orbit, place, time) {
  const state = propagate(orbit.rec, new Date(time));
  if (!state?.position) return null;
  const angle = gstime(new Date(time));
  const observer = { latitude: place.lat / DEG, longitude: place.lon / DEG, height: (place.height || 0) / 1000 };
  const position = eciToEcf(state.position, angle);
  const velocity = eciToEcf(state.velocity, angle);
  const here = geodeticToEcf(observer);
  const l = ecfToLookAngles(observer, position);
  return { time: +time, azimuth: (l.azimuth * DEG + 360) % 360, elevation: l.elevation * DEG, km: l.rangeSat,
    doppler: dopplerFactor(here, position, velocity) - 1 };
}

/** Passes that rise above minElevation between start and start + hours. */
export function findPasses(orbit, place, { start = Date.now(), hours = 48, minElevation = 0 } = {}) {
  const from = +start, to = from + hours * 3600000, step = 30000;
  const height = t => (look(orbit, place, t)?.elevation ?? -90) - minElevation;
  const cross = (lo, hi) => { // one end is below the horizon and the other above
    const rising = height(hi) > height(lo);
    while (hi - lo > 50) { const mid = (lo + hi) / 2; if ((height(mid) > 0) === rising) hi = mid; else lo = mid; }
    return (lo + hi) / 2;
  };
  const top = (lo, hi) => {
    while (hi - lo > 50) { const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3; if (height(a) < height(b)) lo = a; else hi = b; }
    return (lo + hi) / 2;
  };
  const passes = [];
  let t0 = from, h0 = height(from), before = -Infinity, rise = h0 > 0 ? from : null;
  const close = set => {
    let best = rise, h = -Infinity;
    for (let t = rise; t <= set; t += step) { const e = height(t); if (e > h) { h = e; best = t; } }
    const peak = top(Math.max(rise, best - step), Math.min(set, best + step));
    passes.push({ rise, peak, set, elevation: height(peak) + minElevation, cutStart: rise === from, cutEnd: set === to });
    rise = null;
  };
  for (let t = from + step; ; t += step) {
    const end = Math.min(t, to), h = height(end);
    if (rise === null && h > 0) rise = cross(t0, end);
    else if (rise !== null && h <= 0) close(cross(t0, end));
    else if (rise === null && h0 > before && h0 > h && h0 > -5) { // a pass shorter than one step
      const p = top(Math.max(from, t0 - step), end);
      if (height(p) > 0) { rise = cross(Math.max(from, t0 - step), p); close(cross(p, end)); }
    }
    before = h0; h0 = h; t0 = end;
    if (end === to) break;
  }
  if (rise !== null && to > rise) close(to);
  return passes;
}

export const shiftAt = (doppler, hz) => doppler * hz;
export { C };
