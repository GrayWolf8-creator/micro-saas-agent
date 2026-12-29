// Staged trucking lookups (Dec 28, 2026): keyless FMCSA carrier lookup + EIA regional diesel. No network: fetch is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCategory, MAX_RESOURCE_DESCRIPTION, categoryOf } from '../catalog.js';
import { _resetDieselCache } from '../diesel.js';
import {
  validCarrierQuery, normalizeDot, normalizeMc, validDieselQuery, parseSaferHtml, summarizeAuthority, evaluateInsurance,
  getCarrierLookup, getDieselRegion, _resetTruckCaches, saferUrl,
  CARRIER_PRICE_USD, DIESEL_LOOKUP_PRICE_USD, CARRIER_BLURB, DIESEL_LOOKUP_BLURB
} from '../lib/truck_lookups.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tags = s => s.replace(/\[(\/?)([a-z]+)\]/g, '<$1$2>');

// Fixtures follow the live public page/JSON shapes opened Dec 28, 2026. Tags are written with [ ] and converted.
const SAFER_FOUND = tags([
'[html][body][table]',
'[tr][td]The information below reflects the content of the FMCSA management information systems as of [b]12/26/2026[/b].[/td][/tr]',
'[tr][td]USDOT INFORMATION[/td][/tr]',
'[tr][td]Entity Type:[/td][td]CARRIER/BROKER[/td][/tr]',
'[tr][td]USDOT Status:[/td][td]ACTIVE[/td][/tr]',
'[tr][td]Out of Service Date:[/td][td]None[/td][/tr]',
'[tr][td]USDOT Number:[/td][td]44110[/td][/tr]',
'[tr][td]OPERATING AUTHORITY INFORMATION[/td][/tr]',
'[tr][td]Operating Authority Status:[/td][td]AUTHORIZED FOR:[/td][td]Motor Carrier of Property (Except Household Goods)[/td][td]Motor Carrier of Passengers[/td][td]For Licensing and Insurance details [a]click here.[/a][/td][/tr]',
'[tr][td]MC/MX/FF Number(s):[/td][td]MC-1515[/td][/tr]',
'[tr][td]COMPANY INFORMATION[/td][/tr]',
'[tr][td]Legal Name:[/td][td]GREYHOUND LINES INC[/td][/tr]',
'[tr][td]DBA Name:[/td][td]BOLT BUS[/td][/tr]',
'[tr][td]Power Units:[/td][td]683[/td][/tr]',
'[tr][td]Drivers:[/td][td]905[/td][/tr]',
'[tr][td]Total Inspections:[/td][td]792[/td][/tr]',
'[tr][td]Crashes reported to FMCSA by states for 24 months prior to: 12/26/2026[/td][/tr]',
'[tr][td]Crashes:[/td][/tr][tr][td]Type[/td][td]Fatal[/td][td]Injury[/td][td]Tow[/td][td]Total[/td][/tr]',
'[tr][td]Crashes[/td][td]4[/td][td]40[/td][td]27[/td][td]71[/td][/tr]',
'[tr][td]Review Information[/td][/tr]',
'[tr][td]Rating Date:[/td][td]07/08/2026[/td][td]Review Date:[/td][td]09/09/2026[/td][/tr]',
'[tr][td]Rating:[/td][td]Satisfactory[/td][td]Type:[/td][td]Non-Ratable[/td][/tr]',
'[/table][/body][/html]'].join('\n'));
const SAFER_NOT_FOUND = tags('[html][head][title]SAFER Web - Company Snapshot RECORD NOT FOUND[/title][/head][body]Record Not Found No records matching USDOT Number = 99999999 were found in the SAFER database.[/body][/html]');
const SAFER_INACTIVE = tags('[html][head][title]SAFER Web - Company Snapshot RECORD INACTIVE[/title][/head][body]Record Inactive The record matching USDOT Number = 1503746 is INACTIVE in the SAFER database.[/body][/html]');
const SAFER_NOT_AUTH = SAFER_FOUND.replace(tags('AUTHORIZED FOR:[/td][td]Motor Carrier of Property (Except Household Goods)[/td][td]Motor Carrier of Passengers[/td]'), tags('NOT AUTHORIZED[/td][td]*Please Note:[/td]'));

