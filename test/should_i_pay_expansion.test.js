// Offline deterministic tests for the opt-in should-i-pay expansion (paymentReadiness + sellerIdentity).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('offline test'); };
const { checkShouldIPay, validatePayDecision } = await import('../paydecision.js');
const { guardUrl, privateIp, analyzeQuote, probePaymentReadiness, probeSellerIdentity, validateChecks } = await import('../lib/payment_readiness.js');
const { MAX_RESOURCE_DESCRIPTION } = await import('../catalog.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2026-10-21T18:00:00.000Z'), nowS = NOW.getTime() / 1000, D = 86400;
const S = '0x' + '1'.repeat(40), P = i => '0x' + i.toString(16).padStart(40, '0');
const OTHER = '0x' + '2'.repeat(40);
const tx = (from, to, usdc, daysAgo, n) => ({ from, to, value: BigInt(Math.round(usdc * 1e6)), ts: nowS - daysAgo * D, hash: '0x' + n.toString(16).padStart(64, '0') });
const goodLoad = async () => { const t = []; for (let i = 1; i <= 30; i++) t.push(tx(P(i), S, 5, i % 25, i)); return { transfers: t, rawCount: t.length, firstActivityTs: nowS - 400 * D, source: 'fixture' }; };
const payment = o => ({ amount: '0.05', currency: 'USDC', chain: 'base', recipientId: S, merchantCategory: 'data-api', timestamp: '2026-10-21T15:30:00Z', ...o });
const policy = o => ({ currency: 'USDC', perTxLimit: '1', allowedChains: ['base'], requireApprovalAbove: '0.50', ...o });
const URL_OK = 'https://seller.example/api/data';
const body = o => ({ payment: payment(), policy: policy(), seller: { address: S, endpoint: URL_OK }, ...o });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const quote = (o = {}) => ({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '50000', payTo: S, maxTimeoutSeconds: 60, ...o }] });
const b64 = d => Buffer.from(JSON.stringify(d)).toString('base64');
const resp = (status, { header, body: b } = {}) => new Response(b == null ? '' : (typeof b === 'string' ? b : JSON.stringify(b)), { status, headers: header ? { 'payment-required': header } : {} });

// probeFetch stub: routes by URL; records calls; asserts no payment header is ever sent and redirects are manual.
function stubFetch(routes, calls = []) {
  return async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, redirect: opts.redirect, headers: opts.headers });
    assert.equal(opts.redirect, 'manual');
    for (const k of Object.keys(opts.headers || {})) assert.ok(!/payment|signature|authorization/i.test(k), 'no payment/auth header sent');
    const h = routes[String(url)];
    if (!h) return resp(404);
    return typeof h === 'function' ? h(opts) : h();
  };
}
const resolveStub = async () => ({ payTo: S, price: '50000' });
const run = (b, routes, extra = {}) => checkShouldIPay(b, { now: NOW, load: goodLoad, resolve: resolveStub, lookup: publicLookup, probeFetch: stubFetch(routes), ...extra });

test('legacy payload: response has no new fields and verdict unchanged', async () => {
  const legacy = { payment: payment(), policy: policy(), seller: { address: S } };
  let probed = 0;
  const r = await checkShouldIPay(legacy, { now: NOW, load: goodLoad, probeFetch: async () => { probed++; throw new Error('must not probe'); } });
  assert.equal(r.verdict, 'pay');
  assert.equal(probed, 0);
  for (const k of ['checks', 'paymentReadiness', 'sellerIdentity']) assert.equal(k in r, false, k);
  assert.deepEqual(Object.keys(r), ['engine', 'verdict', 'reasons', 'steps', 'sellerRules', 'spend', 'seller', 'evaluatedFor', 'decisionReceipt', 'stateless', 'disclaimer']);
  assert.equal(r.engine, 'gw8-should-i-pay/1');
});

test('legacy payload with seller.endpoint: still no probe unless checks is sent', async () => {
  let probed = 0;
  const r = await checkShouldIPay(body(), { now: NOW, load: goodLoad, resolve: resolveStub, probeFetch: async () => { probed++; throw new Error('x'); } });
  assert.equal(probed, 0); assert.equal('paymentReadiness' in r, false);
});

