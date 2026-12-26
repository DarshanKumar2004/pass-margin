import { ANTENNAS, PLACES, MODE_NAMES, readOrbit, plannedOrbit, plan, runPass, upgrades, look, budget } from './src/index.js';
import { readPlace, readCities, searchCities } from './src/places.js';
import { passEvent } from './src/calendar.js';
import { receive } from './handoff.js';

const $ = id => document.getElementById(id);
const HOURS = 48;
const KEY = 'pass-margin';
const LISTED = await fetch('satellites.json').then(r => r.json()).then(d => d.signals).catch(() => []);

// Powers are estimates. The catalog number is what CelesTrak knows the satellite by.
const PRESETS = {
  planned: { name: 'A CubeSat you are planning', short: 'your CubeSat', mhz: 437, watts: 1, pol: 'linear', mode: 'gfsk', baud: 9600 },
  ...Object.fromEntries(LISTED.map(s => [s.id, { pol: 'linear', ...s }])),
  catalog: { name: 'Find another satellite' },
  paste: { name: 'Paste an orbit' }
};
const FIELDS = ['preset', 'altitude', 'inclination', 'findText', 'norad', 'orbitText', 'mhz', 'watts', 'mode', 'sf', 'bw', 'baud', 'pol',
  'placeName', 'lat', 'lon', 'antenna', 'place', 'cable', 'nf', 'mask', 'preamp', 'doppler'];
const START = { preset: 'planned', altitude: 500, inclination: 97.4, findText: '', norad: '', orbitText: '', mhz: 437, watts: 1, mode: 'gfsk', sf: 10, bw: 125000, baud: 9600, pol: 'linear',
  placeName: 'Lafayette, Louisiana', lat: 30.2241, lon: -92.0198, antenna: 'yagi3', place: 'residential', cable: 2, nf: 6, mask: 0, preamp: false, doppler: true };

const options = (el, list) => el.replaceChildren(...list.map(([v, t]) => new Option(t, v)));
options($('preset'), Object.entries(PRESETS).map(([k, p]) => [k, p.name]));
options($('mode'), Object.entries(MODE_NAMES));
options($('sf'), [5, 6, 7, 8, 9, 10, 11, 12].map(n => [n, `SF${n}`]));
options($('antenna'), Object.entries(ANTENNAS).map(([k, a]) => [k, a.name]));
options($('place'), Object.entries(PLACES).map(([k, p]) => [k, p.name]));

const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } } };
const read = () => Object.fromEntries(FIELDS.map(f => [f, $(f).type === 'checkbox' ? $(f).checked : $(f).value]));
const write = v => { for (const f of FIELDS) if (v[f] !== undefined) { if ($(f).type === 'checkbox') $(f).checked = v[f]; else $(f).value = v[f]; } };
const saved = store.get(KEY);
const OLD = { issVoice: 'iss-voice', issPacket: 'iss-packet', so50: 'so-50', meteor: 'meteor-m2-4' };
if (saved && OLD[saved.preset]) { saved.preset = OLD[saved.preset]; saved.mhz = PRESETS[saved.preset]?.mhz ?? saved.mhz; }
if (saved && !PRESETS[saved.preset]) saved.preset = 'planned';
write({ ...START, ...(saved && { placeName: '' }), ...saved });
$('radio').open = matchMedia('(min-width: 801px)').matches;

let state = null; // { orbit, setup, result, index, pass, at }
let orbitJob = 0;

