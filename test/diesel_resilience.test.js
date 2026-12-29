// Fuel-surcharge resilience (Dec 28, 2026): the EIA snapshot survives a restart via Redis, an EIA
// page failure falls back to a retry / the EIA XLSX / the saved or bundled snapshot, and a fallback
// is flagged stale only once a newer weekly release was due. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  loadDiesel, getFuelSurcharge, parseDieselHtml, parseDieselXlsx, _resetDieselCache, warmDieselSnapshot,
  BUNDLED_DIESEL_SNAPSHOT, DIESEL_URL, DIESEL_XLSX_URL, etClockToUtc
} from '../diesel.js';

const XLSX = fs.readFileSync(new URL('./fixtures/eia_diesel_recent.xlsx', import.meta.url));
const page = (release, next, d1, d2, d3, us, p4) => `<div><span class="label">Diesel Fuel Release Date:</span> <span class="date">${release}</span></div>
<div><span class="label">Next Release Date:</span> <span class="date">${next}</span></div>
<table><caption>U.S. On-Highway Diesel Fuel Prices*(dollars per gallon)</caption>
<tr><th></th><th>${d1}</th><th>${d2}</th><th>${d3}</th><th>week ago</th></tr>
<tr><td>U.S.</td><td>5.286</td><td>${us[0]}</td><td>${us[1]}</td><td>-0.229</td></tr>
<tr><td>Rocky Mountain (PADD4)</td><td>4.990</td><td>${p4[0]}</td><td>${p4[1]}</td><td>-0.197</td></tr>
</table>`;
const PAGE_DEC22 = page('December 22, 2026', 'December 29, 2026', '12/07/26', '12/14/26', '12/21/26', ['5.015', '4.786'], ['4.892', '4.695']);
const PAGE_DEC29 = page('December 29, 2026', 'January 4, 2027', '12/14/26', '12/21/26', '12/28/26', ['4.786', '4.700'], ['4.695', '4.650']);

const MON_NIGHT = Date.parse('2026-12-29T05:00:00.000Z');       // Dec 28, 10 PM MT, before the Dec 29 release
const AFTER_DEC29 = etClockToUtc('2026-12-29', 18, 0);          // after the Dec 29 17:30 ET release

