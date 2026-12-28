// Bandwidth patch tests: 402 gzip, and the tiered repeat unpaid-quote limiter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientIp, compactChallenge, isExemptRequest, noteQuote, notePaid, recentlyPaid, routeKey, uaTier, bandwidthCounters, _resetQuoteLimitStore, _quoteLimitStoreSize } from '../bandwidth.js';

async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function boot(t, extraEnv = {}) {
  const port = await freePort();
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', BRIEF_PREWARM: 'off', GOV_PREWARM: 'off', GW8_BANDWIDTH_LOG_SEC: '0', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (srv.exitCode === null) srv.kill(); });
  await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('server did not start')), 20000); srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } }); });
  return { base: 'http://127.0.0.1:' + port, port };
}

// Raw HTTP so gzip bodies and ETag/Content-Length are seen exactly as sent (fetch decodes gzip).
function raw(port, p, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'accept-encoding': 'identity', ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function decodePR(h) { return JSON.parse(Buffer.from(h['payment-required'], 'base64').toString('utf8')); }

test('client IP: CF-Connecting-IP first, then True-Client-IP, then XFF hop before Render proxy, never leftmost spoof', () => {
  assert.equal(clientIp({ headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }, socket: { remoteAddress: '10.0.0.1' } }), '198.51.100.7');
  assert.equal(clientIp({ headers: { 'true-client-ip': '198.51.100.8' }, socket: { remoteAddress: '10.0.0.1' } }), '198.51.100.8');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.5, 10.1.1.1' }, socket: { remoteAddress: '10.0.0.1' } }), '203.0.113.5');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.6' }, socket: { remoteAddress: '10.0.0.1' } }), '203.0.113.6');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');
});

test('UA tiers reuse classifyUA: monitors strict, raw libs and empty UA gentle, directories and checkers exempt', () => {
  for (const ua of ['x402-generic-monitor/1.0', 'lumiere-paycheck-prober', 'carbonmonitor', 'x402-observer/2', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'toolvetprobe', 'agent402']) assert.equal(uaTier(ua), 'monitor', ua);
  for (const ua of ['python-urllib/3.12', 'Go-http-client/2.0', 'okhttp/4.12', '', 'curl/8.5', 'Mozilla/5.0', 'axios/1.7']) assert.equal(uaTier(ua), 'other', ua);
  for (const ua of ['bazaar-crawler/1', 'UptimeRobot/2.0', 'gw8-sentry-health/1.0', 'x402scan/1.0', 'PayAPI Market indexer', 'Glama-Indexer/1.0']) assert.equal(uaTier(ua), 'exempt', ua);
});

test('exemptions: payment headers, pass, tx, marketplace, health, uptime, bazaar, sentry checker, directory indexers', () => {
  const base = { method: 'GET', path: '/api/regime', headers: {}, query: {} };
  assert.equal(isExemptRequest(base), false);
  for (const h of ['payment-signature', 'x-payment', 'x-gw8-pass', 'x-payment-tx']) assert.equal(isExemptRequest({ ...base, headers: { [h]: 'x' } }), true, h);
  assert.equal(isExemptRequest({ ...base, query: { tx: '0xabc' } }), true);
  assert.equal(isExemptRequest({ ...base, path: '/mkt/rapidapi/regime' }), true);
  assert.equal(isExemptRequest({ ...base, path: '/mkt/apify/regime' }), true);
  assert.equal(isExemptRequest({ ...base, path: '/health' }), true);
  assert.equal(isExemptRequest({ ...base, path: '/api/ready' }), true);
  assert.equal(isExemptRequest({ ...base, method: 'OPTIONS' }), true);
  for (const ua of ['UptimeRobot/2.0', 'bazaar-crawler/1', 'gw8-sentry-health/1.0', 'Better-Stack', 'x402scan', 'payapi.market', 'glama.ai']) assert.equal(isExemptRequest({ ...base, headers: { 'user-agent': ua } }), true, ua);
});

