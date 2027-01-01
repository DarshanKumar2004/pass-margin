// Orbits for when CelesTrak refuses a browser: the files a GitHub job rebuilds every 3 days, else the ones that came with the page.
const FRESH = 'https://raw.githubusercontent.com/DarshanKumar2004/pass-margin/orbits/';
/** Text of `orbits.csv` or `active.tle`. */
export async function spareOrbits(name, get = fetch) {
  for (const [url, options] of [[FRESH + name, { signal: AbortSignal.timeout(8000) }], [name]]) {
    try {
      const r = await get(url, options), text = r.ok ? await r.text() : '';
      if (name.endsWith('.csv') ? text.startsWith('OBJECT_NAME') : /^1 .{67}\r?$/m.test(text)) return text;
    } catch { /* the next one */ }
  }
  throw new Error('The orbits did not load. Check your connection and try again.');
}