const pad = n => String(Math.round(n)).padStart(2, '0');
const length = s => { s = Math.round(s); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${pad(s % 60)} s` : `${Math.floor(s / 3600)} h ${pad(Math.floor(s / 60) % 60)} min`; };
const clock = (t, seconds) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(seconds && { second: '2-digit' }) });
const day = t => new Date(t).toLocaleDateString([], { weekday: 'short' });
const signed = (n, d = 1) => (+n.toFixed(d) < 0 ? '\u2212' : '+') + Math.abs(n).toFixed(d);
const plain = (n, d = 1) => (+n.toFixed(d) < 0 ? '\u2212' : '') + Math.abs(n).toFixed(d);
const compass = a => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(a / 45) % 8];

function showFields() {
  const p = $('preset').value, m = $('mode').value;
  document.querySelectorAll('[data-for]').forEach(e => { e.hidden = e.dataset.for !== p; });
  $('radiosBox').hidden = p !== 'catalog' || $('radios').options.length < 2;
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
// Orbits that ship with the page, for when CelesTrak refuses or cannot be reached. It refuses a second download from one network within 2 hours.
let shipped;
const spare = async norad => {
  shipped ||= fetch('orbits.csv').then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(t => t.trim().split(/\r?\n/)).catch(() => []);
  const [head, ...rows] = await shipped, id = head?.split(',').indexOf('NORAD_CAT_ID'), row = rows.find(r => +r.split(',')[id] === norad);
  if (row) return { text: `${head}\n${row}` };
  // the longer list that the pages about recordings use
  const lines = await fetch('active.tle').then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(x => x.split(/\r?\n/)).catch(() => []);
  const at = lines.findIndex(l => l.startsWith('1 ') && +l.slice(2, 7) === norad);
  return at > 0 ? { text: lines.slice(at - 1, at + 2).join('\n') } : null;
};
async function orbitFor(v) {
  if (v.preset === 'planned') return plannedOrbit({ altitude: +v.altitude, inclination: +v.inclination, epoch: new Date(Math.floor(Date.now() / 86400000) * 86400000) });
  if (v.preset === 'paste') {
    if (!v.orbitText.trim()) throw new Error('Paste the orbit of the satellite you want to hear.');
    return readOrbit(v.orbitText);
  }
  const norad = PRESETS[v.preset].norad || +v.norad;
  if (!norad) throw new Error('Search for a satellite by name, such as CAPE-1, or by its catalog number.');
  const key = `${KEY}-orbit-${norad}`, kept = store.get(key);
  if (kept && Date.now() - kept.at < CACHE_HOURS * 3600000) return readOrbit(kept.text);
  const old = kept || await spare(norad);
  try {
    if (old && Date.now() < (store.get(`${KEY}-ask-after`) || 0)) throw new Error('CelesTrak refused a moment ago');
    const res = await fetch(`https://celestrak.org/NORAD/elements/gp.php?CATNR=${norad}&FORMAT=csv`);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const text = await res.text();
    const orbit = readOrbit(text);
    store.set(key, { at: Date.now(), text });
    return orbit;
  } catch (e) {
    if (old) return Object.assign(readOrbit(old.text), { stale: true });
    throw new Error('CelesTrak did not send this orbit. Try again later, or choose “Paste an orbit” and use one from another source.', { cause: e });
  }
}

async function refresh() {
  showFields();
  showPlace();
  if (!$('setup').checkValidity()) {
    if ($('radio').querySelector(':invalid')) $('radio').open = true; fail('Check the highlighted settings', 'One of the values is missing or out of range.'); return; }
  const v = read(), job = ++orbitJob;
  store.set(KEY, { ...v, guessed });
  let orbit;
  try { orbit = await orbitFor(v); } catch (e) { if (job === orbitJob) { $('orbitNote').textContent = ''; fail('No orbit to work with yet', e.message); } return; }
  if (job !== orbitJob) return;
  const age = (Date.now() - orbit.epoch) / 86400000;
  $('orbitNote').textContent = orbit.planned ? 'A circular orbit. The pass lengths are realistic, but the clock times are made up.'
    : `${orbit.name}, orbit from ${orbit.epoch.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}.` + (age > 14 ? ' That is too old for accurate pass times.' : '')
    + (v.preset === 'catalog' ? ($('radios').options.length ? ' Its power is a guess. Change it under Radio and antennas.' : ' No signal is listed for it, so set its frequency and transmission under Radio and antennas.') : '');
  const setup = setupFrom(v), start = Date.now();
  hearNext(v);
  let result;
  try { result = plan(orbit, setup, { start, hours: HOURS }); } catch { fail('This orbit could not be run', 'It may be too old, or the satellite may have come down.'); return; }
  let keep = state && state.orbit.name === orbit.name ? result.passes.findIndex(p => Math.abs(p.peak - state.pass.peak) < 60000) : -1;
  state = { v, orbit, setup, result, start, index: 0, followed: state?.followed ?? true };
  $('passView').hidden = !result.passes.length;
  if (wanted) { const i = result.passes.findIndex(p => Math.abs(p.peak - wanted) < 60000); if (i >= 0) keep = i; wanted = 0; }
  drawAnswer(); drawList(); drawUpgrades();
  if (result.passes.length) {
    const first = result.passes.findIndex(p => p.heard >= 1);
    choose(keep >= 0 ? keep : Math.max(0, first));
  } else state.pass = { peak: 0 };
  tick();
}

