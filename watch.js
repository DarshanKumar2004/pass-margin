import { receive } from './handoff.js';
import { LEAST, say as tell, table, watch } from './src/watch.js';
import { onboard } from './src/onboard.js';

const $ = id => document.getElementById(id), make = (tag, text, name) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (name) e.className = name; return e; };
const say = (title, text) => { $('headline').textContent = title; $('sub').textContent = text; };
const day = (t, more) => new Date(t * 1000).toLocaleString('en', { timeZone: 'UTC', day: 'numeric', month: 'short', ...(more && { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) });
const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
let files = [], job = 0;

function showFiles() {
  $('files').replaceChildren(...files.map((f, i) => { const li = make('li'), b = make('button', 'Remove'); b.type = 'button'; b.setAttribute('aria-label', `Remove ${f.name}`); b.onclick = () => { files.splice(i, 1); showFiles(); run(); }; li.append(make('span', f.name), b); return li; }));
}
function take(added) { if (!added.length) return; files = [...files.filter(f => !f.example), ...added]; showFiles(); run(); }
$('file').addEventListener('change', e => { take([...e.target.files]); e.target.value = ''; });
$('example').addEventListener('click', async () => {
  try { const r = await fetch('samples/health.csv'); if (!r.ok) throw new Error(); const f = new File([await r.blob()], 'Made-up satellite.csv'); f.example = true; files = [f]; $('healthy').value = ''; } catch { return say('The example did not load', 'Check your connection and try again.'); }
  showFiles(); run();
});
$('healthy').addEventListener('change', run);
$('setup').addEventListener('submit', e => e.preventDefault());
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, e => { e.preventDefault(); $('drop').classList.toggle('over', type === 'dragover'); if (type === 'drop') take([...e.dataTransfer.files]); });

/** One set of readings from several files. The same line in two of them counts once. */
function merge(tables) {
  const fields = new Map(), units = Object.assign({}, ...tables.map(t => t.units));
  for (const t of tables) for (const [k, v] of t.fields) fields.set(k, [...(fields.get(k) || []), ...v]);
  if (tables.length > 1) for (const [k, v] of fields) { const seen = new Set(); fields.set(k, v.sort((a, b) => a[0] - b[0]).filter(p => { const id = p.join(); return !seen.has(id) && seen.add(id); })); }
  return { fields, units };
}
async function run() {
  const mine = ++job;
  $('found').hidden = $('graphs').hidden = true;
  if (!files.length) return;
  const tables = [];
  for (const f of files) {
    try {
      const t = table(await f.text());
      if ([...t.fields.values()].every(v => v.at(-1)[0] < 1e8)) throw new Error('Its times count from the start of a recording, not from a date, so passes can\'t be put in order');
      tables.push(t);
    } catch (e) { if (mine === job) say(`${f.name} can't be used`, `${e.message}.`); return; }
  }
  if (mine !== job) return;
  const data = merge(tables), until = $('healthy').value ? Date.parse(`${$('healthy').value}T23:59:59Z`) / 1000 : null;
  let r;
  try { r = watch(data, { healthy: until }); } catch (e) { return say('These readings can\'t be judged', `${e.message}.`); }
  if (r.passes <= LEAST) say('Not enough passes yet', `These are ${r.passes} ${r.passes === 1 ? 'pass' : 'passes'}. The first ${LEAST} show what is normal, and judging starts after that.`);
  else {
    const wrong = f => !['back', 'count'].includes(f.kind), now = [...new Set(r.findings.filter(f => f.ongoing && wrong(f)).map(f => f.field))], past = [...new Set(r.findings.filter(wrong).map(f => f.field))].filter(k => !now.includes(k));
    const free = until === null ? r.judged : r.starts.filter(t => t >= until).length;
    say(now.length ? `Look at ${now.length > 3 ? `${now.length} readings` : list(now)}` : past.length ? 'Nothing is wrong in the newest pass' : 'Nothing stands out',
      [`${r.passes} passes from ${day(r.starts[0])} to ${day(r.starts.at(-1))}, ${free} of them judged.`, now.length && `${now.length === 1 ? 'It does' : 'They do'} not fit in the newest pass.`, past.length && `${list(past.slice(0, 4))}${past.length > 4 ? ' and others' : ''} stood out earlier.`, r.ignored.length && `Not judged: ${list(r.ignored.slice(0, 6))}.`].filter(Boolean).join(' '));
  }
  const news = [...r.findings].sort((a, b) => b.ongoing - a.ongoing || b.since - a.since);
  $('list').replaceChildren(...news.slice(0, 60).map(f => {
    const li = make('li', null, f.ongoing ? 'now' : ''), b = make('button'), text = make('span');
    b.type = 'button'; text.append(make('strong', f.field), ` ${tell(f)}`); b.append(make('time', day(f.since, true)), text);
    b.onclick = () => { const c = [...document.querySelectorAll('#charts figure')].find(c => c.dataset.field === f.field); document.querySelector('.picked')?.classList.remove('picked'); if (c) { c.classList.add('picked'); c.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); } };
    li.append(b); return li;
  }));
  $('found').hidden = !news.length;
  const order = new Map(); news.forEach(f => { if (!order.has(f.field)) order.set(f.field, order.size); });
  const names = [...r.fields.keys()].filter(k => r.fields.get(k).every(p => typeof p[1] === 'number')).sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
  $('charts').replaceChildren(...names.slice(0, 80).map(k => chart(k, r))); $('graphs').hidden = !names.length;
}

