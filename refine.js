import { hand, receive } from './handoff.js';
import { $, place, orbits, onChange, waterfall, trail, clock, mhz } from './shared.js';

let heardOn = 0, norad = 0, pasted = '';
let files = [], example = false, worker = null, chosen = null, list = null, link = null;
const say = (title, text) => { $('headline').textContent = title; $('sub').textContent = text; };
const span = s => { s = Math.abs(s); return s < 10 ? `${s.toFixed(1)} s` : s < 60 ? `${Math.round(s)} s` : `${Math.floor(Math.round(s) / 60)} min ${Math.round(s) % 60} s`; };
const way = s => s > 0 ? 'late' : 'early';
const make = (tag, text, name) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (name) e.className = name; return e; };

// ---- the satellite
async function names() { // from CSV or two-line elements, whichever the orbits came as
  if (list) return list;
  const lines = (await orbits()).trim().split(/\r?\n/);
  if (lines[0].includes('MEAN_MOTION')) { const h = lines[0].split(','), n = h.indexOf('OBJECT_NAME'), id = h.indexOf('NORAD_CAT_ID'); list = lines.slice(1).map(l => l.split(',')).map(c => ({ name: c[n], norad: +c[id] })); }
  else { const { readOrbits } = await import('./src/index.js'); list = readOrbits(lines.join('\n')).map(o => ({ name: o.name, norad: o.norad })); }
  return list;
}
const plain = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function choose(s) { chosen = s; $('satellites').replaceChildren(); $('which').value = ''; $('orbitText').value = pasted = ''; $('orbitNote').textContent = `${s.name}, catalog number ${s.norad}.`; example = false; if (files.length) run(); }
let typing = 0;
async function suggest(enter) {
  const text = plain($('which').value), job = ++typing;
  if (text.length < 2) return $('satellites').replaceChildren();
  let all; try { all = await names(); } catch (e) { $('orbitNote').textContent = e.message; return; }
  if (job !== typing) return;
  const found = all.filter(s => String(s.norad) === text || plain(s.name).includes(text)).sort((a, b) => (plain(b.name).startsWith(text) - plain(a.name).startsWith(text)) || a.name.length - b.name.length).slice(0, 5);
  if (enter && found[0]) return choose(found[0]);
  $('orbitNote').textContent = found.length ? '' : 'No satellite by that name. If it is new, paste its orbit below.';
  $('satellites').replaceChildren(...found.map(s => { const li = make('li'), b = make('button', `${s.name} `); b.type = 'button'; b.append(make('small', s.norad)); b.onclick = () => choose(s); li.append(b); return li; }));
}
$('which').addEventListener('input', () => suggest(false));
$('which').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); suggest(true); } });
function usePasted() {
  const text = $('orbitText').value.trim();
  if (!text || (text === pasted && !example)) return;
  pasted = text; chosen = null; example = false; $('orbitNote').textContent = 'Using the orbit you pasted.'; if (files.length) run();
}
$('orbitText').addEventListener('change', usePasted);
$('orbitText').addEventListener('input', () => { if (/^1 .{67}\r?\n2 .{67}$/m.test($('orbitText').value.trim())) usePasted(); }); // as soon as both lines are there

// ---- the recordings
function showFiles() {
  $('files').replaceChildren(...files.map((f, i) => { const li = make('li'), b = make('button', 'Remove'); b.type = 'button'; b.setAttribute('aria-label', `Remove ${f.name}`); b.onclick = () => { files.splice(i, 1); showFiles(); if (files.length) run(); }; li.append(make('span', f.name), b); return li; }));
}
function take(added) { if (!added.length) return; example = false; files.push(...added); showFiles(); run(); }
$('file').addEventListener('change', e => { take([...e.target.files]); e.target.value = ''; });
$('example').addEventListener('click', () => { example = true; files = []; showFiles(); run(); });
$('setup').addEventListener('submit', e => e.preventDefault());
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, e => { e.preventDefault(); $('drop').classList.toggle('over', type === 'dragover'); if (type === 'drop') take([...e.dataTransfer.files]); });
onChange(() => { if (files.length || example) run(); });