test('valid x402 v2 quote -> paymentReadiness ready, verdict stays pay', async () => {
  const calls = [];
  const r = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: b64(quote()) }) }, { probeFetch: stubFetch({ [URL_OK]: () => resp(402, { header: b64(quote()) }) }, calls) });
  const pr = r.paymentReadiness;
  assert.equal(pr.status, 'ready'); assert.equal(pr.httpStatus, 402); assert.equal(pr.quoteSource, 'PAYMENT-REQUIRED header (x402 v2)');
  assert.deepEqual(pr.networks, ['eip155:8453']); assert.equal(pr.accepts[0].payToFormat, 'evm'); assert.equal(pr.accepts[0].amountUsd, '0.05');
  assert.equal(pr.price.matchesRequested, true); assert.equal(pr.price.withinBudget, true);
  assert.equal(r.verdict, 'pay'); assert.equal('sellerIdentity' in r, false);
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'GET');
});

test('x402 v1 body accepts (no header) is read', async () => {
  const r = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { body: { x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: '50000', payTo: S }] } }) });
  assert.equal(r.paymentReadiness.quoteSource, 'response body (x402 v1 accepts)'); assert.equal(r.paymentReadiness.status, 'ready');
});

test('GET not 402 -> empty POST tried', async () => {
  const calls = [];
  const routes = {};
  const f = async (url, opts) => { calls.push(opts.method); return opts.method === 'GET' ? resp(405) : resp(402, { header: b64(quote()) }); };
  const r = await run(body({ checks: { paymentReadiness: true } }), routes, { probeFetch: f });
  assert.deepEqual(calls, ['GET', 'POST']); assert.equal(r.paymentReadiness.status, 'ready'); assert.equal(r.paymentReadiness.method, 'POST');
});

test('oversized PAYMENT-REQUIRED header: warning >= 7,000 B -> ask_human; > 8,190 B -> not_ready', async () => {
  const pad = n => { const q = quote(); q.pad = ''; const baseLen = b64(q).length; q.pad = 'x'.repeat(Math.ceil((n - baseLen) * 3 / 4)); let h = b64(q); while (Buffer.byteLength(h) < n) { q.pad += 'x'; h = b64(q); } return h; };
  const h1 = pad(7200);
  const r1 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: h1 }) });
  assert.equal(r1.paymentReadiness.header.bytes, Buffer.byteLength(h1)); assert.equal(r1.paymentReadiness.header.oversized, true);
  assert.equal(r1.paymentReadiness.status, 'ready_with_warnings'); assert.equal(r1.verdict, 'ask_human');
  assert.ok(r1.reasons.some(x => x.source === 'payment_readiness'));
  const h2 = pad(8300);
  const r2 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: h2 }) });
  assert.equal(r2.paymentReadiness.status, 'not_ready'); assert.ok(r2.paymentReadiness.risks.some(x => /8,190|8190/.test(x)));
});

test('price differs from payment.amount -> ask_human; over budget -> dont_pay', async () => {
  const r1 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: b64(quote({ amount: '70000' })) }) });
  assert.equal(r1.paymentReadiness.price.matchesRequested, false); assert.equal(r1.paymentReadiness.price.withinBudget, true); assert.equal(r1.verdict, 'ask_human');
  const r2 = await run(body({ checks: { paymentReadiness: true, maxAmountUsd: '0.06' } }), { [URL_OK]: () => resp(402, { header: b64(quote({ amount: '90000' })) }) });
  assert.equal(r2.paymentReadiness.price.withinBudget, false); assert.equal(r2.verdict, 'dont_pay');
  assert.equal(r2.decisionReceipt.query.verdict, 'dont_pay'); // signed receipt carries the final verdict
  const r3 = await run(body({ checks: { paymentReadiness: true }, policy: policy({ perTxLimit: '0.08' }) }), { [URL_OK]: () => resp(402, { header: b64(quote({ amount: '90000' })) }) });
  assert.equal(r3.verdict, 'dont_pay'); // policy perTxLimit is the budget when maxAmountUsd is absent
});

test('checks never loosen a stricter legacy verdict', async () => {
  const r = await run(body({ checks: { paymentReadiness: true }, payment: payment({ amount: '5' }) }), { [URL_OK]: () => resp(402, { header: b64(quote({ amount: '5000000' })) }) });
  assert.equal(r.verdict, 'dont_pay');
});

