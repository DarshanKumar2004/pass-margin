import { ANTENNAS, PLACES, MODE_NAMES, readOrbit, plannedOrbit, plan, runPass, upgrades } from './src/index.js';

const $ = id => document.getElementById(id);
const HOURS = 48;
const KEY = 'pass-margin';

// Powers are estimates. The catalog number is what CelesTrak knows the satellite by.
const PRESETS = {
  planned: { name: 'A CubeSat you are planning', short: 'your CubeSat', mhz: 437, watts: 1, pol: 'linear', mode: 'gfsk', baud: 9600 },
  issVoice: { name: 'ISS voice repeater', short: 'the ISS', norad: 25544, mhz: 437.8, watts: 5, pol: 'linear', mode: 'fm' },
  issPacket: { name: 'ISS packet radio (APRS)', short: 'the ISS', norad: 25544, mhz: 145.825, watts: 5, pol: 'linear', mode: 'afsk' },
  so50: { name: 'SO-50 voice repeater', short: 'SO-50', norad: 27607, mhz: 436.795, watts: 0.25, pol: 'linear', mode: 'fm' },
  meteor: { name: 'Meteor-M2 4 weather images', short: 'Meteor-M2 4', norad: 59051, mhz: 137.9, watts: 5, pol: 'circular', mode: 'coded', baud: 72000 },
  catalog: { name: 'Another satellite, by catalog number' },
  paste: { name: 'Paste an orbit' }
};
const FIELDS = ['preset', 'altitude', 'inclination', 'norad', 'orbitText', 'mhz', 'watts', 'mode', 'sf', 'bw', 'baud', 'pol',
  'lat', 'lon', 'antenna', 'place', 'cable', 'nf', 'mask', 'preamp', 'doppler'];
const START = { preset: 'planned', altitude: 500, inclination: 97.4, norad: 25544, orbitText: '', mhz: 437, watts: 1, mode: 'gfsk', sf: 10, bw: 125000, baud: 9600, pol: 'linear',
  lat: 30.2241, lon: -92.0198, antenna: 'yagi3', place: 'residential', cable: 2, nf: 6, mask: 0, preamp: false, doppler: true };

const options = (el, list) => el.replaceChildren(...list.map(([v, t]) => new Option(t, v)));
options($('preset'), Object.entries(PRESETS).map(([k, p]) => [k, p.name]));
options($('mode'), Object.entries(MODE_NAMES));
options($('sf'), [5, 6, 7, 8, 9, 10, 11, 12].map(n => [n, `SF${n}`]));
options($('antenna'), Object.entries(ANTENNAS).map(([k, a]) => [k, a.name]));
options($('place'), Object.entries(PLACES).map(([k, p]) => [k, p.name]));

const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } } };
const read = () => Object.fromEntries(FIELDS.map(f => [f, $(f).type === 'checkbox' ? $(f).checked : $(f).value]));
const write = v => { for (const f of FIELDS) if (v[f] !== undefined) { if ($(f).type === 'checkbox') $(f).checked = v[f]; else $(f).value = v[f]; } };
write({ ...START, ...store.get(KEY) });

let state = null; // { orbit, setup, result, index, pass, at }
let orbitJob = 0;