const MOTUS_44110 = [
  { docket_number: 'MC1515', usdot_number: '44110', op_auth_type: 'Motor Carrier of Passengers', op_auth_status: 'Active', min_cov_amount: '5000000.000000000000000000', bipd_file: '5000000.000000000000000000', bond_req: 'false', cargo_req: 'false', legal_name: 'GREYHOUND LINES INC', dba_name: 'BOLT BUS', bus_city: 'DALLAS', bus_state_code: 'TX' },
  { docket_number: 'MC1515', usdot_number: '44110', op_auth_type: 'Broker of Property (Except Household Goods)', op_auth_status: 'Inactive', min_cov_amount: '0.000000000000000000', bipd_file: '5000000.000000000000000000', bond_req: 'true', cargo_req: 'false', legal_name: 'GREYHOUND LINES INC', dba_name: 'BOLT BUS', bus_city: 'DALLAS', bus_state_code: 'TX' }
];
const INS_ROW = { docket_number: 'MC1515', usdot_number: '44110', ins_form_code: 'BMC-91X', ins_type_code: '1', max_cov_amount: '5000000.00', policy_no: 'AL-RRG-001022-01', effective_date: '20221031', insurance_company_name: 'BUS RISK RETENTION GROUP, INC', trans_date: '20221028' };
const INS_44110 = [INS_ROW, INS_ROW, INS_ROW];
const SMS_44110 = [{ dot_number: '44110', legal_name: 'GREYHOUND LINES INC', carrier_operation: 'A', hm_flag: 'false', pc_flag: 'true', phy_city: 'DALLAS', phy_state: 'TX', nbr_power_unit: '683', driver_total: '905' }];
const HIST_44110 = [{ docket_number: 'MC1515', usdot_number: '44110', op_auth_type: 'Motor Carrier of Passengers', op_auth_status: 'Active', reason: 'Reinstated', status_change_date: '20190204' }];
const EIA_HTML = tags([
'[p]Diesel Fuel Release Date: December 22, 2026[/p][p]Next Release Date: December 29, 2026[/p]',
'[table][caption]U.S. On-Highway Diesel Fuel Prices*(dollars per gallon)[/caption]',
'[tr][th][/th][th]12/07/26[/th][th]12/14/26[/th][th]12/21/26[/th][th]week ago[/th][/tr]',
'[tr][td]U.S.[/td][td]5.100[/td][td]5.015[/td][td]4.786[/td][td]-0.229[/td][/tr]',
'[tr][td]Midwest (PADD2)[/td][td]4.900[/td][td]4.828[/td][td]4.603[/td][td]-0.225[/td][/tr]',
'[tr][td]Rocky Mountain (PADD4)[/td][td]4.950[/td][td]4.892[/td][td]4.695[/td][td]-0.197[/td][/tr]',
'[/table]'].join('\n'));