test('route key uses the stats route template so :symbol and :address routes are not split', () => {
  assert.equal(routeKey({ method: 'GET', path: '/api/coin/BTC' }), 'GET /api/coin/:symbol');
  assert.equal(routeKey({ method: 'GET', path: '/api/coin/ETH' }), 'GET /api/coin/:symbol');
  assert.equal(routeKey({ method: 'GET', path: '/api/verdict/base/0x1234567890abcdef1234567890abcdef12345678' }), 'GET /api/verdict/:chain/:address');
  assert.equal(routeKey({ method: 'GET', path: '/api/landmine/ONDO' }), 'GET /api/landmine/:symbol');
  assert.equal(routeKey({ method: 'GET', path: '/api/flows/SOL' }), 'GET /api/flows/:symbol');
});

test('limiter store stays bounded', () => {
  _resetQuoteLimitStore();
  const cfg = { monitorPerRoute: 3, monitorPerClient: 6, otherPerRoute: 8, otherPerClient: 24, windowMs: 86400000, maxClients: 50 };
  for (let i = 0; i < 500; i++) noteQuote('10.0.' + Math.floor(i / 250) + '.' + (i % 250), 'GET /api/regime', Date.now(), cfg, 'other');
  assert.ok(_quoteLimitStoreSize() <= 50, 'size ' + _quoteLimitStoreSize());
  _resetQuoteLimitStore();
});

test('recently paid client is remembered, then expires', () => {
  _resetQuoteLimitStore();
  const cfg = { paidExemptMs: 1000, maxClients: 50 };
  const t0 = 1_000_000;
  assert.equal(recentlyPaid('203.0.113.9', t0, cfg), false);
  notePaid('203.0.113.9', t0, cfg);
  assert.equal(recentlyPaid('203.0.113.9', t0 + 500, cfg), true);
  assert.equal(recentlyPaid('203.0.113.9', t0 + 1000, cfg), false);
  _resetQuoteLimitStore();
});

test('compact challenge keeps version, error, resource and accepts exactly', () => {
  const full = { x402Version: 2, error: 'PAYMENT_REQUIRED', resource: { url: 'u' }, accepts: [{ amount: '1' }], extensions: { bazaar: {} } };
  assert.deepEqual(compactChallenge(full), { x402Version: 2, error: 'PAYMENT_REQUIRED', resource: { url: 'u' }, accepts: [{ amount: '1' }] });
});

test('402 gzip when origin sees gzip; decoded body identical; identity unchanged; under-limit keeps ETag', async (t) => {
  const { port } = await boot(t);
  const ident = await raw(port, '/api/agent');
  assert.equal(ident.status, 402);
  assert.equal(ident.headers['content-encoding'], undefined);
  assert.ok(ident.headers.etag, 'under-limit identity 402 keeps its ETag');
  assert.equal(Number(ident.headers['content-length']), ident.body.length);
  for (const ae of ['gzip, deflate', 'gzip, deflate, br', 'br, gzip']) {
    const gz = await raw(port, '/api/agent', { 'accept-encoding': ae });
    assert.equal(gz.status, 402, ae);
    assert.equal(gz.headers['content-encoding'], 'gzip', ae);
    assert.deepEqual(zlib.gunzipSync(gz.body), ident.body, ae);
    assert.equal(Number(gz.headers['content-length']), gz.body.length);
    assert.equal(gz.headers.etag, undefined, 'gzip changes the body, so ETag is dropped');
    assert.equal(gz.headers['payment-required'], ident.headers['payment-required'], 'PAYMENT-REQUIRED unchanged');
    assert.match(gz.headers.vary || '', /accept-encoding/i);
  }
  const brOnly = await raw(port, '/api/agent', { 'accept-encoding': 'br' });
  assert.equal(brOnly.headers['content-encoding'], undefined, 'no gzip for a client that only accepts br');
  const ok = await raw(port, '/api/sample', { 'accept-encoding': 'gzip' });
  assert.equal(ok.headers['content-encoding'], undefined, 'non-402 responses are not touched by the origin');
});