const pad = n => String(Math.round(n)).padStart(2, '0');
const length = s => { s = Math.round(s); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${pad(s % 60)} s`; };
const clock = (t, seconds) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(seconds && { second: '2-digit' }) });
const day = t => new Date(t).toLocaleDateString([], { weekday: 'short' });
const signed = (n, d = 1) => (+n.toFixed(d) < 0 ? '\u2212' : '+') + Math.abs(n).toFixed(d);
const plain = (n, d = 1) => (+n.toFixed(d) < 0 ? '\u2212' : '') + Math.abs(n).toFixed(d);
const compass = a => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(a / 45) % 8];

function showFields() {
  const p = $('preset').value, m = $('mode').value;
  document.querySelectorAll('[data-for]').forEach(e => { e.hidden = e.dataset.for !== p; });
  document.querySelectorAll('[data-mode]').forEach(e => { e.hidden = !e.dataset.mode.split(' ').includes(m); });
}

function setupFrom(v) {
  const n = k => Number(v[k]);
  const mode = v.mode === 'lora' ? { type: 'lora', sf: n('sf'), bw: n('bw') } : { type: v.mode, baud: n('baud') };
  return {
    satellite: { hz: n('mhz') * 1e6, eirp: 10 * Math.log10(n('watts') * 1000), polarization: v.pol, mode },
    station: { lat: n('lat'), lon: n('lon'), height: 0, antenna: v.antenna, place: v.place, cableLoss: n('cable'), receiverNf: n('nf'),
      preamp: v.preamp ? { gain: 20, nf: 1 } : null, otherLoss: 1, minElevation: n('mask'), tracksDoppler: v.doppler }
  };
}

const CACHE_HOURS = 6; // CelesTrak asks for no more than one download per update
async function orbitFor(v) {
  if (v.preset === 'planned') return plannedOrbit({ altitude: +v.altitude, inclination: +v.inclination, epoch: new Date(Math.floor(Date.now() / 86400000) * 86400000) });
  if (v.preset === 'paste') {
    if (!v.orbitText.trim()) throw new Error('Paste the orbit of the satellite you want to hear.');
    return readOrbit(v.orbitText);
  }
  const norad = PRESETS[v.preset].norad || +v.norad;
  const key = `${KEY}-orbit-${norad}`, kept = store.get(key);
  if (kept && Date.now() - kept.at < CACHE_HOURS * 3600000) return readOrbit(kept.text);
  try {
    const res = await fetch(`https://celestrak.org/NORAD/elements/gp.php?CATNR=${norad}&FORMAT=csv`);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const text = await res.text();
    const orbit = readOrbit(text);
    store.set(key, { at: Date.now(), text });
    return orbit;
  } catch (e) {
    if (kept) return Object.assign(readOrbit(kept.text), { stale: true });
    throw new Error('CelesTrak did not send this orbit. Choose “Paste an orbit” and use one from another source, or try again later.', { cause: e });
  }
}

async function refresh() {
  showFields();
  if (!$('setup').checkValidity()) { fail('Check the highlighted settings', 'One of the values is missing or out of range.'); return; }
  const v = read(), job = ++orbitJob;
  store.set(KEY, v);
  let orbit;
  try { orbit = await orbitFor(v); } catch (e) { if (job === orbitJob) { $('orbitNote').textContent = ''; fail('No orbit to work with yet', e.message); } return; }
  if (job !== orbitJob) return;
  const age = (Date.now() - orbit.epoch) / 86400000;
  $('orbitNote').textContent = orbit.planned ? 'A circular orbit. The pass lengths are realistic, but the clock times are made up.'
    : `${orbit.name}, orbit from ${orbit.epoch.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}.` + (age > 14 ? ' That is too old for accurate pass times.' : '');
  const setup = setupFrom(v), start = Date.now();
  let result;
  try { result = plan(orbit, setup, { start, hours: HOURS }); } catch { fail('This orbit could not be run', 'It may be too old, or the satellite may have come down.'); return; }
  const keep = state && state.orbit.name === orbit.name ? result.passes.findIndex(p => Math.abs(p.peak - state.pass.peak) < 60000) : -1;
  state = { v, orbit, setup, result, start, index: 0 };
  $('passView').hidden = !result.passes.length;
  drawAnswer(); drawList(); drawUpgrades();
  if (result.passes.length) {
    const first = result.passes.findIndex(p => p.heard > 0);
    choose(keep >= 0 ? keep : Math.max(0, first));
  } else state.pass = { peak: 0 };
}

function fail(title, text) {
  $('headline').textContent = title; $('sub').textContent = text; $('passView').hidden = true;
  $('passes').tBodies[0].replaceChildren(); $('upgrades').replaceChildren(); $('upNote').textContent = ''; state = null;
}

const shortName = () => PRESETS[state.v.preset].short || state.orbit.name;

function drawAnswer() {
  const { result, orbit, setup } = state, name = shortName();
  const heard = result.passes.filter(p => p.heard >= 1).length, n = result.passes.length;
  const days = HOURS / 24;
  if (!n) {
    $('headline').textContent = `${name[0].toUpperCase() + name.slice(1)} does not rise over this station in the next ${HOURS} hours`;
    $('sub').textContent = 'Try a lower elevation limit, or check that the orbit passes over your latitude.';
    return;
  }
  $('headline').textContent = result.heard < 1 ? `You will not hear ${name} with this station`
    : `You will hear ${name} for ${length(result.heard / days)} a day`;
  const best = Math.max(...result.passes.map(p => p.best));
  const blockedByDoppler = !setup.station.tracksDoppler && result.passes.some(p => p.samples.some(s => s.offFrequency && s.margin >= 0));
  $('sub').textContent = (result.heard < 1 && best < 0 ? `The signal is ${plain(-best)} dB too weak at its best moment. ` : `It is in view for ${length(result.visible / days)} a day, and ${heard} of ${n} passes can be decoded at some point. `)
    + (blockedByDoppler ? 'Doppler moves the signal outside what the radio can follow for part of the time.' : '')
    + (orbit.stale ? ' CelesTrak could not be reached, so this uses the last orbit saved here.' : '');
}

