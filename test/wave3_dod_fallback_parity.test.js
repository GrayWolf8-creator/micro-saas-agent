// Wave 3 (staged) tests: DoD USAspending fallback + discovery parity for the 747dba8 v2 routes.
// Offline: global fetch is stubbed; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mapUsaspendingDodRow, fetchDodUsaspending, USASPENDING_TX_API } from '../dod.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch;

const usaRow = (o = {}) => ({
  'Award ID': 'W912DQ22F3069', 'Recipient Name': 'LOCKHEED MARTIN CORP', 'Action Date': '2026-12-15', 'Transaction Amount': 250000,
  'Awarding Agency': 'Department of Defense', 'Awarding Sub Agency': 'Department of the Army', 'Transaction Description': 'TEST',
  'Mod': 'P00001', generated_internal_id: 'CONT_AWD_X', ...o,
});
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('mapUsaspendingDodRow maps fields, skips $0 / negative / nameless rows', () => {
  const m = mapUsaspendingDodRow(usaRow());
  assert.equal(m.company, 'LOCKHEED MARTIN CORP');
  assert.equal(m.amountUsd, 250000);
  assert.equal(m.fallbackSource, 'usaspending-dod');
  assert.deepEqual(m.contractNumbers, ['W912DQ22F3069']);
  assert.equal(m.link, 'https://www.usaspending.gov/award/CONT_AWD_X');
  assert.equal(mapUsaspendingDodRow(usaRow({ 'Transaction Amount': 0 })), null);
  assert.equal(mapUsaspendingDodRow(usaRow({ 'Transaction Amount': -5 })), null);
  assert.equal(mapUsaspendingDodRow(usaRow({ 'Recipient Name': null })), null);
});

test('fetchDodUsaspending posts a DoD action_date query, pages, and keeps DoD rows only', async () => {
  const calls = [];
  const fake = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    const page = JSON.parse(opts.body).page;
    if (page === 1) return jsonRes(200, { results: [usaRow(), usaRow({ 'Awarding Agency': 'Department of Energy' }), usaRow({ 'Transaction Amount': 0 })], page_metadata: { hasNext: true } });
    return jsonRes(200, { results: [usaRow({ 'Award ID': 'N0002' })], page_metadata: { hasNext: false } });
  };
  const r = await fetchDodUsaspending(14, Date.UTC(2026, 11, 23, 12), fake);
  assert.equal(calls[0].url, USASPENDING_TX_API);
  assert.equal(calls[0].body.filters.agencies[0].name, 'Department of Defense');
  assert.equal(calls[0].body.filters.time_period[0].date_type, 'action_date');
  assert.deepEqual([calls[0].body.filters.time_period[0].start_date, calls[0].body.filters.time_period[0].end_date], ['2026-12-09', '2026-12-23']);
  assert.equal(calls.length, 2);
  assert.equal(r.rows.length, 2);
  assert.equal(r.truncated, false);
});

test('fetchDodUsaspending throws with status on non-200 (caller stays unavailable)', async () => {
  await assert.rejects(() => fetchDodUsaspending(14, Date.now(), async () => jsonRes(503, {})), e => e.status === 503);
});

// ---- gov.js integration with stubbed upstreams ----
function stubFetch({ warArticles = 403, fallback = 'ok' } = {}) {
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    seen.push({ u, body: opts.body ? String(opts.body) : '' });
    if (u.includes('war.gov') && u.includes('RSS')) {
      return new Response('<rss><channel><item><title>Contracts for Dec. 23, 2026</title><link>https://www.war.gov/News/Contracts/Contract/Article/1/contracts-for-dec-23-2026/</link></item></channel></rss>', { status: 200 });
    }
    if (u.includes('war.gov')) {
      if (warArticles !== 200) return new Response('Access Denied', { status: warArticles });
      return new Response('<div class="body"><p><strong>ARMY</strong></p><p>Lockheed Martin Corp., Bethesda, Maryland, was awarded a $50,000,000 contract. W912DQ22F3069.</p></div>', { status: 200 });
    }
    if (u === USASPENDING_TX_API) {
      const body = JSON.parse(opts.body);
      if (body.filters.agencies) {
        if (fallback === 'fail') return jsonRes(500, {});
        return jsonRes(200, { results: [usaRow(), usaRow({ 'Recipient Name': 'SOME PRIVATE FIRM LLC', 'Award ID': 'HQ0001' })], page_metadata: { hasNext: false } });
      }
      return jsonRes(200, { results: [], page_metadata: { hasNext: false } });
    }
    return realFetch(url, opts);
  };
  return seen;
}