test('gzip-only mode gzips only when origin sees gzip without br', async (t) => {
  const { port } = await boot(t, { GW8_402_GZIP_MODE: 'gzip-only' });
  const br = await raw(port, '/api/agent', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.headers['content-encoding'], undefined);
  assert.ok(br.headers.etag);
  const gz = await raw(port, '/api/agent', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
});

test('monitor UA: a few full quotes per route per day, then compact; symbols share one route counter', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_MONITOR_PER_ROUTE: '3', GW8_QUOTE_MONITOR_PER_CLIENT: '50' });
  const a = { 'cf-connecting-ip': '198.51.100.20', 'user-agent': 'x402-generic-monitor/1.0' };
  const first = await raw(port, '/api/coin/BTC', a);
  assert.equal(first.status, 402);
  const fullPR = decodePR(first.headers);
  for (const sym of ['ETH', 'SOL']) { const r = await raw(port, '/api/coin/' + sym, a); assert.equal(r.headers['x-gw8-quote'], undefined, sym + ' still full'); }
  const over = await raw(port, '/api/coin/DOGE', a);
  assert.equal(over.status, 402);
  assert.equal(over.headers['x-gw8-quote'], 'compact', '4th symbol on the same template is compacted');
  const compact = decodePR(over.headers);
  assert.deepEqual(compact.accepts, fullPR.accepts, 'payment terms unchanged');
  assert.match(compact.resource.url, /\/api\/coin\/DOGE$/); // compact quote describes the request it answers
  assert.equal(compact.x402Version, fullPR.x402Version);
  assert.equal(compact.extensions, undefined);
  const body = JSON.parse(over.body.toString());
  assert.deepEqual(body.accepts, fullPR.accepts);
  assert.equal(over.headers['x-402-pay-to'], first.headers['x-402-pay-to']);
  assert.equal(over.headers.etag, undefined);
  assert.equal(Number(over.headers['content-length']), over.body.length);
  // Same monitor, different route: still full (per-route counter)
  const other = await raw(port, '/api/brief', a);
  assert.equal(other.headers['x-gw8-quote'], undefined);
  // Different client: full
  const b = await raw(port, '/api/coin/BTC', { 'cf-connecting-ip': '198.51.100.21', 'user-agent': 'x402-generic-monitor/1.0' });
  assert.equal(b.headers['x-gw8-quote'], undefined);
});

test('other tier (buyer-like UA, raw HTTP lib, empty UA) gets the larger allowance', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_MONITOR_PER_ROUTE: '1', GW8_QUOTE_OTHER_PER_ROUTE: '4', GW8_QUOTE_OTHER_PER_CLIENT: '50' });
  for (const [i, ua] of ['curl/8.5', 'python-urllib/3.12', ''].entries()) {
    const a = { 'cf-connecting-ip': '198.51.100.' + (30 + i), 'user-agent': ua };
    for (let k = 0; k < 4; k++) { const r = await raw(port, '/api/regime', a); assert.equal(r.headers['x-gw8-quote'], undefined, JSON.stringify(ua) + ' quote ' + (k + 1)); }
    const over = await raw(port, '/api/regime', a);
    assert.equal(over.headers['x-gw8-quote'], 'compact', JSON.stringify(ua));
  }
  const mon = { 'cf-connecting-ip': '198.51.100.39', 'user-agent': 'lumiere-paycheck-prober' };
  await raw(port, '/api/regime', mon);
  const m2 = await raw(port, '/api/regime', mon);
  assert.equal(m2.headers['x-gw8-quote'], 'compact', 'monitor is compacted sooner');
});

