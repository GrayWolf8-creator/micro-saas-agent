// test/genius_act.test.js — offline unit & HTTP tests for the GENIUS Act Stablecoin Readiness Check v1.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  evaluateGenius, getGeniusList, validGeniusSymbol, normalizeGeniusSymbol, geniusCountdown,
  geniusExampleBody, geniusCheckerPayload, loadGeniusData,
  GENIUS_PRICE_USD, GENIUS_LIST_PRICE_USD, GENIUS_BLURB, GENIUS_LIST_BLURB,
  GENIUS_SERVICE_NAME, GENIUS_LIST_SERVICE_NAME, GENIUS_STATUSES, GENIUS_DISCLAIMER,
} from '../lib/genius_act.js';
import { withCategory, MAX_RESOURCE_DESCRIPTION } from '../catalog.js';
import { normalizeRoute } from '../stats.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NOW = Date.parse('2026-12-23T22:00:00.000Z');
const COVERED = ['USDC', 'USDT', 'PYUSD', 'USDP', 'RLUSD', 'USDG', 'USAT', 'USDS', 'DAI', 'FDUSD', 'USDE', 'TUSD', 'USDB', 'OUSD'];

describe('GENIUS Act readiness engine (offline)', () => {
  test('prices, service names <= 32 chars, category descriptions <= 500 chars', () => {
    assert.equal(GENIUS_PRICE_USD, '0.01');
    assert.equal(GENIUS_LIST_PRICE_USD, '0.005');
    assert.ok(GENIUS_SERVICE_NAME.length <= 32);
    assert.ok(GENIUS_LIST_SERVICE_NAME.length <= 32);
    const d1 = withCategory('/api/genius-act/stablecoin/USDC', GENIUS_BLURB);
    const d2 = withCategory('/api/genius-act/stablecoins', GENIUS_LIST_BLURB);
    assert.ok(d1.length <= MAX_RESOURCE_DESCRIPTION, `detail desc too long: ${d1.length}`);
    assert.ok(d2.length <= MAX_RESOURCE_DESCRIPTION, `table desc too long: ${d2.length}`);
  });

  test('disclaimer is informational and never claims we audit or attest', () => {
    assert.match(GENIUS_DISCLAIMER, /Informational readiness check, not legal advice or official attestation/);
    for (const s of COVERED) {
      const r = evaluateGenius(s, { now: NOW });
      assert.equal(r.disclaimer, GENIUS_DISCLAIMER);
    }
  });

  test('symbol validation and normalization', () => {
    assert.deepEqual(validGeniusSymbol('usdc'), { ok: true, symbol: 'USDC' });
    assert.equal(validGeniusSymbol('USD₮').symbol, 'USDT');
    assert.equal(validGeniusSymbol('USDC/USD').symbol, 'USDC');
    assert.equal(validGeniusSymbol('TUSD').symbol, 'TUSD');
    assert.ok(validGeniusSymbol('bad!').error);
    assert.ok(validGeniusSymbol('').error);
    assert.ok(validGeniusSymbol('A'.repeat(16)).error);
    assert.equal(normalizeGeniusSymbol(' usa₮ '), 'USAT');
  });

  test('countdown to Jan 18, 2027 and key dates', () => {
    const cd = geniusCountdown(NOW);
    assert.equal(cd.effective_date, '2027-01-18');
    assert.equal(cd.days_until_effective, 26);
    assert.equal(cd.effective, false);
    assert.equal(geniusCountdown(Date.parse('2027-01-18T01:00:00Z')).days_until_effective, 0);
    assert.equal(geniusCountdown(Date.parse('2027-02-01T00:00:00Z')).effective, true);
    const dasp = cd.key_dates.find(k => k.cite === 'Sec. 3(b)(1)');
    assert.equal(dasp.date, '2028-07-18');
  });

  test('statuses follow issuer path and backing model; unverified stays UNKNOWN', () => {
    const st = s => evaluateGenius(s, { now: NOW }).status;
    for (const s of ['USDC', 'PYUSD', 'USDP', 'RLUSD', 'USAT']) assert.equal(st(s), 'US_ISSUER_APPROVAL_NOT_LISTED', s);
    for (const s of ['USDT', 'USDG', 'FDUSD']) assert.equal(st(s), 'FOREIGN_ISSUER_PATH', s);
    for (const s of ['USDS', 'DAI', 'USDE']) assert.equal(st(s), 'OUTSIDE_PAYMENT_STABLECOIN_MODEL', s);
    assert.equal(st('TUSD'), 'UNKNOWN');
    const foo = evaluateGenius('FOO', { now: NOW });
    assert.equal(foo.status, 'UNKNOWN');
    assert.equal(foo.covered, false);
    assert.equal(foo.issuer, null);
    for (const s of COVERED) assert.ok(GENIUS_STATUSES.includes(st(s)));
  });

  test('every covered coin has cited sources and every criterion carries a statute cite', () => {
    const data = loadGeniusData();
    assert.equal(data.statute.effective_date.date, '2027-01-18');
    assert.match(data.statute.source_url, /PLAW-119publ27/);
    for (const s of COVERED) {
      const r = evaluateGenius(s, { now: NOW });
      assert.ok(r.sources.length >= 2, `${s} sources`);
      for (const u of r.sources) assert.match(u, /^https:\/\//, `${s} source ${u}`);
      assert.ok(r.criteria.length >= 9, `${s} criteria`);
      for (const c of r.criteria) assert.match(c.cite, /^Sec\. /, `${s} ${c.id} cite`);
      assert.ok(r.watchouts.length >= 1);
    }
  });

  test('USDT reserve screen flags categories not on the Sec. 4(a)(1)(A) list; USDC reports none', () => {
    const usdt = evaluateGenius('USDT', { now: NOW });
    assert.equal(usdt.reserves.screen, 'NON_LISTED_CATEGORIES_REPORTED');
    assert.ok(usdt.reserves.non_listed_categories_reported.some(x => /gold/i.test(x)));
    assert.ok(usdt.reserves.non_listed_categories_reported.some(x => /bitcoin/i.test(x)));
    const rc = usdt.criteria.find(c => c.id === 'reserves_1to1');
    assert.equal(rc.finding, 'NON_LISTED_CATEGORIES_REPORTED');
    assert.equal(rc.cite, 'Sec. 4(a)(1)(A)');
    assert.equal(evaluateGenius('USDC', { now: NOW }).reserves.screen, 'NO_NON_LISTED_CATEGORY_REPORTED');
  });

  test('trust bank charters are not recorded as GENIUS permitted-issuer approvals', () => {
    const data = loadGeniusData();
    assert.equal(data.statute.occ_public_applications.approvals_listed, 0);
    for (const s of ['USDC', 'PYUSD', 'USDP', 'RLUSD', 'USAT']) {
      assert.equal(data.stablecoins[s].genius_approval.status, 'NOT_LISTED_AS_APPROVED');
    }
  });

  test('Bridge stablecoins USDB and OUSD are covered and list Bridge Building Inc. as issuer', () => {
    const data = loadGeniusData();
    for (const [sym, name] of [['USDB', 'USDBridge'], ['OUSD', 'Open USD']]) {
      const r = evaluateGenius(sym, { now: NOW });
      assert.equal(r.covered, true, sym);
      assert.equal(r.name, name, sym);
      assert.equal(r.status, 'UNKNOWN', sym + ' issuer path is UNKNOWN while BBI state of formation is unverified');
      assert.equal(r.issuer.name, 'Bridge Building Inc. (BBI)', sym);
      assert.equal(r.issuer.formed_in_us, null, sym);
      assert.match(r.issuer.regulator_note, /state of formation was not verified from the opened primary sources/, sym);
      assert.equal(r.issuer.genius_approval.status, 'NOT_LISTED_AS_APPROVED', sym);
      assert.equal(r.yield.issuer_pays_holder_yield, false, sym);
      assert.ok(r.sources.some(u => /bridge\.xyz|joinopenstandard\.com/.test(u)), sym + ' cites a Bridge or Open Standard source');
      assert.ok(r.sources.includes(data.statute.occ_public_applications.source_url), sym + ' cites OCC GENIUS list');
      assert.equal(evaluateGenius(sym.toLowerCase(), { now: NOW }).symbol, sym);
      assert.ok(GENIUS_BLURB.includes(sym), 'blurb lists ' + sym);
    }
    const list = getGeniusList({ now: NOW });
    for (const sym of ['USDB', 'OUSD']) assert.ok(list.stablecoins.some(r => r.symbol === sym), 'table lists ' + sym);
    const teaser = geniusCheckerPayload('usdb', { now: NOW });
    assert.equal(teaser.symbol, 'USDB');
    assert.equal(teaser.teaser, true);
    for (const k of ['criteria', 'reserves', 'reserve_reporting', 'yield', 'sources', 'statute']) assert.equal(k in teaser, false, 'USDB teaser omits ' + k);
  });

  test('Bridge National Trust Bank OCC trust charter is not a GENIUS Act permitted-issuer approval', () => {
    const data = loadGeniusData();
    assert.match(data.policy, /national trust bank charter is NOT recorded as a GENIUS Act permitted payment stablecoin issuer approval/);
    assert.equal(data.statute.occ_public_applications.approvals_listed, 0);
    const apps = data.statute.occ_public_applications.applications;
    assert.deepEqual(apps.map(a => a.applicant).sort(), ['1MONEY USA, INC.', 'Anzens, Inc.']);
    assert.ok(apps.every(a => a.status === 'Pending'));
    assert.ok(!apps.some(a => /bridge/i.test(a.applicant)), 'Bridge is not an OCC GENIUS applicant on the checked list');
    for (const sym of ['USDB', 'OUSD']) {
      const c = data.stablecoins[sym];
      assert.equal(c.genius_approval.status, 'NOT_LISTED_AS_APPROVED', sym);
      assert.notEqual(c.genius_approval.status, 'APPROVED', sym);
      assert.notEqual(evaluateGenius(sym, { now: NOW }).status, 'US_ISSUER_APPROVED', sym);
      assert.notEqual(evaluateGenius(sym, { now: NOW }).status, 'US_ISSUER_APPROVAL_NOT_LISTED', sym + ' trust charter is not turned into a U.S. issuer finding');
      assert.equal(c.issuer.formed_in_us, null, sym);
      assert.match(c.issuer.regulator_note, /trust bank charter, not a listed GENIUS Act permitted-issuer approval/, sym);
      assert.ok(c.issuer.sources.includes('https://www.occ.gov/topics/charters-and-licensing/interpretations-and-actions/2026/cd1365.pdf'), sym + ' cites OCC CD #1365');
      assert.ok(c.watchouts.some(w => /trust bank charter, not a GENIUS Act permitted-issuer approval/.test(w)), sym);
    }
    const bridge = data.statute.implementation_status.find(e => /Bridge National Trust Bank/.test(e.fact) && e.date === '2026-12-18');
    assert.ok(bridge, 'implementation status records the Dec 18, 2026 Bridge charter approval');
    assert.match(bridge.fact, /not a GENIUS Act permitted-issuer approval/);
  });

  test('xUSD (Bridge white-label variants) is not a covered symbol', () => {
    const r = evaluateGenius('XUSD', { now: NOW });
    assert.equal(r.covered, false);
    assert.equal(r.status, 'UNKNOWN');
  });

  test('table lists all covered coins; example is a static sample', () => {
    const list = getGeniusList({ now: NOW });
    assert.equal(list.count, COVERED.length);
    assert.deepEqual(list.stablecoins.map(r => r.symbol), COVERED);
    assert.equal(list.countdown.days_until_effective, 26);
    const ex = geniusExampleBody();
    assert.equal(ex.sample_not_live, true);
    assert.equal(ex.signal.symbol, 'USDC');
    const chk = geniusCheckerPayload(null, { now: NOW });
    assert.equal(chk.free_web_checker, true);
    assert.equal(chk.covered.length, COVERED.length);
    assert.equal(chk.teaser, true);
    for (const c of chk.covered) assert.deepEqual(Object.keys(c).sort(), ['name', 'symbol']);
    for (const k of ['key_dates', 'implementation_status', 'status_labels', 'occ_public_applications']) assert.equal(k in chk, false, 'free list omits ' + k);
    assert.equal(geniusCheckerPayload('pyusd', { now: NOW }).symbol, 'PYUSD');
    assert.ok(geniusCheckerPayload('bad!', { now: NOW }).error);
  });

  test('free checker teaser omits paid-only fields; paid detail keeps the full breakdown', () => {
    const PAID_ONLY = ['criteria', 'reserves', 'reserve_reporting', 'yield', 'sources', 'statute', 'engine', 'as_of_utc'];
    for (const sym of COVERED) {
      const t = geniusCheckerPayload(sym, { now: NOW });
      assert.equal(t.teaser, true, sym);
      for (const k of PAID_ONLY) assert.equal(k in t, false, sym + ' teaser omits ' + k);
      assert.ok(t.watchouts.length <= 2, sym + ' teaser shows at most 2 watchouts');
      assert.equal(typeof t.status, 'string');
      assert.equal(typeof t.issuer.name === 'string' || t.issuer.name === null, true);
      assert.equal(typeof t.issuer.path, 'string');
      assert.deepEqual(Object.keys(t.issuer).sort(), ['name', 'path']);
      assert.equal(typeof t.reserve_summary_headline, 'string');
      assert.equal(t.countdown.effective_date, '2027-01-18');
      assert.equal(t.upgrade.full_detail.path, '/api/genius-act/stablecoin/{symbol}');
      assert.equal(t.upgrade.full_detail.price_usd, '0.01');
      const full = evaluateGenius(sym, { now: NOW });
      for (const k of PAID_ONLY) assert.equal(k in full, true, sym + ' paid detail keeps ' + k);
      assert.ok(Array.isArray(full.criteria) && full.criteria.length >= 4, sym);
      assert.ok(full.criteria.every(c => c.cite && c.title && c.finding), sym);
    }
  });

  test('stats normalizeRoute maps GENIUS Act routes', () => {
    assert.equal(normalizeRoute('GET', '/api/genius-act/stablecoin/USDC'), 'GET /api/genius-act/stablecoin/:symbol');
    assert.equal(normalizeRoute('GET', '/api/genius-act/stablecoins'), 'GET /api/genius-act/stablecoins');
  });
});

describe('GENIUS Act HTTP routes, 402 headers (< 7,000 B), free checker, and discovery', () => {
  test('routes, header sizes, free example, web page, discovery surfaces', async (t) => {
    const PORT = 49800 + Math.floor(Math.random() * 150);
    const BASE = 'http://127.0.0.1:' + PORT;
    const srv = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, PORT: String(PORT), NODE_ENV: 'test', BRIEF_PREWARM: 'off', GOV_PREWARM: 'off' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => srv.kill());
    await new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error('server did not start')), 20000);
      srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } });
    });

    const ex = await (await fetch(BASE + '/api/genius-act/example')).json();
    assert.equal(ex.sample_not_live, true);
    assert.equal(ex.signal.symbol, 'USDC');

    for (const [p, amount] of [['/api/genius-act/stablecoin/USDC', '10000'], ['/api/genius-act/stablecoin/usdt', '10000'], ['/api/genius-act/stablecoins', '5000']]) {
      const r = await fetch(BASE + p);
      assert.equal(r.status, 402, p);
      const h = r.headers.get('payment-required');
      assert.ok(h, 'PAYMENT-REQUIRED header present on ' + p);
      const bytes = Buffer.byteLength('payment-required: ' + h + '\r\n');
      assert.ok(bytes < 7000, `${p} header line too large: ${bytes} bytes`);
      const decoded = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
      assert.equal(decoded.accepts[0].amount, amount, p);
      assert.ok(decoded.resource.description.length <= 500, p);
      const body = await r.json();
      assert.equal(body.freeExample.sample_not_live, true);
    }

    const chk = await fetch(BASE + '/api/genius-act/check?symbol=USDT');
    assert.equal(chk.status, 200);
    const chkBody = await chk.json();
    assert.equal(chkBody.status, 'FOREIGN_ISSUER_PATH');
    assert.equal(chkBody.teaser, true);
    for (const k of ['criteria', 'reserves', 'reserve_reporting', 'yield', 'sources', 'statute']) assert.equal(k in chkBody, false, 'HTTP teaser omits ' + k);
    assert.ok(chkBody.watchouts.length <= 2);
    assert.equal(chkBody.upgrade.full_detail.price_usd, '0.01');
    assert.match(JSON.stringify(chkBody), /\$0\.01|0\.01/);
    assert.equal((await fetch(BASE + '/api/genius-act/check?symbol=bad!')).status, 400);
    const lst = await (await fetch(BASE + '/api/genius-act/check')).json();
    assert.equal(lst.covered.length, COVERED.length);
    assert.equal(lst.teaser, true);
    assert.equal('key_dates' in lst, false);
    assert.equal('implementation_status' in lst, false);

    const page = await fetch(BASE + '/genius-act');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    const html = await page.text();
    assert.match(html, /GENIUS Act Stablecoin Readiness Check/);
    assert.match(html, /not legal advice or official attestation/);
    assert.match(html, /\/api\/genius-act\/stablecoin\/\{symbol\}/);

    const [home, x402, openapi, llms, agents, pay] = await Promise.all([
      fetch(BASE + '/').then(r => r.json()),
      fetch(BASE + '/.well-known/x402').then(r => r.json()),
      fetch(BASE + '/openapi.json').then(r => r.json()),
      fetch(BASE + '/llms.txt').then(r => r.text()),
      fetch(BASE + '/agents.md').then(r => r.text()),
      fetch(BASE + '/pay.html').then(r => r.text()),
    ]);
    assert.ok(home.tiers.research.paid.some(p => p.path === '/api/genius-act/stablecoin/{symbol}'));
    assert.ok(home.tiers.research.paid.some(p => p.path === '/api/genius-act/stablecoins'));
    assert.equal(x402.geniusAct.priceUsd, GENIUS_PRICE_USD);
    assert.equal(x402.geniusActTable.priceUsd, GENIUS_LIST_PRICE_USD);
    assert.ok(openapi.paths['/api/genius-act/stablecoin/{symbol}']);
    assert.ok(openapi.paths['/api/genius-act/stablecoins']);
    assert.match(llms, /\/api\/genius-act\/stablecoin\/\{symbol\}/);
    assert.match(agents, /\/api\/genius-act\/stablecoin\/\{symbol\}/);
    assert.match(pay, /\/api\/genius-act\/stablecoin\/USDC/);
  });
});