test('gov: war.gov 403 -> USAspending DoD fallback rows, labelled, ticker-mapped', async () => {
  const gov = await import('../gov.js?case=fallback');
  const seen = stubFetch({ warArticles: 403, fallback: 'ok' });
  try {
    const out = await gov.getGovContracts({});
    assert.equal(out.sourceStatus.dodAnnouncements, 'fallback-usaspending');
    assert.equal(out.dodUnavailableReason, 'HTTP 403');
    assert.equal(out.dodFallback.rows, 2);
    const fb = out.awards.filter(a => a.source === 'usaspending-dod-fallback');
    assert.equal(fb.length, 1);
    assert.equal(fb[0].ticker, 'LMT');
    assert.equal(out.otherLargeDodAwards.length, 1);
    assert.equal(out.otherLargeDodAwards[0].source, 'usaspending-dod-fallback');
    assert.ok(out.notes.some(n => n.includes('usaspending-dod-fallback')));
    assert.ok(out.sources.some(s => s.includes('DoD fallback')));
    assert.ok(seen.some(x => x.u === USASPENDING_TX_API && x.body.includes('Department of Defense')));
    const st = await gov.getGovStatus();
    assert.equal(st.sourceStatus.dodAnnouncements, 'fallback-usaspending');
    assert.match(st.dodNote, /USAspending\.gov fallback/);
  } finally { globalThis.fetch = realFetch; }
});

test('gov: war.gov 403 and fallback fails -> unavailable, nothing invented', async () => {
  const gov = await import('../gov.js?case=bothfail');
  stubFetch({ warArticles: 403, fallback: 'fail' });
  try {
    const out = await gov.getGovContracts({});
    assert.equal(out.sourceStatus.dodAnnouncements, 'unavailable');
    assert.equal(out.dodFallbackError, 'HTTP 500');
    assert.equal(out.awards.filter(a => String(a.source).includes('dod')).length, 0);
    assert.equal(out.dodAwardsParsed, 0);
  } finally { globalThis.fetch = realFetch; }
});

test('gov: war.gov OK -> announcements used, fallback not called', async () => {
  const gov = await import('../gov.js?case=ok');
  const seen = stubFetch({ warArticles: 200 });
  try {
    const out = await gov.getGovContracts({});
    assert.equal(out.sourceStatus.dodAnnouncements, 'ok');
    assert.ok(out.awards.some(a => a.source === 'dod-announcement'));
    assert.equal(out.dodFallback, undefined);
    const usaDodCalls = seen.filter(x => x.u === USASPENDING_TX_API && x.body.includes('Department of Defense')).length;
    assert.equal(usaDodCalls, 0);
  } finally { globalThis.fetch = realFetch; }
});

// ---- discovery parity ----
// Ask the OS for a free port (listen on port 0, then release it). Avoids random-port collisions with
// other test files' fixed ranges and the ephemeral range, which caused intermittent ECONNREFUSED.
function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

function boot(t, port) {
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', GOV_PREWARM: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => srv.kill());
  return new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('server did not start')), 20000);
    srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res('http://127.0.0.1:' + port); } });
  });
}

const V2 = ['/api/gatekeeper/{symbol}', '/api/genius-act/stablecoin/{symbol}', '/api/genius-act/stablecoins', '/api/landmine/{symbol}', '/api/landmine/calendar'];
const V2_TOOLS = ['get_pretrade_gatekeeper', 'get_genius_act_stablecoin', 'get_genius_act_table', 'get_landmine_verdict', 'get_landmine_calendar'];

test('discovery parity: v2 routes in openapi, /.well-known/x402, MCP tools/list and the mcp.json card; header < 8190 B', async (t) => {
  const base = await boot(t, await freePort());
  const openapi = await (await fetch(base + '/openapi.json')).json();
  const disc = await (await fetch(base + '/.well-known/x402')).json();
  const card = await (await fetch(base + '/.well-known/mcp.json')).json();
  const tl = await (await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  const live = tl.result.tools.map(x => x.name);
  const discPaths = disc.endpoints.map(e => e.path);
  for (const p of V2) {
    assert.ok(openapi.paths[p], 'openapi ' + p);
    assert.ok(discPaths.includes(p), 'x402 discovery ' + p);
  }
  for (const n of V2_TOOLS) {
    assert.ok(live.includes(n), 'MCP tools/list ' + n);
    assert.ok(card.tools.includes(n), 'mcp.json card ' + n);
  }
  // Card lists exactly the tools the MCP server registers.
  assert.deepEqual([...card.tools].sort(), [...live].sort());
  assert.deepEqual(card.tools, JSON.parse(readFileSync(path.join(ROOT, 'mcp.json'), 'utf8')).tools);
  // Human landmine page is public.
  assert.equal((await fetch(base + '/landmine')).status, 200);
  // Every paid route: 402 and PAYMENT-REQUIRED header strictly under 8,190 bytes.
  const concrete = p => p.replace('{symbol}', 'ONDO').replace('{chain}', 'base').replace('{address}', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  let max = 0, checked = 0;
  for (const e of disc.endpoints) {
    const r = await fetch(base + concrete(e.path), { method: e.method, headers: e.method === 'POST' ? { 'content-type': 'application/json' } : undefined, body: e.method === 'POST' ? '{}' : undefined });
    assert.equal(r.status, 402, e.method + ' ' + e.path);
    const h = r.headers.get('payment-required');
    assert.ok(h, 'header ' + e.path);
    const bytes = Buffer.byteLength(h, 'utf8');
    max = Math.max(max, bytes);
    assert.ok(bytes < 8190, e.path + ' header ' + bytes + ' B');
    checked++;
  }
  assert.ok(checked >= 39, 'checked ' + checked);
  t.diagnostic('paid routes checked: ' + checked + ', largest PAYMENT-REQUIRED: ' + max + ' B');
});