test('per-client limit across routes for monitors', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_MONITOR_PER_ROUTE: '100', GW8_QUOTE_MONITOR_PER_CLIENT: '4' });
  const a = { 'cf-connecting-ip': '198.51.100.70', 'user-agent': 'carbonmonitor/1' };
  for (const p of ['/api/regime', '/api/brief', '/api/rails', '/api/dots']) { const r = await raw(port, p, a); assert.equal(r.headers['x-gw8-quote'], undefined, p); }
  const over = await raw(port, '/api/history', a);
  assert.equal(over.status, 402);
  assert.equal(over.headers['x-gw8-quote'], 'compact');
});

test('never limited: payment signature, day pass, bazaar crawler, uptime monitor, sentry checker, x402scan, PayAPI, Glama', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_MONITOR_PER_ROUTE: '1', GW8_QUOTE_MONITOR_PER_CLIENT: '1', GW8_QUOTE_OTHER_PER_ROUTE: '1', GW8_QUOTE_OTHER_PER_CLIENT: '1' });
  const ip = { 'cf-connecting-ip': '198.51.100.40', 'user-agent': 'x402-observer' };
  await raw(port, '/api/regime', ip);
  const over = await raw(port, '/api/regime', ip);
  assert.equal(over.headers['x-gw8-quote'], 'compact');
  for (const extra of [{ 'payment-signature': 'e30=' }, { 'x-payment': 'e30=' }, { 'x-gw8-pass': 'nope' }, { 'user-agent': 'bazaar-crawler/1.0' }, { 'user-agent': 'UptimeRobot/2.0' }, { 'user-agent': 'gw8-sentry-health/1.0' }, { 'user-agent': 'x402scan/1.0' }, { 'user-agent': 'PayAPI-Market/1' }, { 'user-agent': 'Glama/1.0' }]) {
    const r = await raw(port, '/api/regime', { ...ip, ...extra });
    assert.notEqual(r.headers['x-gw8-quote'], 'compact', JSON.stringify(extra));
  }
  const health = await raw(port, '/health', ip);
  assert.equal(health.status, 200);
});

test('compacted count is exposed on /api/stats without IPs', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_OTHER_PER_ROUTE: '1' });
  const a = { 'cf-connecting-ip': '198.51.100.80', 'user-agent': 'curl/8.5' };
  await raw(port, '/api/regime', a);
  const over = await raw(port, '/api/regime', a);
  assert.equal(over.headers['x-gw8-quote'], 'compact');
  const s = await raw(port, '/api/stats');
  assert.equal(s.status, 200);
  const j = JSON.parse(s.body.toString());
  assert.ok(j.bandwidth, 'bandwidth counters present');
  assert.ok(j.bandwidth.compacted >= 1, 'compacted ' + j.bandwidth.compacted);
  assert.ok(j.totals, 'existing stats fields stay');
  assert.doesNotMatch(JSON.stringify(j.bandwidth), /198\.51\.100\.80/);
});

test('disabled by env: GW8_QUOTE_LIMIT=off and GW8_402_GZIP=off restore original behavior', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_LIMIT: 'off', GW8_402_GZIP: 'off', GW8_QUOTE_OTHER_PER_ROUTE: '1' });
  const a = { 'cf-connecting-ip': '198.51.100.50' };
  for (let i = 0; i < 4; i++) { const r = await raw(port, '/api/regime', a); assert.equal(r.headers['x-gw8-quote'], undefined); assert.ok(r.headers.etag); }
  const gz = await raw(port, '/api/agent', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], undefined);
});

test('HEAD 402 over the limit stays a HEAD with compact header and no body', async (t) => {
  const { port } = await boot(t, { GW8_QUOTE_OTHER_PER_ROUTE: '1' });
  const a = { 'cf-connecting-ip': '198.51.100.60', 'user-agent': 'curl/8.5' };
  await raw(port, '/api/brief', a, 'HEAD');
  const r = await raw(port, '/api/brief', a, 'HEAD');
  assert.equal(r.status, 402);
  assert.equal(r.headers['x-gw8-quote'], 'compact');
  assert.equal(r.body.length, 0);
});
