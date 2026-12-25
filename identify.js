import { readPlace, readCities, searchCities } from './src/places.js';

const $ = id => document.getElementById(id);
const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full, or a private window */ } } };
const HOUR = 3600000;
let place = null, file = null, example = false, worker = null, result = null, orbitText = null;

// ---- place: the one saved by Pass margin, if there is one
const other = store.get('pass-margin'), kept = store.get('pass-margin-place') || (other?.guessed === false && other); // not one guessed from the time zone
if (kept && Number.isFinite(+kept.lat) && kept.lat !== '' && kept.lat != null) place = { lat: +kept.lat, lon: +kept.lon, height: 0, name: kept.placeName || kept.name || '' };
const showPlace = () => { $('placeNote').textContent = place ? `Using ${place.name ? `${place.name}, ` : ''}${place.lat.toFixed(2)}, ${place.lon.toFixed(2)}.${/^grid square \w{4}$/.test(place.name) ? ' A four-character square is up to 200 km across, so use six characters if you can.' : ''}` : 'Within 50 km is close enough.'; };
showPlace();
let cityList;
const cities = () => cityList ||= fetch('cities.txt').then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(readCities).catch(e => { cityList = null; throw e; });
function usePlace(p) {
  place = { lat: p.lat, lon: p.lon, height: 0, name: p.name || '' }; store.set('pass-margin-place', place);
  $('cities').replaceChildren(); $('where').value = ''; showPlace();
  if (file || example) run();
}
let typing = 0;
async function suggest(choose) {
  const text = $('where').value.trim(), job = ++typing;
  const exact = text && readPlace(text);
  if (exact) { if (choose) usePlace(exact); else $('cities').replaceChildren(); return; }
  if (text.length < 2) { $('cities').replaceChildren(); return; }
  let found;
  try { found = searchCities(await cities(), text); } catch { $('placeNote').textContent = 'The city list did not load. Type coordinates or a grid square.'; return; }
  if (job !== typing) return;
  if (choose && found[0]) return usePlace(found[0]);
  if (choose) $('placeNote').textContent = 'No city by that name. Try a bigger one nearby, or a grid square.';
  $('cities').replaceChildren(...found.slice(0, 5).map(c => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = c.name; b.onclick = () => usePlace(c); li.append(b); return li;
  }));
}
$('where').addEventListener('input', () => suggest(false));
$('where').addEventListener('change', () => suggest(true));
$('where').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); suggest(true); } });

