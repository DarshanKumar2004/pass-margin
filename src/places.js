// Turning what someone types into a place. No network and no map service.

const inRange = (lat, lon) => Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

/** "30.22, -92.02" or a Maidenhead grid square such as EM30 or EM30ax. Returns null for anything else. */
export function readPlace(text) {
  const t = text.trim();
  const pair = t.match(/^([+-]?\d+(?:\.\d+)?)\s*°?\s*([NS])?[\s,;]+([+-]?\d+(?:\.\d+)?)\s*°?\s*([EW])?$/i);
  if (pair) {
    const lat = pair[1] * (/s/i.test(pair[2]) ? -1 : 1), lon = pair[3] * (/w/i.test(pair[4]) ? -1 : 1);
    return inRange(lat, lon) ? { name: '', lat, lon } : null;
  }
  const grid = t.match(/^([A-R])([A-R])(\d)(\d)(?:([A-X])([A-X]))?$/i);
  if (!grid) return null;
  const at = c => c.toUpperCase().charCodeAt(0) - 65;
  let lon = at(grid[1]) * 20 - 180 + grid[3] * 2, lat = at(grid[2]) * 10 - 90 + +grid[4];
  if (grid[5]) { lon += (at(grid[5]) + 0.5) / 12; lat += (at(grid[6]) + 0.5) / 24; } else { lon += 1; lat += 0.5; }
  return { name: `grid square ${t.slice(0, 4).toUpperCase()}${t.slice(4).toLowerCase()}`, lat, lon };
}

const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Reads the city list: name|region|country|latitude|longitude, largest city first. */
export const readCities = text => text.trim().split('\n').map(l => {
  const [name, region, country, lat, lon] = l.split('|');
  return { name, region, country, lat: +lat, lon: +lon, key: plain(name), rest: plain(`${region} ${country}`) };
});

/** Every typed word has to match. "lafayette la" works because US state codes are expanded. */
export function searchCities(cities, text, limit = 6) {
  const q = plain(text);
  if (q.length < 2) return [];
  const words = q.split(' '), last = STATES[words.at(-1)];
  const hits = [];
  for (const c of cities) {
    let score = 0;
    if (c.key === q) score = 4;
    else if (last && words.length > 1 && c.rest.startsWith(last) && c.key.startsWith(words.slice(0, -1).join(' '))) score = 5;
    else if (c.key.startsWith(q)) score = 3;
    else if (words.length > 1 && c.key.startsWith(words[0]) && words.every(w => ` ${c.key} ${c.rest}`.includes(` ${w}`))) score = 2;
    if (score) hits.push([score, c]);
  }
  return hits.sort((a, b) => b[0] - a[0]).slice(0, limit).map(h => h[1]); // stable, so larger cities stay first
}

const STATES = Object.fromEntries(('al alabama,ak alaska,az arizona,ar arkansas,ca california,co colorado,ct connecticut,de delaware,dc district of columbia,fl florida,ga georgia,hi hawaii,id idaho,il illinois,in indiana,ia iowa,ks kansas,ky kentucky,la louisiana,me maine,md maryland,ma massachusetts,mi michigan,mn minnesota,ms mississippi,mo missouri,mt montana,ne nebraska,nv nevada,nh new hampshire,nj new jersey,nm new mexico,ny new york,nc north carolina,nd north dakota,oh ohio,ok oklahoma,or oregon,pa pennsylvania,ri rhode island,sc south carolina,sd south dakota,tn tennessee,tx texas,ut utah,vt vermont,va virginia,wa washington,wv west virginia,wi wisconsin,wy wyoming')
  .split(',').map(s => [s.slice(0, 2), s.slice(3)]));