function fail(title, text) {
  $('headline').textContent = title; $('sub').textContent = text; $('passView').hidden = true;
  $('passes').tBodies[0].replaceChildren(); $('upgrades').replaceChildren(); $('upNote').textContent = ''; state = null; $('live').hidden = true;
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
    : `You will hear ${name.replaceAll('-', '\u2011')} for ${length(result.heard / days).replaceAll(' ', '\u00a0')} a day`;
  const best = Math.max(...result.passes.map(p => p.best));
  const blockedByDoppler = !setup.station.tracksDoppler && result.passes.some(p => p.samples.some(s => s.offFrequency && s.margin >= 0));
  $('sub').textContent = (result.heard < 1 && best < 0 ? `The signal is ${plain(-best)} dB too weak at its best moment. ` : `It is in view for ${length(result.visible / days)} a day, and ${heard} of ${n} passes can be decoded at some point. `)
    + (blockedByDoppler ? 'Doppler moves the signal outside what the radio can follow for part of the time.' : '')
    + (orbit.stale ? ' CelesTrak could not be reached, so this uses an older orbit.' : '');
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
    tr.addEventListener('click', () => { state.followed = true; choose(i); tick(); $('passView').scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); });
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
  const cal = $('calendar'); cal.hidden = Boolean(state.orbit.planned) || p.cutStart;
  if (!cal.hidden) {
    const top = p.samples[state.at], title = `${shortName().replace(/^the /, '')} pass, ${Math.round(p.elevation)}° ${compass(top.azimuth)}`;
    const text = `Rises in the ${compass(p.samples[0].azimuth)}, highest at ${clock(p.peak)} (${Math.round(p.elevation)}° up in the ${compass(top.azimuth)}), sets in the ${compass(p.samples.at(-1).azimuth)}.\n`
      + `${p.heard >= 1 ? `Expected to be heard for ${length(p.heard)}` : 'Not expected to be heard'}, best margin ${signed(p.best)} dB.\nDownlink ${state.v.mhz} MHz.`;
    if (cal.href) URL.revokeObjectURL(cal.href);
    cal.href = URL.createObjectURL(new Blob([passEvent({ rise: p.rise, set: p.set, title, text })], { type: 'text/calendar' }));
    cal.download = 'pass.ics';
  }
}