function drawList() {
  $('passes').tBodies[0].replaceChildren(...state.result.passes.map((p, i) => {
    const tr = document.createElement('tr');
    const cell = (t) => { const td = document.createElement('td'); td.append(t); tr.append(td); return td; };
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = p.cutStart ? 'In view now' : `${day(p.rise)} ${clock(p.rise)}`;
    cell(b); cell(`${Math.round(p.elevation)}° ${compass(p.samples.reduce((a, s) => s.elevation > a.elevation ? s : a).azimuth)}`);
    cell(length(p.duration)); cell(p.heard >= 1 ? length(p.heard) : 'Not heard');
    const bar = document.createElement('span'), fill = document.createElement('i');
    bar.className = 'bar'; fill.style.width = `${100 * p.heard / p.duration}%`; bar.append(fill); cell(bar);
    cell(`${signed(p.best)} dB`);
    tr.addEventListener('click', () => { choose(i); $('passView').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); });
    return tr;
  }));
}

function drawUpgrades() {
  const { orbit, setup, start } = state;
  if (!state.result.passes.length) { $('upgrades').replaceChildren(); $('upNote').textContent = ''; return; }
  const list = upgrades(orbit, setup, { start, hours: HOURS, step: 10 }).map(u => ({ ...u, added: u.added / (HOURS / 24) }));
  const useful = list.filter(u => u.added >= 5), most = useful[0]?.added || 1;
  $('upNote').textContent = useful.length ? 'Extra time heard per day if you change one thing.'
    : state.result.visible - state.result.heard < 60 ? 'Nothing needed. You already hear almost every second it is in view.'
    : 'No single change is enough. Try two together.';
  $('upgrades').replaceChildren(...useful.map(u => {
    const li = document.createElement('li'), a = document.createElement('span'), bar = document.createElement('span'), i = document.createElement('i'), t = document.createElement('span');
    a.textContent = u.name; t.textContent = `+${length(u.added)}`; bar.className = 'bar'; i.style.width = `${100 * u.added / most}%`; bar.append(i); li.append(a, bar, t);
    return li;
  }));
}

function choose(i) {
  state.index = i;
  state.pass = runPass(state.result.passes[i], state.orbit, state.setup, 2);
  [...$('passes').tBodies[0].rows].forEach((r, k) => k === i ? r.setAttribute('aria-current', 'true') : r.removeAttribute('aria-current'));
  const p = state.pass;
  $('passTitle').textContent = `${day(p.rise)} ${clock(p.rise)} to ${clock(p.set)}, ${p.heard >= 1 ? `heard for ${length(p.heard)} of ${length(p.duration)}` : 'not heard'}`;
  state.at = p.samples.reduce((a, s, k) => s.elevation > p.samples[a].elevation ? k : a, 0);
  $('cursor').max = p.samples.length - 1;
  drawPass(); moveTo(state.at);
}

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };
const LEFT = 40, RIGHT = 8;
let scale = null;

function ticks(lo, hi, count) {
  const raw = (hi - lo) / count, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(m => m * p).find(s => s >= raw);
  const out = []; for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(+t.toFixed(6)); return out;
}

// Consecutive samples in the same state, sharing their end points so the line has no gaps.
function runs(samples) {
  const out = [];
  samples.forEach((s, i) => {
    const last = out[out.length - 1];
    if (!last || last.heard !== s.heard) { if (last) last.points.push(i); out.push({ heard: s.heard, points: [i] }); } else last.points.push(i);
  });
  return out;
}