function resp(body, status = 200, url = '') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, url, headers: { get: () => null }, text: async () => text };
}
function fakeFetch(overrides = {}, log = []) {
  return async (url) => {
    log.push(String(url));
    const u = String(url);
    const pick = (key, fallback) => {
      if (!(key in overrides)) return fallback;
      const v = overrides[key];
      return typeof v === 'function' ? v(u) : v;
    };
    if (u.startsWith('https://safer.fmcsa.dot.gov/')) return pick('safer', resp(SAFER_FOUND, 200, u));
    if (u.startsWith('https://www.eia.gov/')) return pick('eia', resp(EIA_HTML, 200, u));
    const meta = u.match(/api\/views\/([a-z0-9-]+)\.json/);
    if (meta) return pick('meta', resp({ rowsUpdatedAt: 1798439589 }, 200, u));
    const ds = (u.match(/resource\/([a-z0-9-]+)\.json/) || [])[1];
    const defaults = { 'b7hi-urve': MOTUS_44110, 'p9yb-q9bt': HIST_44110, 'c5y8-a4uz': INS_44110, 'p2mt-9ige': [], 'kjg3-diqy': SMS_44110 };
    if (ds) return pick(ds, resp(defaults[ds] ?? [], 200, u));
    throw new Error('unexpected url ' + u);
  };
}
const OPTS = { retryWaitMs: 0 };
test('USDOT and MC validation: bounds, digits only, one identifier', () => {
  assert.equal(normalizeDot('44110'), '44110');
  assert.equal(normalizeDot('00044110'), '44110');
  for (const bad of ['0', '123456789', 'abc', '44 110', '-5', '1e3', '44110;drop', '../etc', '']) assert.equal(normalizeDot(bad), null, bad);
  assert.deepEqual(normalizeMc('mc-1515'), { prefix: 'MC', digits: '1515' });
  assert.deepEqual(normalizeMc('1515'), { prefix: null, digits: '1515' });
  assert.deepEqual(normalizeMc('FF 123'), { prefix: 'FF', digits: '123' });
  for (const bad of ['MX', 'MC0', 'DOT44110', 'MC123456789', 'MC15/15']) assert.equal(normalizeMc(bad), null, bad);
  assert.ok(validCarrierQuery({}).error);
  assert.ok(validCarrierQuery({ dot: '44110', mc: 'MC1515' }).error);
  assert.deepEqual(validCarrierQuery({ dot: '44110' }), { kind: 'dot', dot: '44110' });
  assert.equal(validCarrierQuery({ mc: 'MX1515' }).mc.prefix, 'MX');
});

test('diesel region whitelist', () => {
  assert.deepEqual(validDieselQuery({}), { padd: 'padd4' });
  assert.deepEqual(validDieselQuery({ padd: '2' }), { padd: 'padd2' });
  assert.deepEqual(validDieselQuery({ padd: 'US' }), { padd: 'us' });
  for (const bad of ['6', 'padd9', 'california', 'script', 'x'.repeat(40)]) assert.ok(validDieselQuery({ padd: bad }).error, bad);
});

test('SAFER parser: found, not found, record inactive, not authorized', () => {
  const f = parseSaferHtml(SAFER_FOUND);
  assert.equal(f.kind, 'found');
  assert.equal(f.asOf, '2026-12-26');
  assert.equal(f.usdotStatus, 'ACTIVE');
  assert.equal(f.outOfServiceDate, null);
  assert.equal(f.operatingAuthority, 'AUTHORIZED');
  assert.deepEqual(f.authorizedFor, ['Motor Carrier of Property (Except Household Goods)', 'Motor Carrier of Passengers']);
  assert.deepEqual(f.dockets, ['MC1515']);
  assert.equal(f.legalName, 'GREYHOUND LINES INC');
  assert.deepEqual(f.safetyRating, { rating: 'Satisfactory', ratingDate: '2026-07-08', reviewDate: '2026-09-09' });
  assert.deepEqual(f.crashes, { fatal: 4, injury: 40, tow: 27, total: 71 });
  assert.equal(f.inspections.totalInspections, 792);
  assert.equal(parseSaferHtml(SAFER_NOT_FOUND).kind, 'not_found');
  assert.equal(parseSaferHtml(SAFER_INACTIVE).kind, 'record_inactive');
  assert.equal(parseSaferHtml(tags('[html]maintenance[/html]')).kind, 'unparsed');
  assert.notEqual(SAFER_NOT_AUTH, SAFER_FOUND);
  assert.equal(parseSaferHtml(SAFER_NOT_AUTH).operatingAuthority, 'NOT AUTHORIZED');
});