// What is happening right now, once a second. Planned orbits have made-up times, so they have no "now".
const until = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 3600 ? length(s) : `${Math.floor(s / 3600)} h ${pad(Math.floor(s / 60) % 60)} min`; };
function tick() {
  const line = $('live');
  if (!state || state.orbit.planned || !state.result.passes.length) { line.hidden = true; $('follow').hidden = true; return; }
  const now = Date.now(), { passes } = state.result;
  const i = passes.findIndex(p => p.rise <= now && now < p.set);
  const bold = t => { const b = document.createElement('strong'); b.textContent = t; return b; };
  line.hidden = false;
  if (i >= 0) {
    const at = look(state.orbit, state.setup.station, now), shift = at.doppler * state.setup.satellite.hz;
    const b = budget({ km: at.km, elevation: Math.max(0, at.elevation), shift }, state.setup);
    line.replaceChildren(bold(`Up now. Point ${Math.round(at.azimuth) % 360}° (${compass(at.azimuth)}), ${Math.max(0, Math.round(at.elevation))}° up.`),
      ` ${b.heard ? 'You should hear it' : b.margin >= 0 ? 'Doppler has moved it off frequency' : `Too weak by ${plain(-b.margin)} dB`}. Sets in ${until(passes[i].set - now)}.`);
    if (state.index === i && state.followed) {
      const n = state.pass.samples.length - 1;
      moveTo(Math.max(0, Math.min(n, Math.round(n * (now - state.pass.rise) / (state.pass.set - state.pass.rise)))));
    }
  } else {
    const next = passes.find(p => p.rise > now && p.heard >= 1) || passes.find(p => p.rise > now);
    if (!next) { if (!document.hidden && now - state.start > 60000) refresh(); return; }
    line.replaceChildren(bold(`Next ${next.heard >= 1 ? 'pass you can hear' : 'pass'} rises in ${until(next.rise - now)}`), `, in the ${compass(next.samples[0].azimuth)}.`);
  }
  $('follow').hidden = i < 0 || (state.index === i && state.followed);
  if (!document.hidden && now - state.start > 3600000) refresh();
}
setInterval(tick, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
$('follow').addEventListener('click', () => { const now = Date.now(), i = state.result.passes.findIndex(p => p.rise <= now && now < p.set); if (i < 0) return; state.followed = true; if (i !== state.index) choose(i); tick(); });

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
    state.followed = false;
    moveTo(Math.max(0, Math.min(n - 1, Math.round(f * (n - 1)))));
    const s = state.pass.samples[state.at], tip = $('tip');
    tip.hidden = false;
    tip.textContent = id === 'marginChart' ? `${clock(s.time, true)}  ${signed(s.margin)} dB` : `${clock(s.time, true)}  ${signed(s.shift / 1000)} kHz`;
    tip.style.left = `${Math.min(innerWidth - tip.offsetWidth - 8, e.clientX + 14)}px`; tip.style.top = `${e.clientY - 40}px`;
  });
  $(id).addEventListener('pointerleave', () => { $('tip').hidden = true; });
}
$('cursor').addEventListener('input', () => { if (!state) return; state.followed = false; moveTo(+$('cursor').value); });

// ---- Everything worth hearing in the next day, across the listed signals. ----
let wanted = 0, heardKey = '', nextRows = [], showAll = false;
async function listedOrbits() {
  const fresh = n => { const k = store.get(`${KEY}-orbit-${n}`); return k && Date.now() - k.at < CACHE_HOURS * 3600000 ? k : null; };
  const need = () => [...new Set(LISTED.map(s => s.norad))].filter(n => !fresh(n));
  if (need().length > 1) { // most of them come in one file
    const res = await fetch('https://celestrak.org/NORAD/elements/gp.php?GROUP=amateur&FORMAT=csv');
    if (!res.ok) throw new Error(res.status);
    const [head, ...rows] = (await res.text()).trim().split(/\r?\n/), id = head.split(',').indexOf('NORAD_CAT_ID'), wantedIds = new Set(need());
    for (const row of rows) { const n = +row.split(',')[id]; if (wantedIds.has(n)) store.set(`${KEY}-orbit-${n}`, { at: Date.now(), text: `${head}\n${row}` }); }
  }
  for (const n of need()) {
    const res = await fetch(`https://celestrak.org/NORAD/elements/gp.php?CATNR=${n}&FORMAT=csv`);
    if (!res.ok) throw new Error(res.status);
    const text = await res.text();
    if (text.includes('MEAN_MOTION')) store.set(`${KEY}-orbit-${n}`, { at: Date.now(), text });
  }
}
async function hearNext(v) {
  const key = JSON.stringify(['lat', 'lon', 'antenna', 'place', 'cable', 'nf', 'mask', 'preamp', 'doppler'].map(k => v[k]).concat(Math.floor(Date.now() / 600000)));
  if (key === heardKey) return;
  heardKey = key;
  if (Date.now() > (store.get(`${KEY}-ask-after`) || 0)) { // after an error, leave CelesTrak alone for 2 hours and use what is saved
    await listedOrbits().catch(() => store.set(`${KEY}-ask-after`, Date.now() + 2 * 3600000));
  }
  if (key !== heardKey) return;
  const start = Date.now(), done = new Set(), rows = [];
  for (const s of LISTED) {
    const kept = store.get(`${KEY}-orbit-${s.norad}`) || await spare(s.norad);
    if (!kept || done.has(s.norad)) continue;
    done.add(s.norad);
    try {
      const { satellite, station } = setupFrom({ ...v, pol: 'linear', baud: 0, ...s });
      for (const p of plan(readOrbit(kept.text), { satellite, station }, { start, hours: 24, step: 10 }).passes) if (p.heard >= 30) rows.push({ s, p });
    } catch { /* one bad orbit should not hide the others */ }
    await new Promise(r => setTimeout(r)); // let the page draw
    if (key !== heardKey) return;
  }
  nextRows = rows.sort((a, b) => a.p.rise - b.p.rise);
  drawNext();
}
function drawNext() {
  $('next').hidden = !nextRows.length;
  $('nextMore').hidden = showAll || nextRows.length <= 5;
  $('nextList').replaceChildren(...nextRows.slice(0, showAll ? 99 : 5).map(({ s, p }) => {
    const li = document.createElement('li'), b = document.createElement('button'), part = (tag, t) => { const e = document.createElement(tag); e.textContent = t; b.append(e); };
    b.type = 'button';
    part('span', p.cutStart ? 'Up now' : `${day(p.rise)} ${clock(p.rise)}`); part('strong', s.name);
    part('small', `${Math.round(p.elevation)}° up, heard for ${length(p.heard)}`);
    b.addEventListener('click', () => { pick(s.id); wanted = p.peak; refresh().then(() => $('headline').scrollIntoView({ block: 'nearest' })); });
    li.append(b); return li;
  }));
}
$('nextMore').addEventListener('click', () => { showAll = true; drawNext(); });