test('402 with invalid payTo / no accepts -> not_ready', async () => {
  const r = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: b64(quote({ payTo: 'not-an-address' })) }) });
  assert.equal(r.paymentReadiness.accepts[0].payToFormat, 'invalid'); assert.equal(r.paymentReadiness.status, 'not_ready');
  const r2 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { body: 'nope' }) });
  assert.equal(r2.paymentReadiness.quoteStatus, 'invalid_quote'); assert.equal(r2.verdict, 'ask_human');
  const r3 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(402, { header: b64(quote({ payTo: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' })) }) });
  assert.equal(r3.paymentReadiness.accepts[0].payToFormat, 'solana_base58');
});

test('200 / 500 / redirect -> unknown or flagged, redirects not followed', async () => {
  const r = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => resp(200, { body: '{}' }) });
  assert.equal(r.paymentReadiness.quoteStatus, 'no_payment_required'); assert.equal(r.verdict, 'ask_human');
  const r2 = await run(body({ checks: { paymentReadiness: true } }), { [URL_OK]: () => new Response('', { status: 302, headers: { location: 'https://127.0.0.1/' } }) });
  assert.equal(r2.paymentReadiness.quoteStatus, 'redirect_not_followed');
});

test('upstream timeout / unreachable -> unknown -> ask_human', async () => {
  const t = await run(body({ checks: { paymentReadiness: true, sellerIdentity: true } }), {}, { probeFetch: async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); } });
  assert.equal(t.paymentReadiness.status, 'unknown'); assert.equal(t.paymentReadiness.quoteStatus, 'timeout');
  assert.equal(t.sellerIdentity.status, 'unknown'); assert.equal(t.verdict, 'ask_human');
  const slowDns = await run(body({ checks: { paymentReadiness: true } }), {}, { lookup: async () => { throw new Error('ENOTFOUND'); } });
  assert.equal(slowDns.paymentReadiness.status, 'unknown');
});

const WK = 'https://seller.example/.well-known/x402', AJ = 'https://seller.example/.well-known/agent.json';
test('seller identity: discovery declares matching payTo -> match', async () => {
  const r = await run(body({ checks: { paymentReadiness: true, sellerIdentity: true } }), {
    [URL_OK]: () => resp(402, { header: b64(quote()) }),
    [WK]: () => resp(200, { body: { resources: [{ accepts: [{ payTo: S }] }] } }),
    [AJ]: () => resp(200, { body: { name: 'Seller Example', url: 'https://seller.example' } }),
  });
  assert.equal(r.sellerIdentity.status, 'match'); assert.deepEqual(r.sellerIdentity.matchedPayTo, [S]);
  assert.deepEqual(r.sellerIdentity.declaredNames, ['Seller Example']); assert.equal(r.verdict, 'pay');
  assert.equal(r.sellerIdentity.manifests['/.well-known/agent.json'].status, 'found');
});

test('seller identity: discovery declares a different payTo -> payTo_mismatch -> ask_human', async () => {
  const r = await run(body({ checks: { paymentReadiness: true, sellerIdentity: true } }), {
    [URL_OK]: () => resp(402, { header: b64(quote()) }),
    [WK]: () => resp(200, { body: { payTo: OTHER } }),
  });
  assert.equal(r.sellerIdentity.status, 'payTo_mismatch'); assert.ok(r.sellerIdentity.flags.includes('payTo_mismatch'));
  assert.equal(r.verdict, 'ask_human'); assert.ok(r.reasons.some(x => x.source === 'seller_identity'));
});

test('seller identity: no manifest -> no_discovery_manifest, verdict unchanged, nothing invented', async () => {
  const r = await run(body({ checks: { sellerIdentity: true } }), { [URL_OK]: () => resp(402, { header: b64(quote()) }) });
  assert.equal(r.sellerIdentity.status, 'no_discovery_manifest'); assert.deepEqual(r.sellerIdentity.declaredPayTo, []);
  assert.deepEqual(r.sellerIdentity.declaredNames, []); assert.equal(r.verdict, 'pay');
  assert.equal('paymentReadiness' in r, false);
});

test('seller identity: manifest redirect is not followed', async () => {
  const r = await run(body({ checks: { sellerIdentity: true } }), { [WK]: () => new Response('', { status: 301, headers: { location: 'http://169.254.169.254/' } }), [AJ]: () => resp(404) });
  assert.equal(r.sellerIdentity.manifests['/.well-known/x402'].status, 'redirect_not_followed'); assert.equal(r.sellerIdentity.status, 'no_discovery_manifest');
});