function drawPass() {
  const { samples, rise, set } = state.pass;
  const w = $('marginChart').clientWidth || 600, x = t => LEFT + (w - LEFT - RIGHT) * (t - rise) / (set - rise);
  const chart = (el, h, values, lo, hi, count, bottom, unit) => {
    const y = v => 8 + (h - 8 - bottom) * (hi - Math.max(lo, Math.min(hi, v))) / (hi - lo);
    el.setAttribute('viewBox', `0 0 ${w} ${h}`); el.replaceChildren();
    for (const t of ticks(lo, hi, count)) {
      el.append(svg('line', { class: 'grid', x1: LEFT, x2: w - RIGHT, y1: y(t), y2: y(t) }), svg('text', { x: LEFT - 8, y: y(t) + 4, 'text-anchor': 'end' }, plain(t, unit)));
    }
    for (const r of runs(samples)) {
      const pts = r.points.map(i => `${x(samples[i].time).toFixed(1)},${y(values[i]).toFixed(1)}`);
      if (el.id === 'marginChart') {
        const a = x(samples[r.points[0]].time), b = x(samples[r.points.at(-1)].time);
        el.append(svg('path', { class: r.heard ? 'fillOn' : 'fillOff', d: `M${a},${y(0)}L${pts.join('L')}L${b},${y(0)}Z` }));
      }
      el.append(svg('path', { class: r.heard ? 'on' : 'off', d: `M${pts.join('L')}` }));
    }
    el.append(svg('line', { class: 'hair', y1: 8, y2: h - bottom }), svg('circle', { class: 'dot', r: 5 }));
    return y;
  };
  const m = samples.map(s => s.margin), hi = Math.max(6, Math.ceil(Math.max(...m) + 2)), lo = Math.max(-30, Math.min(-6, Math.floor(Math.min(...m) - 1)));
  const k = samples.map(s => s.shift / 1000), top = Math.max(...k.map(Math.abs)) * 1.08 || 1;
  const H = 250, D = 84;
  const ym = chart($('marginChart'), H, m, lo, hi, 5, 24, 0);
  $('marginChart').insertBefore(svg('line', { class: 'zero', x1: LEFT, x2: w - RIGHT, y1: ym(0), y2: ym(0) }), $('marginChart').querySelector('.hair'));
  const minutes = (set - rise) / 60000, every = [1, 2, 5, 10, 30, 60, 120, 360, 720].find(s => minutes / s <= 7) || 1440;
  for (let t = 0; t <= minutes; t += every) $('marginChart').append(svg('text', { x: x(rise + t * 60000), y: H - 6, 'text-anchor': t ? 'middle' : 'start' }, t ? `${t} min` : 'Rises'));
  const yd = chart($('dopplerChart'), D, k, -top, top, 4, 6, top < 2 ? 1 : 0);
  scale = { x, ym, yd, w };
  $('marginChart').setAttribute('aria-label', `Signal margin from rise to set. Best ${signed(state.pass.best)} dB. Heard for ${length(state.pass.heard)} of ${length(state.pass.duration)}.`);
  $('dopplerChart').setAttribute('aria-label', `Doppler shift from ${signed(k[0])} to ${signed(k.at(-1))} kHz.`);

  const sky = $('skyChart'); sky.replaceChildren();
  const at = s => { const r = 100 * (90 - Math.max(0, s.elevation)) / 90, a = s.azimuth * Math.PI / 180; return [r * Math.sin(a), -r * Math.cos(a)]; };
  for (const r of [100, 66.7, 33.3]) sky.append(svg('circle', { class: 'grid', r, fill: 'none' }));
  for (const [t, X, Y] of [['N', 0, -106], ['E', 111, 4], ['S', 0, 117], ['W', -111, 4]]) sky.append(svg('text', { x: X, y: Y, 'text-anchor': 'middle' }, t));
  for (const r of runs(samples)) sky.append(svg('path', { class: r.heard ? 'on' : 'off', d: 'M' + r.points.map(i => at(samples[i]).map(n => n.toFixed(1)).join(',')).join('L') }));
  sky.append(svg('circle', { class: 'dot', r: 5 }));
  sky.setAttribute('aria-label', `Rises in the ${compass(samples[0].azimuth)}, reaches ${Math.round(state.pass.elevation)} degrees, sets in the ${compass(samples.at(-1).azimuth)}.`);
  scale.sky = at;
}