function pick(id) {
  const p = PRESETS[id], fill = { preset: id };
  for (const k of ['mhz', 'watts', 'pol', 'mode', 'sf', 'bw', 'baud']) if (p[k] !== undefined) fill[k] = p[k];
  write(fill); showFields();
}

// ---- The signals SatNOGS lists for a satellite found by search. ----
let radioData;
async function listRadios(choose, heardOn) {
  radioData ||= fetch('radios.json').then(r => r.json()).then(d => d.signals).catch(() => { radioData = null; return {}; });
  const rows = (await radioData)[$('norad').value] || [], v = read();
  options($('radios'), rows.map(([mhz, , , text], i) => [i, `${text}, ${mhz} MHz`]));
  const at = rows.findIndex(([mhz, mode]) => mhz === +v.mhz && mode === v.mode);
  const listed = LISTED.find(s => s.norad === +$('norad').value);
  const near = heardOn ? rows.findIndex(([mhz]) => Math.abs(mhz - heardOn) < 0.02) : -1; // the one a recording was made of
  if (heardOn) {
    if (listed) { const { watts, pol = 'linear' } = listed; write({ watts, pol }); }
    $('radios').value = near; if (near >= 0) useRadio(rows[near]);
  } else if (choose && listed) { // its power is known better than a guess
    const { watts, pol = 'linear', mhz, mode, baud = v.baud } = listed; write({ watts, pol, mhz, mode, baud });
    const same = rows.findIndex(r => r[0] === mhz && r[1] === mode); $('radios').value = same;
  } else if (choose && rows.length) { write({ watts: 0.5, pol: 'linear' }); useRadio(rows[0]); } else if (at >= 0) $('radios').value = at;
  $('radios').onchange = () => { useRadio(rows[+$('radios').value]); refresh(); };
  showFields();
}
const useRadio = ([mhz, mode, baud]) => { write({ mhz, mode, ...(baud && { baud }) }); showFields(); };

let timer;
const later = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };
$('setup').addEventListener('input', e => {
  if (['where', 'findText', 'radios'].includes(e.target.id)) return;
  if (e.target.id === 'preset') pick(e.target.value);
  showFields(); later();
});
$('setup').addEventListener('submit', e => e.preventDefault());

