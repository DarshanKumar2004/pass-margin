import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readPlace, readCities, searchCities } from '../src/places.js';
import { passEvent } from '../src/calendar.js';

const near = (p, lat, lon, tol) => { assert.ok(p); assert.ok(Math.abs(p.lat - lat) <= tol && Math.abs(p.lon - lon) <= tol, `${p.lat}, ${p.lon}`); };
const cities = readCities(readFileSync(new URL('../cities.txt', import.meta.url), 'utf8'));

test('reads coordinates in the ways people write them', () => {
  near(readPlace('30.22, -92.02'), 30.22, -92.02, 1e-9);
  near(readPlace('30.22 -92.02'), 30.22, -92.02, 1e-9);
  near(readPlace('30.22° N, 92.02° W'), 30.22, -92.02, 1e-9);
  near(readPlace('33.9S 151.2E'), -33.9, 151.2, 1e-9);
  assert.equal(readPlace('95, 10'), null);
  assert.equal(readPlace('Houston'), null);
});

test('reads grid squares', () => {
  near(readPlace('FN31pr'), 41.729, -72.708, 0.001); // ARRL headquarters, W1AW
  near(readPlace('em30'), 30.5, -93, 1e-9);
  assert.equal(readPlace('ZZ99'), null);
});

test('finds cities, bigger ones first', () => {
  assert.equal(cities.length > 7000, true);
  assert.ok(cities.every(c => c.name && Math.abs(c.lat) <= 90 && Math.abs(c.lon) <= 180));
  assert.equal(searchCities(cities, 'lafayette')[0].region, 'Louisiana');
  assert.equal(searchCities(cities, 'Lafayette, IN')[0].region, 'Indiana');
  assert.equal(searchCities(cities, 'lafayette louisiana')[0].region, 'Louisiana');
  assert.equal(searchCities(cities, 'paris')[0].country, 'France');
  assert.equal(searchCities(cities, 'sao paulo')[0].country, 'Brazil');
  assert.equal(searchCities(cities, 'san fran')[0].name, 'San Francisco');
  assert.deepEqual(searchCities(cities, 'qqqq'), []);
});

test('calendar files have short lines and escaped text', () => {
  const text = passEvent({ rise: Date.UTC(2026, 11, 25, 1, 2, 3, 400), set: Date.UTC(2026, 11, 25, 1, 12), title: 'SO-50 pass, 65° NW', text: 'Rises in the SW; '.repeat(12), now: 0 });
  assert.match(text, /DTSTART:20261225T010203Z\r\n/);
  assert.match(text, /SUMMARY:SO-50 pass\\, 65° NW/);
  for (const l of text.split('\r\n')) assert.ok(new TextEncoder().encode(l).length <= 75, l);
  assert.ok(text.replace(/\r\n /g, '').includes('Rises in the SW\\; '.repeat(12)));
});