// ---- orbits: CelesTrak at most every 6 hours, else the file that ships with the page
const useful = text => { // internet satellites are most of the list and never heard below 3 GHz
  const [head, ...rows] = text.trim().split(/\r?\n/);
  return [head, ...rows.filter(r => !/^"?(STARLINK|ONEWEB|KUIPER|QIANFAN|HULIANWANG)/i.test(r))].join('\n');
};
const shipped = () => fetch('active.tle').then(r => { if (!r.ok) throw new Error('The orbits did not load. Check your connection and try again.'); return r.text(); });
async function orbits() {
  if (orbitText) return orbitText;
  const old = store.get('pass-margin-active');
  if (old && Date.now() - old.at < 6 * HOUR) return old.text;
  if (Date.now() > (store.get('pass-margin-ask-after') || 0)) {
    try {
      const res = await fetch('https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=csv', { signal: AbortSignal.timeout(25000) });
      const text = await res.text();
      if (!res.ok || !text.includes('MEAN_MOTION')) throw new Error(res.status);
      const small = useful(text); store.set('pass-margin-active', { at: Date.now(), text: small });
      return small;
    } catch { store.set('pass-margin-ask-after', Date.now() + 2 * HOUR); }
  }
  return old?.text || shipped();
}

// ---- running
const say = (title, text) => { $('headline').textContent = title; $('sub').textContent = text; };
async function run() {
  if (!place) { say('Where was it recorded?', 'Give a city, a grid square or coordinates. The same satellite drifts differently for each place.'); $('where').focus(); return; }
  worker?.terminate(); worker = new Worker('identify-worker.js', { type: 'module' });
  const mine = worker;
  $('found').hidden = $('list').hidden = true; $('bar').hidden = false; $('bar').value = 0;
  say('Listening', 'Loading orbits');
  if (matchMedia('(max-width: 800px)').matches) $('headline').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  const given = {};
  if ($('start').value) given.start = Date.parse(`${$('start').value}Z`);
  if ($('mhz').value) given.hz = $('mhz').value * 1e6;
  if ($('rate').value) given.rate = +$('rate').value;
  mine.onerror = () => { if (mine === worker) { $('bar').hidden = true; say('This did not run', 'The browser stopped it. A smaller file, or a current version of your browser, may work.'); } };
  mine.onmessage = ({ data }) => {
    if (mine !== worker) return;
    if (data.stage) { $('bar').value = data.done; $('sub').textContent = data.stage; return; }
    $('bar').hidden = true;
    if (data.error) { say('No answer yet', data.error); if (/days away/.test(data.error)) $('old').open = true; return; }
    if (data.need) return ask(data.need);
    result = data; show();
  };
  let text;
  try { text = await orbits(); } catch (e) { $('bar').hidden = true; say('No answer yet', e.message); return; }
  if (mine !== worker) return;
  const zones = [...new Set([0, -new Date().getTimezoneOffset() / 60, -new Date(file?.lastModified || Date.now()).getTimezoneOffset() / 60])];
  mine.postMessage({ file: example ? null : file, name: file?.name, given: example ? {} : given, place, orbits: text, zones, example });
}
function ask(need) {
  $('missing').hidden = false;
  document.querySelectorAll('[data-need]').forEach(e => { e.hidden = !need.includes(e.dataset.need); });
  const words = { start: 'when it began', hz: 'what the radio was tuned to', rate: 'its sample rate' }, list = need.map(n => words[n]);
  say(need.length > 1 ? 'A few things are missing' : 'One thing is missing', `The file does not say ${list.length > 1 ? `${list.slice(0, -1).join(', ')} or ${list.at(-1)}` : list[0]}. Fill that in and it can go on.`);
  document.querySelector('[data-need]:not([hidden]) input').focus();
}
const take = f => { if (!f) return; file = f; example = false; $('missing').hidden = true; for (const id of ['start', 'mhz', 'rate']) $(id).value = ''; run(); };
$('file').addEventListener('change', e => { take(e.target.files[0]); e.target.value = ''; });
$('example').addEventListener('click', () => { example = true; file = null; $('missing').hidden = true; run(); });
$('setup').addEventListener('submit', e => { e.preventDefault(); if (file) run(); });
$('orbitFile').addEventListener('change', async e => { orbitText = e.target.files[0] ? await e.target.files[0].text() : null; if (file) run(); });
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, e => {
  e.preventDefault(); $('drop').classList.toggle('over', type === 'dragover');
  if (type === 'drop') take(e.dataTransfer.files[0]);
});

// ---- the answer
const mhz = hz => (hz / 1e6).toFixed(4);
const khz = hz => `${hz < 0 ? '\u2212' : '+'}${Math.abs(hz / 1000).toFixed(1)} kHz`;
const clock = t => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
function show() {
  const { verdict, matches, tried, about, made, start } = result, best = matches[Math.max(0, result.bestAt)];
  const alike = result.rivals;
  const title = { clear: () => `That was ${best.name}`, close: () => result.likely ? `Probably ${best.name}` : `${best.name}, or one that flies like it`, weak: () => 'No satellite fits well enough', none: () => 'No satellite in this one' }[verdict]();
  const listed = m => m.listed && Math.abs(m.listed[0] * 1e6 - m.hz) < 20000;
  const text = {
    clear: () => `It transmits on ${mhz(best.hz)} MHz${listed(best) ? `, which SatNOGS lists as ${best.listed[3] || best.listed[1]}` : '. SatNOGS lists no signal of its at that frequency'}. ${tried} satellites were above you, and none of the others fits as well.`,
    close: () => result.likely ? `${alike} satellites fit almost equally well, but SatNOGS lists only this one near ${mhz(best.hz)} MHz, as ${best.listed[3] || best.listed[1]}.` : `${alike} of the ${tried} satellites above you fit almost equally well. A longer recording, or one from another place, would tell them apart.`,
    weak: () => `Something in it moves, but it does not keep to any satellite’s path. It may be from the ground, or from a satellite with no public orbit. Check the place and the start time too: 100 km or 20 seconds out is enough to spoil the match.`,
    none: () => `Nothing in it drifts the way a satellite does. ${tried} satellites were above you. If your radio corrected for Doppler, record again with that turned off.`
  }[verdict]();
  const age = best ? Math.abs(best.epoch - start) / 86400000 : 0;
  say(title, text + (made ? ` This recording was made up in your browser, from the pass of ${made} at ${clock(start)}.` : '') + (age > 4 && verdict !== 'none' ? ` The orbit is ${Math.round(age)} days away from the recording, so it is less sure.` : ''));
  $('found').hidden = false;
  $('caption').textContent = `Frequency against time. Tuned to ${mhz(about.hz)} MHz.`;
  $('from').textContent = clock(start); $('to').textContent = `${Math.floor(about.seconds / 60)} min ${Math.round(about.seconds % 60)} s later`;
  $('list').hidden = !matches.length;
  result.bestAt = Math.min(result.bestAt, matches.length - 1);
  $('listTitle').textContent = verdict === 'weak' ? 'The nearest ones' : 'How well each one fits';
  if (verdict === 'weak') matches.sort((a, b) => b.score - a.score);
  $('matches').replaceChildren(...matches.map((m, i) => {
    const li = document.createElement('li'), b = document.createElement('button'), n = document.createElement('span'), bar = document.createElement('span'), fill = document.createElement('i'), share = document.createElement('span'), s = document.createElement('small');
    b.type = 'button'; n.textContent = m.name; bar.className = 'bar'; fill.style.width = `${m.score * 100}%`; bar.append(fill); share.className = 'share'; share.textContent = `${Math.round(m.score * 100)}%`;
    s.textContent = `Catalog number ${m.norad}, highest at ${Math.round(m.elevation)}°` + (Math.abs(m.late) >= 1 ? `, if it was ${Math.round(Math.abs(m.late))} s ${m.late > 0 ? 'late' : 'early'}` : '');
    b.append(n, bar, share, s); b.onclick = () => trace(i); li.append(b); return li;
  }));
  paint(); if (matches.length) trace(verdict === 'weak' ? 0 : result.bestAt); else $('lines').replaceChildren();
}
let view = null; // the slice of frequencies on show
function paint() {
  const { picture: p, matches } = result, best = matches[Math.max(0, result.bestAt)], canvas = $('fall'), high = p.low + p.cols * p.step;
  let lo = p.low, hi = high;
  if (best) { const f = best.drift.map(d => d + best.offset), side = Math.max(1500, best.width, 0.15 * best.span); lo = Math.max(lo, Math.min(...f) - side); hi = Math.min(hi, Math.max(...f) + side); }
  view = { lo, hi };
  const w = canvas.width = Math.min(900, p.rows), h = canvas.height = Math.min(360, Math.ceil((hi - lo) / p.step)), image = canvas.getContext('2d').createImageData(w, h), sum = new Float32Array(w * h), count = new Uint16Array(w * h);
  for (let r = 0; r < p.rows; r++) for (let c = 0; c < p.cols; c++) {
    const f = p.low + c * p.step, y = Math.floor((hi - f) / (hi - lo) * h);
    if (y < 0 || y >= h) continue;
    const at = y * w + Math.floor(r * w / p.rows); sum[at] += p.z[r * p.cols + c]; count[at]++;
  }
  for (let i = 0; i < sum.length; i++) sum[i] /= Math.sqrt(count[i] || 1);
  const order = Float32Array.from(sum).sort(), low = order[Math.floor(0.3 * order.length)], top = Math.max(order[Math.floor(0.995 * order.length)], low + 3);
  for (let i = 0; i < sum.length; i++) {
    const v = Math.max(0, Math.min(1, (sum[i] - low) / (top - low)));
    image.data.set([11 + 200 * v, 21 + 214 * v, 25 + 215 * v, 255], 4 * i);
  }
  canvas.getContext('2d').putImageData(image, 0, 0);
}
function trace(i) {
  const m = result.matches[i], svg = $('lines'), n = m.drift.length, side = Math.max(m.width / 2, 0.012 * (view.hi - view.lo)) + 0.012 * (view.hi - view.lo);
  svg.setAttribute('viewBox', '0 0 1000 1000');
  const path = off => 'M' + Array.from(m.drift, (d, k) => k % 3 && k < n - 1 ? null : `${(k / (n - 1) * 1000).toFixed(1)} ${((view.hi - d - m.offset - off) / (view.hi - view.lo) * 1000).toFixed(1)}`).filter(Boolean).join('L');
  svg.innerHTML = `<path d="${path(side)}"/><path d="${path(-side)}"/>`;
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `The drift ${m.name} would have, from ${khz(m.drift[0] + m.offset)} to ${khz(m.drift[n - 1] + m.offset)} from the tuning`);
  [...$('matches').querySelectorAll('button')].forEach((b, k) => b.setAttribute('aria-pressed', k === i));
}