test('SSRF: syntax guard rejects localhost, IP literals, private names, http, file, credentials, odd ports', () => {
  for (const u of ['https://localhost/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://10.0.0.1/', 'https://[::1]/', 'https://foo.internal/',
    'http://seller.example/', 'file:///etc/passwd', 'https://user:pw@seller.example/', 'https://seller.example:8443/', 'https://2130706433/', 'ftp://seller.example/'])
    assert.ok(guardUrl(u).error, u);
  assert.equal(guardUrl(URL_OK).origin, 'https://seller.example');
});

test('SSRF: private IP ranges detected, including IPv4-mapped IPv6', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe']) assert.equal(privateIp(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946']) assert.equal(privateIp(ip), false, ip);
});

test('SSRF: hostname that resolves to a private/metadata IP is blocked before any fetch -> dont_pay', async () => {
  for (const addr of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1']) {
    let fetched = 0;
    const r = await run(body({ checks: { paymentReadiness: true, sellerIdentity: true } }), {}, { lookup: async () => [{ address: '93.184.216.34' }, { address: addr }], probeFetch: async () => { fetched++; return resp(402); } });
    assert.equal(fetched, 0, addr);
    assert.equal(r.paymentReadiness.status, 'blocked'); assert.equal(r.sellerIdentity.status, 'blocked'); assert.equal(r.verdict, 'dont_pay');
  }
});

test('SSRF: bad checks.url is rejected before payment (validation error)', () => {
  for (const u of ['http://seller.example/', 'https://localhost/', 'file:///etc/passwd', 'https://169.254.169.254/'])
    assert.match(validatePayDecision(body({ checks: { paymentReadiness: true, url: u } })).error, /checks\.url/, u);
  assert.match(validatePayDecision(body({ checks: { paymentReadines: true } })).error, /not a known option/);
  assert.match(validatePayDecision(body({ checks: {} })).error, /must enable/);
  assert.match(validatePayDecision({ payment: payment(), policy: policy(), seller: { address: S }, checks: { paymentReadiness: true } }).error, /needs checks.url or seller.endpoint/);
  assert.equal(validatePayDecision(body({ checks: { sellerIdentity: true } })).error, undefined);
  assert.equal(validateChecks(body()).checks, null);
});

test('probePaymentReadiness / probeSellerIdentity direct: oversized body is capped', async () => {
  const big = 'x'.repeat(200 * 1024);
  const pr = await probePaymentReadiness(URL_OK, { lookup: publicLookup, fetchImpl: async () => resp(402, { body: big }) });
  assert.ok(pr.flags.some(f => /byte cap/.test(f)));
  const si = await probeSellerIdentity(URL_OK, { lookup: publicLookup, fetchImpl: async () => resp(200, { body: big }) });
  assert.equal(si.manifests['/.well-known/x402'].status, 'too_large');
  const a = analyzeQuote({ status: 402, headerValue: b64(quote()), bodyText: '' }, { requestedUsd: 0.05 });
  assert.equal(a.quoteStatus, 'quoted');
});

test('HTTP: should-i-pay 402 description <= 500 chars and PAYMENT-REQUIRED header < 8,190 B; bad checks -> 400 unpaid', async (t) => {
  const port = 47000 + Math.floor(Math.random() * 800);
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: String(port), BRIEF_PREWARM: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; srv.stderr.on('data', d => { err += d; });
  t.after(() => srv.kill());
  await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('server did not start ' + err.slice(0, 300))), 30000); srv.stdout.on('data', d => { if (/online on port/.test(String(d))) { clearTimeout(to); res(); } }); });
  const base = `http://127.0.0.1:${port}`;
  const q = await realFetch(base + '/api/pay/should-i-pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body()) });
  assert.equal(q.status, 402);
  const h = q.headers.get('payment-required');
  assert.ok(h, 'PAYMENT-REQUIRED present');
  const bytes = Buffer.byteLength('payment-required: ' + h + '\r\n');
  assert.ok(bytes < 8190, 'header ' + bytes); // baseline f4d4c0f is already 7,348 B for this route; patch does not change the challenge
  console.log('SHOULD_I_PAY_HEADER_BYTES', bytes);
  const doc = JSON.parse(Buffer.from(h, 'base64').toString('utf8'));
  const desc = doc.resource && doc.resource.description;
  if (desc) assert.ok(desc.length <= MAX_RESOURCE_DESCRIPTION, 'description ' + desc.length);
  const bad = await realFetch(base + '/api/pay/should-i-pay', { method: 'POST', headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': 'dGVzdA==' }, body: JSON.stringify(body({ checks: { paymentReadiness: true, url: 'https://127.0.0.1/' } })) });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).note, 'no payment was taken');
});