function fakeRedis(initial = null) {
  const store = { value: initial, gets: 0, sets: 0, down: false };
  store.get = async () => { store.gets++; if (store.down) throw new Error('redis down'); return store.value; };
  store.set = async v => { store.sets++; if (store.down) throw new Error('redis down'); store.value = v; return 'OK'; };
  return store;
}
const htmlResp = html => ({ ok: true, status: 200, text: async () => html, arrayBuffer: async () => new TextEncoder().encode(html).buffer });
const binResp = buf => ({ ok: true, status: 200, text: async () => buf.toString('utf8'), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
const fail = status => ({ ok: false, status, text: async () => 'blocked', arrayBuffer: async () => new ArrayBuffer(0) });

test('live page shape: next release date inside spans is parsed', () => {
  const s = parseDieselHtml(PAGE_DEC22, MON_NIGHT);
  assert.equal(s.nextReleaseDate, '2026-12-29');
  assert.equal(s.refreshAt, etClockToUtc('2026-12-29', 17, 30));
});

test('EIA XLSX fallback parses to the same week and prices as the page', () => {
  const x = parseDieselXlsx(XLSX, MON_NIGHT);
  const p = parseDieselHtml(PAGE_DEC22, MON_NIGHT);
  assert.equal(x.weekEnding, p.weekEnding);
  assert.equal(x.releaseDate, p.releaseDate);
  for (const id of ['us', 'padd4']) assert.deepEqual(x.regions[id], p.regions[id]);
  assert.equal(Object.keys(x.regions).length, 9);
  assert.throws(() => parseDieselXlsx(Buffer.from('<html>403</html>'), MON_NIGHT));
});

test('a fresh page read is saved to Redis', async () => {
  _resetDieselCache();
  const redis = fakeRedis();
  const s = await loadDiesel({ fetch: async () => htmlResp(PAGE_DEC22), now: MON_NIGHT, redis });
  assert.equal(s.cached, false);
  assert.equal(redis.sets, 1);
  const saved = JSON.parse(redis.value);
  assert.equal(saved.weekEnding, '2026-12-21');
  assert.equal(saved.cached, undefined);
});

test('restart with a Redis snapshot: EIA down after redeploy serves the saved snapshot, not a 503', async () => {
  _resetDieselCache();
  const redis = fakeRedis();
  await loadDiesel({ fetch: async () => htmlResp(PAGE_DEC22), now: MON_NIGHT, redis });
  // Redeploy: memory wiped, Redis keeps the snapshot, EIA refuses every request.
  _resetDieselCache();
  redis.gets = 0;
  await warmDieselSnapshot({ redis, now: MON_NIGHT });
  const calls = [];
  const s = await loadDiesel({ fetch: async (u) => { calls.push(u); return fail(403); }, now: MON_NIGHT, redis });
  assert.equal(s.servedFrom, 'redis');
  assert.equal(s.weekEnding, '2026-12-21');
  assert.equal(s.releaseDate, '2026-12-22');
  assert.equal(s.stale, undefined, 'still the current release, so not stale');
  assert.equal(calls.length, 3, 'page, page retry, xlsx');
  const q = await getFuelSurcharge({ padd: '4', base: '1.25', mpg: '6' }, { fetch: async () => fail(403), now: MON_NIGHT, redis });
  assert.equal(q.http, undefined);
  assert.equal(q.pricePerGallon, 4.695);
  assert.equal(q.surchargePerMile, 0.574167);
});

test('EIA page blocked but retry with a plain User-Agent works', async () => {
  _resetDieselCache();
  const seen = [];
  const s = await loadDiesel({ now: MON_NIGHT, noRedis: true, fetch: async (u, o) => {
    seen.push([u, o.headers && o.headers['user-agent']]);
    if (u === DIESEL_URL && !(o.headers && o.headers['user-agent'])) return fail(403);
    return htmlResp(PAGE_DEC22);
  } });
  assert.equal(s.cached, false);
  assert.equal(s.weekEnding, '2026-12-21');
  assert.deepEqual(seen.map(x => x[1]), [undefined, 'curl/8.5.0']);
});

test('EIA page down: the weekly XLSX is used and saved', async () => {
  _resetDieselCache();
  const redis = fakeRedis();
  const s = await loadDiesel({ now: MON_NIGHT, redis, fetch: async (u) => u === DIESEL_XLSX_URL ? binResp(XLSX) : fail(503) });
  assert.equal(s.cached, false);
  assert.equal(s.weekEnding, '2026-12-21');
  assert.equal(s.regions.padd4.pricePerGallon, 4.695);
  assert.equal(JSON.parse(redis.value).weekEnding, '2026-12-21');
});

test('everything down and no Redis: bundled snapshot, current before the next release, stale after it', async () => {
  _resetDieselCache();
  const down = async () => { throw new Error('eia unreachable'); };
  const cur = await getFuelSurcharge({ padd: '4', base: '1.25', mpg: '6' }, { fetch: down, now: MON_NIGHT, noRedis: true });
  assert.equal(cur.http, undefined);
  assert.equal(cur.weekEnding, BUNDLED_DIESEL_SNAPSHOT.weekEnding);
  assert.equal(cur.stale, undefined);
  _resetDieselCache();
  const old = await getFuelSurcharge({ padd: '4', base: '1.25', mpg: '6' }, { fetch: down, now: AFTER_DEC29, noRedis: true });
  assert.equal(old.http, undefined);
  assert.equal(old.stale, true);
  assert.equal(old.releaseDate, '2026-12-22');
});

test('stale flag on a Redis snapshot only after a newer release was due', async () => {
  const redis = fakeRedis(JSON.stringify({ ...parseDieselHtml(PAGE_DEC22, MON_NIGHT), refreshAt: undefined }));
  _resetDieselCache();
  const before = await loadDiesel({ fetch: async () => fail(500), now: MON_NIGHT, redis });
  assert.equal(before.servedFrom, 'redis');
  assert.equal(before.stale, undefined);
  _resetDieselCache();
  const after = await loadDiesel({ fetch: async () => fail(500), now: AFTER_DEC29, redis });
  assert.equal(after.servedFrom, 'redis');
  assert.equal(after.stale, true);
  assert.equal(after.weekEnding, '2026-12-21');
});

test('Redis down or corrupt: lookup still answers from the bundled snapshot', async () => {
  _resetDieselCache();
  const redis = fakeRedis('not json');
  redis.down = true;
  const s = await loadDiesel({ fetch: async () => fail(503), now: MON_NIGHT, redis });
  assert.equal(s.servedFrom, 'bundled');
  _resetDieselCache();
  const redis2 = fakeRedis('{"weekEnding":"bad"}');
  const ok = await loadDiesel({ fetch: async () => htmlResp(PAGE_DEC29), now: AFTER_DEC29, redis: redis2 });
  assert.equal(ok.weekEnding, '2026-12-28', 'a Redis write path never blocks a fresh read');
  const s2 = await loadDiesel({ fetch: async () => fail(503), now: MON_NIGHT, redis: fakeRedis('{"weekEnding":"bad"}') });
  assert.ok(s2.weekEnding);
});

test('after a failure, EIA is retried later and a newer release replaces the fallback', async () => {
  _resetDieselCache();
  const redis = fakeRedis();
  let up = false;
  const f = async () => up ? htmlResp(PAGE_DEC29) : fail(503);
  const a = await loadDiesel({ fetch: f, now: AFTER_DEC29, redis });
  assert.equal(a.servedFrom, 'bundled');
  const held = await loadDiesel({ fetch: f, now: AFTER_DEC29 + 60_000, redis });
  assert.equal(held.servedFrom, 'bundled');
  up = true;
  const b = await loadDiesel({ fetch: f, now: AFTER_DEC29 + 11 * 60_000, redis });
  assert.equal(b.cached, false);
  assert.equal(b.weekEnding, '2026-12-28');
  assert.equal(b.stale, undefined);
  assert.equal(JSON.parse(redis.value).weekEnding, '2026-12-28');
});

test('bad query is still a 400 before any data lookup', async () => {
  const q = await getFuelSurcharge({ padd: '4', mpg: '6' }, { fetch: async () => fail(503), noRedis: true });
  assert.equal(q.http, 400);
});