test('insurance: liability forms count, duplicates collapse, bond/cargo/unknown/unrelated/inactive do not', () => {
  const auth = summarizeAuthority(MOTUS_44110);
  assert.deepEqual(auth.dockets, ['MC1515']);
  assert.deepEqual(auth.activeDockets, ['MC1515']);
  assert.equal(auth.activeBrokerOrForwarder, false);
  const ev = evaluateInsurance(INS_44110, auth);
  assert.equal(ev.status, 'checked');
  assert.equal(ev.liabilityOnFile, true);
  assert.equal(ev.counted.length, 1);
  assert.equal(ev.counted[0].effectiveDate, '2022-10-31');
  const forms = evaluateInsurance([
    { docket_number: 'MC1515', ins_form_code: 'BMC-82' },
    { docket_number: 'MC1515', ins_form_code: 'BMC-84' },
    { docket_number: 'MC1515', ins_form_code: 'BMC-34' },
    { docket_number: 'MC1515', ins_form_code: 'BMC-99' },
    { docket_number: 'MC9999999', ins_form_code: 'BMC-91X' },
    { ins_form_code: 'BMC-91' }
  ], auth);
  assert.equal(forms.liabilityOnFile, true);
  assert.equal(forms.bondOnFile, false);
  const why = forms.ignored.map(r => r.ignoredBecause).sort();
  assert.deepEqual(why, ['bond_not_on_active_bond_authority', 'cargo_only_form', 'unknown_form', 'unrelated_or_missing_docket', 'unrelated_or_missing_docket']);
  assert.ok(forms.warnings.includes('MOTUS_BOND_FLAG_NOT_ON_ACTIVE_BOND_AUTHORITY'));
  assert.ok(forms.warnings.includes('MOTUS_INSURANCE_UNRELATED_DOCKET'));
  const brokerAuth = summarizeAuthority([{ docket_number: 'MC7', op_auth_type: 'Broker of Property (Except Household Goods)', op_auth_status: 'Active' }]);
  const bond = evaluateInsurance([{ docket_number: 'MC7', ins_form_code: 'BMC-85' }], brokerAuth);
  assert.equal(bond.bondOnFile, true);
  assert.equal(bond.liabilityOnFile, false);
  const inactive = summarizeAuthority([{ docket_number: 'MC1038038', op_auth_type: 'Motor Carrier of Property (Except Household Goods)', op_auth_status: 'Inactive' }]);
  const inact = evaluateInsurance([{ docket_number: 'MC1038038', ins_form_code: 'BMC-91X' }], inactive);
  assert.equal(inact.liabilityOnFile, false);
  assert.equal(inact.ignored[0].ignoredBecause, 'inactive_docket');
  const nod = evaluateInsurance([{ docket_number: 'MC1', ins_form_code: 'BMC-91X' }], summarizeAuthority([]));
  assert.equal(nod.status, 'unknown');
  assert.equal(nod.liabilityOnFile, null);
});