// ---- Place ----
function showPlace(text) {
  const lat = +$('lat').value, lon = +$('lon').value, name = $('placeName').value;
  $('placeNote').textContent = text || (guessed && `Guessing ${name} from your time zone. Use your location for exact times.`) || `Using ${name ? `${name} (${plain(lat, 2)}, ${plain(lon, 2)})` : `${plain(lat, 3)}, ${plain(lon, 3)}`}. It stays in this browser.`;
}
let guessed = saved?.guessed || false;
function usePlace({ name, lat, lon }) {
  guessed = false;
  write({ placeName: name, lat: lat.toFixed(3), lon: lon.toFixed(3) });
  $('cities').replaceChildren(); $('where').value = '';
  refresh();
}
let cityList;
const cities = () => cityList ||= fetch('cities.txt').then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(readCities).catch(e => { cityList = null; throw e; });
const cityName = c => [c.name, c.country === 'United States' ? c.region : c.country].filter(Boolean).join(', ');
async function suggest() {
  const text = $('where').value, exact = readPlace(text);
  let hits = [];
  if (exact) hits = [{ ...exact, label: exact.name || `${plain(exact.lat, 3)}, ${plain(exact.lon, 3)}` }];
  else if (text.trim().length > 1) {
    try { hits = searchCities(await cities(), text).map(c => ({ name: cityName(c), label: cityName(c), sub: c.country === 'United States' ? '' : c.region, lat: c.lat, lon: c.lon })); }
    catch { showPlace('The city list did not load. Type a grid square or coordinates instead.'); return []; }
    if ($('where').value !== text) return [];
  }
  $('cities').replaceChildren(...hits.map(h => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.append(h.label); if (h.sub) { const sm = document.createElement('small'); sm.textContent = ` ${h.sub}`; b.append(sm); }
    b.addEventListener('click', () => usePlace(h)); li.append(b); return li;
  }));
  if (!hits.length && text.trim().length > 2) showPlace('No match. Try a larger city nearby, a grid square, or latitude and longitude.'); else showPlace();
  return hits;
}
$('where').addEventListener('input', suggest);
$('where').addEventListener('keydown', async e => { if (e.key === 'Enter') { e.preventDefault(); const [first] = await suggest(); if (first) usePlace(first); } });

const appleHelp = /iPhone|iPad/.test(navigator.userAgent) ? ' On this device, open Settings, Privacy & Security, Location Services, and allow your browser. If this page is open inside another app, open it in Safari.' : '';
$('locate').addEventListener('click', () => {
  const button = $('locate');
  if (button.hasAttribute('aria-busy')) return;
  const typed = ' You can type a city above instead.';
  if (!navigator.geolocation) { showPlace(`This browser cannot share a location.${typed}`); return; }
  let done = false;
  const end = text => { if (done) return false; done = true; clearTimeout(watch); button.removeAttribute('aria-busy'); button.textContent = 'Use my location'; if (text) showPlace(text); return true; };
  button.setAttribute('aria-busy', 'true'); button.textContent = 'Finding you';
  // Some in-app browsers never answer at all, so do not wait forever.
  const watch = setTimeout(() => end(`Your browser did not answer.${appleHelp}${typed}`), 20000);
  navigator.geolocation.getCurrentPosition(
    g => { if (end()) usePlace({ name: 'your location', lat: g.coords.latitude, lon: g.coords.longitude }); },
    e => end(e.code === 1 ? `Your browser blocked the location.${appleHelp}${typed}` : `Your device could not work out where it is.${typed}`),
    { maximumAge: 600000, timeout: 15000 });
});

