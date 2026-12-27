import { hand } from './handoff.js';
import { openRecording } from './src/recording.js';
import { $, place, orbits, useOrbits, onChange, waterfall, trail, clock, mhz } from './shared.js';

let file = null, example = false, worker = null, result = null, reader = null, frames = [], real = false;
let sound = false; // a receiver's sound that does not say when and where it was tuned, so there is only data to look for
const stop = () => { worker?.terminate(); reader?.terminate(); worker = reader = null; $('found').hidden = $('list').hidden = $('then').hidden = $('bar').hidden = true; };
const onlySound = f => openRecording(f).then(r => r.channels === 1 && !(r.start && r.hz), () => false);
onChange(() => { if (file || example) run(); });
// ---- reading the data, which needs nothing but the file
function read() {
  reader?.terminate(); reader = new Worker('frames-worker.js', { type: 'module' }); frames = [];
  const mine = reader;
  $('sent').hidden = false; $('frames').replaceChildren(); $('save').hidden = true; $('sentBar').hidden = false; $('sentBar').value = 0;
  $('sentTitle').textContent = 'What it sent'; $('sentNote').textContent = 'Reading the signal';
  mine.onerror = () => { if (mine === reader) { $('sentBar').hidden = true; $('sentNote').textContent = 'The browser stopped before this was done.'; } };
  mine.onmessage = ({ data }) => {
    if (mine !== reader) return;
    if (data.done !== undefined) { $('sentBar').value = data.done; $('sentNote').textContent = `Reading the signal${data.count ? `, ${data.count} ${data.count === 1 ? 'frame' : 'frames'} so far` : ''}`; return; }
    frames = data.frames; $('sentBar').hidden = true; showFrames(data);
  };
  mine.postMessage({ file, name: file.name, given: $('rate').value ? { rate: +$('rate').value } : {} });
}
const make = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };
const dump = d => Array.from({ length: Math.ceil(d.length / 16) }, (_, i) => { const row = Array.from(d.slice(i * 16, i * 16 + 16)); return `${(i * 16).toString(16).padStart(4, '0')}  ${row.map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47)}  ${row.map(b => (b > 31 && b < 127 ? String.fromCharCode(b) : '.')).join('')}`; }).join('\n');
function showFrames({ error }) {
  const n = frames.length;
  $('sentTitle').textContent = n ? `It sent ${n === 1 ? 'one frame' : `${n} frames`}` : 'No data frames in it';
  $('sentNote').textContent = error || (n ? `${[...new Set(frames.map(f => f.way))].join(', ')}. Each one passes its checksum or error correction.` : 'It may use a format this does not know, or be too weak or too short.');
  $('frames').replaceChildren(...frames.slice(0, 200).map((f, i) => {
    const li = document.createElement('li'), d = document.createElement('details'), s = document.createElement('summary');
    d.open = n === 1 && i === 0;
    s.append(make('span', f.time ? new Date(f.time).toLocaleTimeString() : `${f.at.toFixed(2)} s`, 'when'), make('span', [f.from && `${f.from} to ${f.to}`, f.text.slice(0, 80)].filter(Boolean).join(': ') || 'Binary data', 'words'), make('span', `${f.data.length} bytes`, 'size'));
    const pre = make('pre', dump(f.data)); pre.tabIndex = 0;
    d.append(s, pre); li.append(d); return li;
  }));
  $('save').hidden = !n;
  if (sound) { // a receiver's sound has no Doppler left to name it by
    const name = frames.map(f => f.from || f.text.slice(0, 30)).find(Boolean);
    if (real) say('This is CAPE-3', 'A CubeSat from the University of Louisiana at Lafayette. The recording is the sound of an FM receiver, and nothing else was given.');
    else if (!n) say('Nothing to read in this one', 'The file is the sound of a receiver, and no data frames were found in it. To tell the satellite by its drift, record I and Q.');
    else say(name ? `It says ${name}` : 'This holds data', 'The file is the sound of a receiver. That is enough to read the data, but not to tell the satellite by its drift. For that, record I and Q.');
  }
}
$('save').addEventListener('click', async () => {
  const { kiss } = await import('./src/frames.js'), a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([kiss(frames)])); a.download = `${file.name.replace(/\.[^.]*$/, '')}.kss`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('real').addEventListener('click', async () => {
  try {
    const r = await fetch('samples/cape3.wav'); if (!r.ok) throw new Error();
    const blob = await r.blob(); take(new File([blob], 'cape3.wav'), true);
  } catch { say('The recording did not load', 'Try again in a moment.'); }
});

// ---- naming the satellite
const say = (title, text) => { $('headline').textContent = title; $('sub').textContent = text; };
async function run() {
  if (sound) return;
  if (!place) { say('Where was it recorded?', 'Give a city, a grid square or coordinates. The same satellite drifts differently for each place.'); $('where').focus(); return; }
  worker?.terminate(); worker = new Worker('identify-worker.js', { type: 'module' });
  const mine = worker;
  $('found').hidden = $('list').hidden = $('then').hidden = true; $('bar').hidden = false; $('bar').value = 0;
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
const take = async (f, known = false) => { if (!f) return; file = f; example = false; real = known; stop(); $('missing').hidden = true; for (const id of ['start', 'mhz', 'rate']) $(id).value = ''; read(); sound = await onlySound(f); if (f === file) sound ? say('Listening', 'This is the sound of a receiver, so it goes straight to the data.') : run(); };
$('file').addEventListener('change', e => { take(e.target.files[0]); e.target.value = ''; });
$('example').addEventListener('click', () => { example = true; file = null; real = sound = false; stop(); $('sent').hidden = true; $('missing').hidden = true; run(); });
$('setup').addEventListener('submit', e => { e.preventDefault(); if (file) { if ($('rate').value) read(); run(); } });
$('orbitFile').addEventListener('change', async e => useOrbits(e.target.files[0] ? await e.target.files[0].text() : null));
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, e => {
  e.preventDefault(); $('drop').classList.toggle('over', type === 'dragover');
  if (type === 'drop') take(e.dataTransfer.files[0]);
});

// ---- the answer
const khz = hz => `${hz < 0 ? '\u2212' : '+'}${Math.abs(hz / 1000).toFixed(1)} kHz`;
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
  $('then').hidden = !(verdict === 'clear' || result.likely); $('fix').hidden = !file;
  paint(); if (matches.length) trace(verdict === 'weak' ? 0 : result.bestAt); else $('lines').replaceChildren();
}
const sat = () => { const m = result.matches[result.bestAt]; return { name: m.name, norad: m.norad, mhz: +(m.hz / 1e6).toFixed(4), place }; };
$('fix').addEventListener('click', () => hand('refine.html', sat(), file));
$('hear').addEventListener('click', () => hand('./', sat()));
let view = null; // the slice of frequencies on show
function paint() {
  const { picture: p, matches } = result, best = matches[Math.max(0, result.bestAt)];
  let lo = p.low, hi = p.low + p.cols * p.step;
  if (best) { const f = best.drift.map(d => d + best.offset), side = Math.max(1500, best.width, 0.15 * best.span); lo = Math.max(lo, Math.min(...f) - side); hi = Math.min(hi, Math.max(...f) + side); }
  view = { lo, hi };
  waterfall($('fall'), p, lo, hi);
}
function trace(i) {
  const m = result.matches[i], svg = $('lines'), n = m.drift.length, side = Math.max(m.width / 2, 0.012 * (view.hi - view.lo)) + 0.012 * (view.hi - view.lo);
  svg.setAttribute('viewBox', '0 0 1000 1000');
  const path = off => trail(m.drift, m.offset + off, view.lo, view.hi);
  svg.innerHTML = `<path d="${path(side)}"/><path d="${path(-side)}"/>`;
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `The drift ${m.name} would have, from ${khz(m.drift[0] + m.offset)} to ${khz(m.drift[n - 1] + m.offset)} from the tuning`);
  [...$('matches').querySelectorAll('button')].forEach((b, k) => b.setAttribute('aria-pressed', k === i));
}