test('carrier lookup by USDOT: complete answer, sources listed, duplicates removed', async () => {
  _resetTruckCaches();
  const log = [];
  const out = await getCarrierLookup({ dot: '44110' }, { fetch: fakeFetch({}, log), retryWaitMs: 0 });
  assert.equal(out.status, 'ok', JSON.stringify(out).slice(0, 1500));
  assert.equal(out.verified, true);
  assert.equal(out.usdot, '44110');
  assert.equal(out.usdotStatus, 'ACTIVE');
  assert.equal(out.identity.legalName, 'GREYHOUND LINES INC');
  assert.equal(out.authority.anyActiveAuthority, true);
  assert.equal(out.insurance.liabilityOnFile, true);
  assert.equal(out.insurance.records.length, 1);
  assert.equal(out.outOfService.orders.activeOrder, false);
  assert.equal(out.safety.rating, 'Satisfactory');
  assert.equal(out.latestAuthorityChange, '2019-02-04');
  assert.equal(out.operations.passengerCarrier, true);
  for (const k of ['motusCarrier', 'motusAuthHist', 'motusInsur', 'oosOrders', 'smsCensus', 'safer']) assert.ok(out.sources[k].url.startsWith('https://'), k);
  assert.ok(log.every(u => /^https:\/\/(data\.transportation\.gov|safer\.fmcsa\.dot\.gov)\//.test(u)), log.join('\n'));
  assert.ok(log.every(u => !/webkey|api_key|apikey|token/i.test(u)));
});

test('carrier lookup by MC docket resolves the USDOT', async () => {
  _resetTruckCaches();
  const out = await getCarrierLookup({ mc: 'mc-1515' }, { fetch: fakeFetch(), ...OPTS });
  assert.equal(out.usdot, '44110');
  assert.equal(out.query.mc, 'MC1515');
  assert.equal(out.status, 'ok');
});

test('insurance source down: partial, insurance null, never no-insurance', async () => {
  _resetTruckCaches();
  const out = await getCarrierLookup({ dot: '44110' }, { fetch: fakeFetch({ 'c5y8-a4uz': resp({ message: 'Service unavailable' }, 503) }), ...OPTS });
  assert.equal(out.status, 'partial');
  assert.equal(out.verified, false);
  assert.equal(out.insurance.status, 'unavailable');
  assert.equal(out.insurance.liabilityOnFile, null);
  assert.ok(out.warnings.includes('MOTUS_INSURANCE_NOT_CHECKED'));
  assert.equal(out.sources.motusInsur.status, 'unavailable');
});

test('transient 503 is retried once', async () => {
  _resetTruckCaches();
  let n = 0;
  const flaky = fakeFetch({ 'b7hi-urve': () => (++n === 1 ? resp({}, 503) : resp(MOTUS_44110)) });
  const out = await getCarrierLookup({ dot: '44110' }, { fetch: flaky, ...OPTS });
  assert.equal(out.authority.status, 'checked');
  assert.equal(n, 2);
});

test('timeout on every source: structured unavailable error (not charged), no invented data', async () => {
  _resetTruckCaches();
  const boom = async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; };
  const out = await getCarrierLookup({ dot: '44110' }, { fetch: boom, ...OPTS });
  assert.ok(out.error);
  assert.equal(out.http, 503);
  assert.equal(out.sourceStatus.status, 'unavailable');
  assert.equal(out.sourceStatus.verified, false);
  assert.ok(out.sourceStatus.sources.safer.url.startsWith('https://safer.fmcsa.dot.gov/'));
});

test('not found only when sources answered and none has the carrier', async () => {
  _resetTruckCaches();
  const none = fakeFetch({ safer: resp(SAFER_NOT_FOUND), 'b7hi-urve': resp([]), 'p9yb-q9bt': resp([]), 'c5y8-a4uz': resp([]), 'p2mt-9ige': resp([]), 'kjg3-diqy': resp([]) });
  const nf = await getCarrierLookup({ dot: '99999999' }, { fetch: none, ...OPTS });
  assert.equal(nf.status, 'not_found', JSON.stringify(nf).slice(0, 800));
  assert.equal(nf.verified, false);
  _resetTruckCaches();
  const down = fakeFetch({ safer: resp(SAFER_NOT_FOUND), 'b7hi-urve': resp({}, 503), 'p9yb-q9bt': resp([]), 'c5y8-a4uz': resp([]), 'p2mt-9ige': resp([]), 'kjg3-diqy': resp([]) });
  const un = await getCarrierLookup({ dot: '99999999' }, { fetch: down, ...OPTS });
  assert.equal(un.http, 503);
  assert.equal(un.sourceStatus.status, 'unavailable');
});

test('SAFER Record Inactive with an active Motus docket: warning, USDOT status unknown, not called inactive', async () => {
  _resetTruckCaches();
  const f = fakeFetch({ safer: resp(SAFER_INACTIVE), 'b7hi-urve': resp([{ docket_number: 'MC564476', usdot_number: '1503746', op_auth_type: 'Motor Carrier of Property (Except Household Goods)', op_auth_status: 'Active', legal_name: 'CMM LOGISTICS INC' }]) });
  const out = await getCarrierLookup({ dot: '1503746' }, { fetch: f, ...OPTS });
  assert.equal(out.saferRecordInactive, true);
  assert.equal(out.usdotStatus, null);
  assert.ok(out.warnings.includes('SAFER_RECORD_INACTIVE'));
  assert.ok(out.warnings.includes('USDOT_STATUS_UNKNOWN'));
  assert.equal(out.authority.anyActiveAuthority, true);
});

test('cache: second call is cached; invalid input never fetches', async () => {
  _resetTruckCaches();
  const log = [];
  const f = fakeFetch({}, log);
  await getCarrierLookup({ dot: '44110' }, { fetch: f, ...OPTS });
  const n = log.length;
  const again = await getCarrierLookup({ dot: '44110' }, { fetch: f, ...OPTS });
  assert.equal(again.cached, true);
  assert.equal(log.length, n);
  const bad = await getCarrierLookup({ dot: 'abc' }, { fetch: f, ...OPTS });
  assert.equal(bad.http, 400);
  assert.equal(log.length, n);
});

test('upstream redirect to another host is refused', async () => {
  _resetTruckCaches();
  const f = fakeFetch({ safer: resp(SAFER_FOUND, 200, 'https://evil.example/x'), 'b7hi-urve': resp(MOTUS_44110, 200, 'https://evil.example/y') });
  const out = await getCarrierLookup({ dot: '44110' }, { fetch: f, ...OPTS });
  assert.equal(out.sources.safer.status, 'unavailable');
  assert.equal(out.sources.safer.error, 'unexpected_host');
  assert.equal(out.authority.status, 'unavailable');
});

test('SSRF: SAFER URL only carries validated digits', () => {
  assert.equal(saferUrl({ dot: '44110' }), 'https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=44110');
});

test('P7 Step 0: lookup code reads no env, no key, no webKey, no .env', () => {
  const src = readFileSync(path.join(ROOT, 'lib/truck_lookups.js'), 'utf8');
  assert.doesNotMatch(src, /process\.env/);
  assert.doesNotMatch(src, /webKey\s*[:=]|webkey=/i);
  assert.doesNotMatch(src, /qcmobile/i);
  assert.doesNotMatch(src, /\.env/);
  assert.doesNotMatch(src, /mobile\.fmcsa\.dot\.gov/);
});

test('regional diesel: region, week-over-week, gap vs U.S., all regions; invalid region 400; upstream down 503', async () => {
  _resetDieselCache();
  const out = await getDieselRegion({ padd: '2' }, { fetch: fakeFetch() });
  assert.equal(out.status, 'ok', JSON.stringify(out).slice(0, 500));
  assert.equal(out.region, 'Midwest (PADD2)');
  assert.equal(out.pricePerGallon, 4.603);
  assert.equal(out.weekOverWeek, -0.225);
  assert.equal(out.vsUsAverage, -0.183);
  assert.equal(out.weekEnding, '2026-12-21');
  assert.ok(out.allRegions.us && out.allRegions.padd4);
  const def = await getDieselRegion({}, { fetch: fakeFetch() });
  assert.equal(def.padd, 'padd4');
  assert.equal((await getDieselRegion({ padd: '6' }, { fetch: fakeFetch() })).http, 400);
  _resetDieselCache();
  // Since Dec 28, 2026 an EIA outage serves the saved/bundled snapshot (marked stale once a newer release was due).
  const down = await getDieselRegion({ padd: '4' }, { fetch: fakeFetch({ eia: resp('nope', 503) }) });
  assert.equal(down.http, undefined);
  assert.equal(down.status, 'ok');
  assert.equal(down.cached, true);
  assert.ok(down.pricePerGallon > 0);
  _resetDieselCache();
  const missing = await getDieselRegion({ padd: '5' }, { fetch: fakeFetch() });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.pricePerGallon, null);
});

