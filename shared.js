// What the pages about recordings have in common: the place, the orbits and the waterfall picture.
import { readPlace, readCities, searchCities } from './src/places.js';

export const $ = id => document.getElementById(id);
export const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full, or a private window */ } } };
const HOUR = 3600000;
export let place = null;
let orbitText = null, again = () => {};
/** Called when the place or the orbits change. */
export const onChange = f => { again = f; };
export const useOrbits = text => { orbitText = text; again(); };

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
  again();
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
export async function orbits() {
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

// ---- drawing
/** Draws the part of a spectrum between two frequencies: time to the right, frequency up. */
export function waterfall(canvas, p, lo, hi) {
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
/** An SVG path along a drift, in a box of 1000 by 1000. */
export function trail(drift, off, lo, hi) {
  const n = drift.length;
  return 'M' + Array.from(drift, (d, k) => k % 3 && k < n - 1 ? null : `${(k / (n - 1) * 1000).toFixed(1)} ${((hi - d - off) / (hi - lo) * 1000).toFixed(1)}`).filter(Boolean).join('L');
}
export const clock = t => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
export const mhz = hz => (hz / 1e6).toFixed(4);