const NS = 'http://www.w3.org/2000/svg', W = 1000, H = 84;
const draw = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const short = v => String(+v.toPrecision(4));
function chart(name, r) {
  const points = [], p = r.fields.get(name);
  let i = 0;
  r.starts.forEach((t, j) => { const v = [], end = r.starts[j + 1] ?? Infinity; while (i < p.length && p[i][0] < end) v.push(p[i++][1]); if (v.length) { v.sort((a, b) => a - b); points.push({ j, t, low: v[0], mid: v[v.length >> 1], high: v.at(-1) }); } });
  let low = Infinity, high = -Infinity;
  for (const q of points) { low = Math.min(low, q.low); high = Math.max(high, q.high); }
  const room = high - low || 1, n = r.starts.length, x = j => (j + .5) / n * W, y = v => H - 4 - (v - low + (high === low ? .5 : 0)) / room * (H - 8), unit = r.units[name] ? ` ${r.units[name]}` : '';
  const svg = draw('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${name}, from ${short(low)} to ${short(high)}${unit}` });
  for (const f of r.findings.filter(f => f.field === name)) {
    const a = r.starts.indexOf(f.since), b = Math.max(a + 1, f.ongoing ? n : r.starts.findIndex(t => t >= f.until));
    svg.append(['back', 'count'].includes(f.kind) ? draw('line', { x1: x(a), x2: x(a), y1: 0, y2: H, class: 'mark' }) : draw('rect', { x: a / n * W, width: Math.max(4, (b - a) / n * W), y: 0, height: H, class: 'odd' }));
  }
  const at = (q, v) => `${x(q.j).toFixed(1)} ${y(v).toFixed(1)}`;
  svg.append(draw('path', { class: 'range', d: `M${points.map(q => at(q, q.high)).join('L')}L${[...points].reverse().map(q => at(q, q.low)).join('L')}Z` }), draw('path', { class: 'mid', d: `M${points.map(q => at(q, q.mid)).join('L')}` }));
  const fig = make('figure'), cap = make('figcaption', name), days = make('div', null, 'days');
  fig.dataset.field = name; cap.append(make('span', low === high ? `${short(low)}${unit}` : `${short(low)} to ${short(high)}${unit}`)); days.append(make('span', day(r.starts[0])), make('span', day(r.starts.at(-1))));
  svg.addEventListener('pointermove', e => {
    const box = svg.getBoundingClientRect(), j = (e.clientX - box.left) / box.width * n - .5, q = points.reduce((a, b) => Math.abs(b.j - j) < Math.abs(a.j - j) ? b : a), tip = $('tip');
    tip.hidden = false; tip.textContent = `${day(q.t, true)}  ${short(q.mid)}${unit}`;
    tip.style.left = `${Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, e.clientX + 14))}px`; tip.style.top = `${e.clientY - 40}px`;
  });
  svg.addEventListener('pointerleave', () => { $('tip').hidden = true; });
  fig.append(cap, svg, days); return fig;
}

// ---- the same on board, from the struct in the flight code. It is the one kept by the page that reads recordings.
const saved = { get() { try { return JSON.parse(localStorage.getItem('struct')) || ''; } catch { return ''; } }, set(v) { try { localStorage.setItem('struct', JSON.stringify(v)); } catch { /* full, or a private window */ } } };
const idle = $('codeNote').textContent; let code = null, from = '';
function write() {
  const text = $('header').value; code = null;
  if (!text.trim()) $('codeNote').textContent = idle;
  else {
    try {
      code = onboard(text, { include: from });
      const left = [...code.leftOut.keys()];
      $('codeNote').textContent = `Watches ${code.fields.length} readings in ${code.memory.toLocaleString('en')} bytes of memory.${left.length ? ` Leaves out ${left.length > 5 ? `${left.slice(0, 4).join(', ')} and ${left.length - 4} more` : list(left)}, which are not measurements.` : ''}${code.memory > 16384 ? ' For less memory, delete the lines you can do without from the box above.' : ''} Put both files beside your flight code.`;
      $('codeFile').textContent = `Save ${code.file}`;
    } catch (e) { $('codeNote').textContent = `${e.message}.`; }
  }
  $('code').hidden = !code;
}
$('header').value = saved.get(); write();
$('header').addEventListener('input', () => { if (!$('header').value.trim()) from = ''; saved.set($('header').value); write(); });
$('headerFile').addEventListener('change', async e => { const f = e.target.files[0]; if (f) { from = f.name; $('header').value = await f.text(); saved.set($('header').value); write(); } e.target.value = ''; });
$('codeFile').addEventListener('click', () => { const a = make('a'); a.href = URL.createObjectURL(new Blob([code.source], { type: 'text/x-c' })); a.download = code.file; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); });

receive('watch.html').then(what => { if (what?.file) take([what.file]); });