test('descriptions with category stay within 500 chars; categories are specific; fuel category unchanged', () => {
  const c = withCategory('/api/truck/carrier', CARRIER_BLURB);
  const d = withCategory('/api/truck/diesel', DIESEL_LOOKUP_BLURB);
  assert.ok(c.length <= MAX_RESOURCE_DESCRIPTION, String(c.length));
  assert.ok(d.length <= MAX_RESOURCE_DESCRIPTION, String(d.length));
  assert.ok(!c.endsWith('...') && !d.endsWith('...'));
  assert.match(categoryOf('/api/truck/carrier'), /FMCSA carrier lookup/);
  assert.match(categoryOf('/api/truck/diesel'), /Diesel price/);
  assert.equal(categoryOf('/api/truck/fuel-surcharge'), 'Truck fuel: EIA diesel surcharge');
  assert.equal(CARRIER_PRICE_USD, '0.01');
  assert.equal(DIESEL_LOOKUP_PRICE_USD, '0.005');
});

function freePort() {
  return new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}

test('HTTP: 402 quotes, amounts, PAYMENT-REQUIRED header line under 7000 B, discovery parity, bad input with pass header is 400', async (t) => {
  const port = await freePort();
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', GOV_PREWARM: 'off', BRIEF_PREWARM: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => srv.kill());
  const base = 'http://127.0.0.1:' + port;
  await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('server did not start')), 20000); srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } }); });
  for (const [p, amount] of [['/api/truck/carrier?dot=44110', '10000'], ['/api/truck/carrier?dot=abc', '10000'], ['/api/truck/diesel?padd=4', '5000']]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 402, p);
    const h = r.headers.get('payment-required');
    assert.ok(h, p);
    const bytes = Buffer.byteLength('payment-required: ' + h + '\r\n');
    assert.ok(bytes < 7000, p + ' header line ' + bytes + ' B');
    const q = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
    assert.equal(q.accepts[0].amount, amount, p);
    assert.ok(q.resource.description.length <= 500, p);
  }
  for (const p of ['/api/truck/carrier?dot=abc', '/api/truck/carrier', '/api/truck/carrier?dot=1&mc=2', '/api/truck/diesel?padd=9']) {
    const r = await fetch(base + p, { headers: { 'X-GW8-Pass': 'gw8p_fake' } });
    assert.equal(r.status, 400, p);
    assert.match((await r.json()).note, /no payment was taken/);
  }
  const openapi = await (await fetch(base + '/openapi.json')).json();
  const disc = await (await fetch(base + '/.well-known/x402')).json();
  for (const p of ['/api/truck/carrier', '/api/truck/diesel']) {
    assert.ok(openapi.paths[p], 'openapi ' + p);
    assert.ok(disc.endpoints.some(e => e.path === p), 'x402 ' + p);
  }
  const card = await (await fetch(base + '/.well-known/mcp.json')).json();
  const tl = await (await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  const live = tl.result.tools.map(x => x.name);
  for (const n of ['get_carrier_lookup', 'get_regional_diesel', 'get_fuel_surcharge']) {
    assert.ok(card.tools.includes(n), 'card ' + n);
    assert.ok(live.includes(n), 'tools/list ' + n);
  }
  assert.deepEqual([...card.tools].sort(), [...live].sort());
  for (const doc of ['/agents.md', '/llms.txt']) {
    const text = await (await fetch(base + doc)).text();
    assert.ok(text.includes('/api/truck/carrier'), doc);
    assert.ok(text.includes('/api/truck/diesel'), doc);
    assert.ok(text.includes('/api/truck/fuel-surcharge'), doc);
  }
});
