import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import axios from 'axios';
import express from 'express';
import Holiday from '../src/models/Holiday.js';
import { getHolidaysForYear } from '../src/services/holidayService.js';
import { createHolidayCatalog } from '../src/services/holidayCatalog.js';
import { createOptimizerRouter } from '../src/routes/optimizer.js';
import { createPreviewRouter } from '../src/routes/preview.js';

const fixtures = Object.fromEntries(await Promise.all(['NO', 'NL', 'DE'].map(async country => [
  country,
  JSON.parse(await readFile(new URL(`./fixtures/holiday-v4-${country}-2027.json`, import.meta.url), 'utf8')),
])));
const urlFor = country => fixtures[country].sourceUrl;

function mockProvider(t, fetch) {
  t.mock.method(axios, 'get', async (url, options) => {
    const country = Object.keys(fixtures).find(country => url === urlFor(country));
    assert.ok(country, `unexpected upstream URL: ${url}`);
    assert.equal(options.timeout, 8000);
    assert.equal(options.maxContentLength, 1000000);
    assert.equal(options.maxRedirects, 0);
    return { data: await fetch(country) };
  });
}
async function serve(t, loadHolidays) {
  const app = express();
  app.use(express.json());
  app.use('/api/v2', createOptimizerRouter({ loadHolidays, authenticate: async () => null }));
  app.use('/api/v1', createPreviewRouter());
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`,
      body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    return { status: response.status, body: await response.json() };
  };
}

test('live-shaped v4 fixture feeds both public API versions without changing their contracts', async t => {
  mockProvider(t, country => fixtures[country].rows);
  const request = await serve(t, createHolidayCatalog());
  const { status, body } = await request('/api/v2/optimize', { country: 'NO', year: 2027, availableDays: 20 });
  assert.equal(status, 200);
  assert.equal(body.version, 2);
  assert.equal(body.usedDays, 20);
  assert.equal(body.remainingDays, 0);
  assert.equal(body.totalDaysOff, 66);
  assert.equal(body.source.url, urlFor('NO'));
  const no = await request('/api/v2/holidays/2027?country=NO');
  assert.equal(no.status, 200);
  assert.equal(no.body.holidays.filter(row => row.date === '2027-05-17').length, 2);
  assert.ok(!no.body.holidays.some(row => row.date === '2027-12-24'));
  const example = no.body.holidays[0];
  assert.deepEqual(Object.keys(example).sort(), ['date', 'name', 'localName', 'countryCode', 'global', 'counties', 'types'].sort());
  assert.equal(example.localName, example.name);

  const nl = await request('/api/v2/holidays/2027?country=NL');
  assert.equal(nl.status, 200);
  assert.ok(!nl.body.holidays.some(row => ['2027-03-26', '2027-05-05'].includes(row.date)));
  const national = await request('/api/v2/holidays/2027?country=DE');
  const bavaria = await request('/api/v2/holidays/2027?country=DE&region=DE-BY');
  const berlin = await request('/api/v2/holidays/2027?country=DE&region=DE-BE');
  for (const result of [national, bavaria, berlin]) assert.equal(result.status, 200);
  assert.ok(!national.body.holidays.some(row => ['2027-01-06', '2027-03-08'].includes(row.date)));
  assert.ok(bavaria.body.holidays.some(row => row.date === '2027-01-06'));
  assert.ok(!bavaria.body.holidays.some(row => row.date === '2027-03-08'));
  assert.ok(berlin.body.holidays.some(row => row.date === '2027-03-08'));
  assert.ok(!berlin.body.holidays.some(row => row.date === '2027-01-06'));
  assert.equal((await request('/api/v2/holidays/2027?country=DE&region=DE-XX')).status, 400);

  const preview = await request('/api/v1/plan-preview?country=NO&year=2027&availableDays=20');
  assert.equal(preview.status, 200);
  assert.equal(preview.body.version, '1');
  assert.equal(preview.body.input.preference, 'balanced');
  assert.equal(preview.body.source.url, urlFor('NO'));
  assert.ok(!preview.body.holidays.some(row => row.date === '2027-12-24'));
});

test('captured v4 Norway and Netherlands rows retain the historical fixture date/type/applicability sets', async () => {
  for (const country of ['NO', 'NL']) {
    const old = JSON.parse(await readFile(new URL(`./fixtures/holiday-${country}-2027.json`, import.meta.url), 'utf8'));
    const comparable = (date, name, global, counties, types) => JSON.stringify([date, name, global, [...(counties || [])].sort(), [...types].sort()]);
    assert.deepEqual(
      fixtures[country].rows.map(row => comparable(row.date, row.name, row.nationalHoliday, row.subdivisionCodes, row.holidayTypes)).sort(),
      old.rows.map(row => comparable(row.date, row.name, row.global, row.counties, row.types)).sort(),
    );
  }
});

test('v4 malformed, empty or failed refresh fails closed; expired catalog can recover', async t => {
  const rows = fixtures.NO.rows;
  const row = rows[0];
  const invalid = [ [], null, {}, [{...row, nationalHoliday: undefined}], [{...row, subdivisionCodes: ['DE-BY']}],
    [{...row, date: '2027-02-30'}], [{...row, countryCode: 'SE'}], [{...row, holidayTypes: ['Public', 1]}],
    [{...row, name: ''}], [{...row, subdivisionCodes: 'NO-03'}], [new Error('outage')]];
  let payload = rows, now = 0, calls = 0;
  mockProvider(t, () => { calls++; if (payload?.[0] instanceof Error) throw payload[0]; return payload; });
  const load = createHolidayCatalog({ now: () => now });
  const first = await load(2027, 'NO');
  await load(2027, 'NO');
  assert.equal(calls, 1);
  now = 86400001;
  for (const bad of invalid) {
    payload = bad;
    await assert.rejects(load(2027, 'NO'), error => error.status === 503 && error.code === 'HOLIDAY_DATA_UNAVAILABLE');
  }
  assert.equal(calls, invalid.length + 1);
  payload = rows;
  const recovered = await load(2027, 'NO');
  assert.notEqual(first.source.retrievedAt, recovered.source.retrievedAt);
});

test('legacy database-backed path keeps all provider types, date dedupe and safe cache fallback', async t => {
  let existing = [], deleted = 0, inserted = [], fail = false;
  t.mock.method(Holiday, 'find', async () => existing);
  t.mock.method(Holiday, 'deleteMany', async () => { deleted++; });
  t.mock.method(Holiday, 'insertMany', async rows => { inserted = rows; });
  mockProvider(t, () => fail ? [{...fixtures.NO.rows[0], date: 'bad'}] : fixtures.NO.rows);
  const result = await getHolidaysForYear('2027', 'NO');
  assert.equal(deleted, 1);
  assert.equal(inserted.length, new Set(fixtures.NO.rows.map(row => row.date)).size);
  assert.ok(result.some(row => row.date === '2027-12-24'));
  assert.ok(result.find(row => row.date === '2027-05-17').name.includes(' / '));
  assert.ok(result.every(row => row.localName === row.name));
  existing = inserted.map(row => ({ ...row, toObject: () => row }));
  // Existing localized values remain available when dates are unchanged or the provider fails.
  existing[0].localName = 'Første nyttårsdag';
  existing[0].toObject = () => ({ ...inserted[0], localName: 'Første nyttårsdag' });
  assert.equal((await getHolidaysForYear('2027', 'NO'))[0].localName, 'Første nyttårsdag');
  fail = true;
  assert.equal((await getHolidaysForYear('2027', 'NO'))[0].localName, 'Første nyttårsdag');
  assert.equal(deleted, 1);
});