// ---- Satellite search. One request per press, as CelesTrak asks. ----
async function find() {
  const text = $('findText').value.trim(), list = $('found'), button = $('find');
  if (button.hasAttribute('aria-busy')) return;
  const number = /^\d+$/.test(text);
  if (!number && text.length < 3) { $('orbitNote').textContent = 'Type at least three letters, or a catalog number.'; return; }
  button.setAttribute('aria-busy', 'true'); $('orbitNote').textContent = 'Searching CelesTrak'; list.replaceChildren();
  const key = `${KEY}-find-${text.toLowerCase()}`;
  try {
    let kept = store.get(key);
    if (!kept || Date.now() - kept.at > CACHE_HOURS * 3600000) {
      const res = await fetch(`https://celestrak.org/NORAD/elements/gp.php?${number ? 'CATNR' : 'NAME'}=${encodeURIComponent(text)}&FORMAT=csv`);
      if (!res.ok) throw new Error(res.status);
      const lines = (await res.text()).trim().split(/\r?\n/);
      kept = { at: Date.now(), head: lines[0], rows: lines[0].includes('MEAN_MOTION') ? lines.slice(1, 21) : [], more: Math.max(0, lines.length - 21) };
      store.set(key, kept);
    }
    const col = kept.head.split(','), id = col.indexOf('NORAD_CAT_ID'), named = col.indexOf('OBJECT_NAME');
    if (!kept.rows.length) { $('orbitNote').textContent = `Nothing in orbit matches “${text}”. Check the spelling, or it may have come down.`; return; }
    const take = row => {
      const f = row.split(',');
      store.set(`${KEY}-orbit-${+f[id]}`, { at: kept.at, text: `${kept.head}\n${row}` });
      $('norad').value = +f[id]; $('findText').value = f[named]; list.replaceChildren(); listRadios(true).then(refresh);
    };
    if (kept.rows.length === 1) { take(kept.rows[0]); return; }
    $('orbitNote').textContent = kept.more ? `The first ${kept.rows.length} matches. Type more of the name to narrow it down.` : `${kept.rows.length} matches. Choose one.`;
    list.replaceChildren(...kept.rows.map(row => {
      const f = row.split(','), li = document.createElement('li'), b = document.createElement('button'), sm = document.createElement('small');
      b.type = 'button'; sm.textContent = ` ${f[id]}`; b.append(f[named], sm); b.addEventListener('click', () => take(row)); li.append(b); return li;
    }));
  } catch { $('orbitNote').textContent = 'CelesTrak did not answer. Try again later, or paste an orbit.'; } finally { button.removeAttribute('aria-busy'); }
}
$('find').addEventListener('click', find);
$('findText').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); find(); } });

new ResizeObserver(() => { if (state?.pass?.samples) { drawPass(); moveTo(state.at); } }).observe($('marginChart').parentElement);

// ---- First visit: nothing to type. Guess the area from the time zone, and open on the next thing to hear. ----
const handed = await receive('./');
if (handed) { // a satellite from one of the pages about recordings, with its corrected orbit if there is one
  write({ preset: handed.tle ? 'paste' : 'catalog', findText: handed.name || '', norad: handed.norad || '', orbitText: handed.tle || '', mhz: handed.mhz, watts: 0.5, pol: 'linear' });
  if (handed.place) { write({ placeName: handed.place.name || '', lat: handed.place.lat, lon: handed.place.lon }); guessed = false; }
  await listRadios(true, handed.mhz);
}
if (!saved && !handed && !location.search) {
  const zone = (Intl.DateTimeFormat().resolvedOptions().timeZone || '').split('/').pop().replaceAll('_', ' ');
  const city = await cities().then(list => searchCities(list, zone)[0]).catch(() => null);
  if (city && city.name === zone) { write({ placeName: cityName(city), lat: city.lat, lon: city.lon }); guessed = true; }
}
if (!handed && $('preset').value === 'catalog' && $('norad').value) await listRadios(false);
const allowed = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
if (allowed?.state === 'granted' && !saved && !handed) {
  const here = await new Promise(done => { setTimeout(done, 6000); navigator.geolocation.getCurrentPosition(done, () => done(), { maximumAge: 600000, timeout: 5000 }); });
  if (here) { write({ placeName: 'your location', lat: here.coords.latitude.toFixed(3), lon: here.coords.longitude.toFixed(3) }); guessed = false; }
}
if (!saved && !handed) {
  await hearNext(read());
  if (nextRows.length) { pick(nextRows[0].s.id); wanted = nextRows[0].p.peak; }
}
refresh();