// ---- the fit
async function run() {
  worker?.terminate(); worker = null;
  for (const id of ['orbit', 'heard', 'next', 'bar']) $(id).hidden = true;
  const text = $('orbitText').value.trim();
  if (!example && !chosen && !pasted) { say('Which satellite is it?', 'Give its name or catalog number, or paste the orbit you have. The recordings show how far off that orbit is.'); $('which').focus(); return; }
  if (!place) { say('Where were they recorded?', 'Give a city, a grid square or coordinates. The Doppler shift depends on where you listen.'); $('where').focus(); return; }
  worker = new Worker('refine-worker.js', { type: 'module' });
  const mine = worker;
  $('bar').hidden = false; $('bar').value = 0; say('Working it out', 'Loading orbits');
  if (matchMedia('(max-width: 800px)').matches) $('headline').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  mine.onerror = () => { if (mine === worker) { $('bar').hidden = true; say('This did not run', 'The browser stopped it. Smaller files, or a current version of your browser, may work.'); } };
  mine.onmessage = ({ data }) => {
    if (mine !== worker) return;
    if (data.stage) { $('bar').value = data.done; $('sub').textContent = data.stage; return; }
    $('bar').hidden = true;
    if (data.error) return say('No orbit yet', data.error);
    show(data);
  };
  let all = '';
  try { if (example || !pasted) all = await orbits(); } catch (e) { if (mine === worker) { $('bar').hidden = true; say('No orbit yet', e.message); } return; }
  if (mine === worker) mine.postMessage({ files: files.map(f => ({ blob: f, name: f.name })), place, orbitText: example ? '' : text, all, norad: chosen?.norad, zone: -new Date().getTimezoneOffset() / 60, example });
}

function show(r) {
  const used = r.heard.filter(h => h.used), last = used.at(-1), many = used.length > 1;
  if (!r.ok) say('Your satellite is not in there', `${r.heard.length > 1 ? 'In these recordings' : 'In this recording'}, ${r.heard[0].why}. It looked up to 10 minutes early and late. Check the place, the start time in the file, and that the radio stayed on one frequency.`);
  else {
    const small = Math.abs(last.late) < 2;
    say(small ? `${r.name} is on time` : `${r.name} runs ${span(last.late)} ${way(last.late)}`,
      `${small ? 'The orbit you have matches what you heard, so keep using it' : 'That is how far it was from the orbit you have'}${many ? `, from ${used.length} passes` : ''}. It transmits on ${mhz(last.hz)} MHz.${r.made ? ' This launch was made up in your browser, with an orbit wrong on purpose.' : ''}`);
    heardOn = last.hz; norad = r.norad; $('plan').hidden = !!r.made;
    $('tle').textContent = r.tle; $('orbit').hidden = small;
    if (link) URL.revokeObjectURL(link); link = URL.createObjectURL(new Blob([`${r.tle}\n`], { type: 'text/plain' }));
    $('save').href = link; $('save').download = `${r.name.replace(/[^\w-]+/g, '_')}.tle`;
    $('good').textContent = `A day after the last recording it should be good to about ${span(Math.ceil(2 * r.dayAfter) + 1e-9).replace('.0', '')}.${many ? '' : ' Add a recording of a pass some hours later to do much better.'}`;
    $('rows').replaceChildren(...r.next.map(p => { const tr = make('tr'); tr.append(make('td', clock(p.rise)), make('td', `${Math.round(p.elevation)}°`), make('td', Math.abs(p.late) < 1 ? 'on time' : `${span(p.late)} ${way(p.late)}`), make('td', span(Math.ceil(2 * p.unsure) + 1e-9).replace('.0', ''))); return tr; }));
    $('next').hidden = small || !r.next.length;
  }
  $('heard').hidden = !r.heard.length || !r.ok;
  $('pictures').replaceChildren(...r.heard.map(h => {
    const f = make('figure'); f.append(make('figcaption', `${h.name}, ${clock(h.start)}`));
    if (!h.used) { f.append(make('p', `Not used: ${h.why}.`)); return f; }
    const box = make('div', null, 'box'), canvas = make('canvas'), ends = [...h.drift.map(d => d + h.offset), ...h.given.map(d => d + h.offset)], side = Math.max(1200, h.width), p = h.picture;
    const lo = Math.max(p.low, Math.min(...ends) - side), hi = Math.min(p.low + p.cols * p.step, Math.max(...ends) + side), off = h.width / 2 + 0.018 * (hi - lo);
    waterfall(canvas, p, lo, hi);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 1000 1000'); svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `The signal in ${h.name} follows the corrected orbit, ${span(h.late)} ${way(h.late)}`);
    svg.innerHTML = `<path class="old" d="${trail(h.given, h.offset, lo, hi)}"/><path d="${trail(h.drift, h.offset + off, lo, hi)}"/><path d="${trail(h.drift, h.offset - off, lo, hi)}"/>`;
    box.append(canvas, svg); f.append(box, make('p', Math.abs(h.late) < 1 ? 'On time' : `${span(h.late)} ${way(h.late)}`)); return f;
  }));
}
$('plan').addEventListener('click', () => hand('./', { tle: $('tle').textContent, norad, mhz: +(heardOn / 1e6).toFixed(4), place }));
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('tle').textContent); $('copy').textContent = 'Copied'; } catch { getSelection().selectAllChildren($('tle')); $('copy').textContent = 'Selected, now press copy'; }
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 2500);
});

// ---- from Name a recording: the file and the satellite in it
const given = await receive('refine.html');
if (given) {
  if (given.file) files.push(given.file);
  showFiles();
  if (given.norad) choose({ name: given.name, norad: given.norad });
  if (!files.length) { say(`Is ${given.name} on time?`, 'Drop in the recording again, and more from later passes if you have them.'); }
}