function moveTo(i) {
  if (!state?.pass?.samples) return;
  const s = state.pass.samples[i]; state.at = i;
  const X = scale.x(s.time);
  for (const [id, y] of [['marginChart', scale.ym(s.margin)], ['dopplerChart', scale.yd(s.shift / 1000)]]) {
    const h = $(id).querySelector('.hair'), d = $(id).querySelector('.dot');
    h.setAttribute('x1', X); h.setAttribute('x2', X); d.setAttribute('cx', X); d.setAttribute('cy', y); d.classList.toggle('lit', s.heard);
  }
  const [sx, sy] = scale.sky(s), d = $('skyChart').querySelector('.dot'); d.setAttribute('cx', sx); d.setAttribute('cy', sy); d.classList.toggle('lit', s.heard);
  $('cursor').value = i;
  const verdict = s.heard ? 'heard' : s.offFrequency && s.margin >= 0 ? 'off frequency' : 'too weak';
  $('cursor').setAttribute('aria-valuetext', `${clock(s.time, true)}, margin ${signed(s.margin)} dB, ${verdict}`);
  $('ledgerTitle').textContent = `At ${clock(s.time, true)}: ${verdict}`;
  const rows = [
    ['Satellite power', `${plain(s.eirp)} dBm`],
    [`Spreading over ${Math.round(s.km).toLocaleString()} km`, `\u2212${s.pathLoss.toFixed(1)} dB`],
    ['Polarization mismatch', `\u2212${s.polarization.toFixed(1)} dB`],
    ['Pointing and other losses', `\u2212${s.otherLoss.toFixed(1)} dB`],
    [`Your antenna, ${Math.round(s.elevation)}° up in the ${compass(s.azimuth)}`, `${signed(s.gain)} dBi`],
    ['Signal at the antenna', `${plain(s.received)} dBm`, 1],
    [`Noise in 1 Hz (${Math.round(s.temperature).toLocaleString()} K)`, `${plain(s.noise)} dBm`],
    ['Signal over that noise', `${plain(s.cn0)} dBHz`],
    ['Needed to decode', `${plain(s.need)} dBHz`],
    ['Margin', `${signed(s.margin)} dB`, 1],
    ['Doppler shift', `${signed(s.shift / 1000)} kHz`]
  ];
  $('ledger').tBodies[0].replaceChildren(...rows.map(([a, b, total]) => { const tr = document.createElement('tr'); if (total) tr.className = 'total'; for (const t of [a, b]) { const td = document.createElement('td'); td.textContent = t; tr.append(td); } return tr; }));
}

for (const id of ['marginChart', 'dopplerChart']) {
  $(id).addEventListener('pointermove', e => {
    if (!state?.pass?.samples) return;
    const box = $(id).getBoundingClientRect(), n = state.pass.samples.length;
    const f = ((e.clientX - box.left) * scale.w / box.width - LEFT) / (scale.w - LEFT - RIGHT);
    moveTo(Math.max(0, Math.min(n - 1, Math.round(f * (n - 1)))));
    const s = state.pass.samples[state.at], tip = $('tip');
    tip.hidden = false;
    tip.textContent = id === 'marginChart' ? `${clock(s.time, true)}  ${signed(s.margin)} dB` : `${clock(s.time, true)}  ${signed(s.shift / 1000)} kHz`;
    tip.style.left = `${Math.min(innerWidth - tip.offsetWidth - 8, e.clientX + 14)}px`; tip.style.top = `${e.clientY - 40}px`;
  });
  $(id).addEventListener('pointerleave', () => { $('tip').hidden = true; });
}
$('cursor').addEventListener('input', () => moveTo(+$('cursor').value));

let timer;
const later = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };
$('setup').addEventListener('input', e => {
  if (e.target.id === 'preset') {
    const p = PRESETS[e.target.value], fill = {};
    for (const k of ['mhz', 'watts', 'pol', 'mode', 'sf', 'bw', 'baud']) if (p[k] !== undefined) fill[k] = p[k];
    write(fill);
  }
  showFields(); later();
});
$('setup').addEventListener('submit', e => e.preventDefault());
$('locate').addEventListener('click', () => {
  if (!navigator.geolocation) { $('placeNote').textContent = 'This browser cannot share a location. Type it in instead.'; return; }
  $('placeNote').textContent = 'Asking your browser for its location';
  navigator.geolocation.getCurrentPosition(g => { write({ lat: g.coords.latitude.toFixed(3), lon: g.coords.longitude.toFixed(3) }); $('placeNote').textContent = 'Location set. It stays in this browser.'; refresh(); },
    () => { $('placeNote').textContent = 'No location came back. Type it in instead.'; }, { maximumAge: 600000, timeout: 15000 });
});
new ResizeObserver(() => { if (state?.pass?.samples) { drawPass(); moveTo(state.at); } }).observe($('marginChart').parentElement);
refresh();
