// lib/payment_readiness.js — optional, opt-in expansion of POST /api/pay/should-i-pay:
//   paymentReadiness: unpaid probe of the seller's x402 endpoint (HTTP status, PAYMENT-REQUIRED header size, quote structure,
//                     payTo format, quoted price vs the caller's amount / budget).
//   sellerIdentity:   public origin signals only (https origin, /.well-known/x402 and /.well-known/agent.json on the SAME origin)
//                     and whether they declare the payTo the 402 quote asks for. Never asserts who the seller is.
// Read-only: never sends a payment header, never signs, never pays. Keyless public HTTP only.
// SSRF: same rules as reputation.js checkEndpointSyntax (https only, default port, no credentials, no IP literals, no
// localhost/internal names) + DNS check that every resolved address is public + redirects never followed + byte caps + timeouts.
// Every network call is injectable (fetchImpl, lookup) so tests run offline and deterministically.
import dns from 'dns';
import net from 'net';
import { checkEndpointSyntax } from '../reputation.js';

export const READINESS_ENGINE = 'gw8-payment-readiness/1';
export const LIMITS = {
    probeTimeoutMs: 4000, discoveryTimeoutMs: 3000, dnsTimeoutMs: 2000,
    maxChallengeBytes: 64 * 1024, maxDiscoveryBytes: 64 * 1024,
    headerWarnBytes: 7000,   // our own routes stay < 7,000 B (P10 trim)
    headerLimitBytes: 8190,  // CDP facilitator / aiohttp default header limit
};
const UA = 'GW8-Should-I-Pay/1 (+https://micro-saas-agent.onrender.com)';
const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
const low = s => String(s ?? '').trim().toLowerCase();

// ---------- SSRF guards ----------
export function privateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
    }
    let x = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
    if (x.startsWith('::ffff:')) {
        const tail = x.slice(7);
        if (net.isIPv4(tail)) return privateIp(tail);
        const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);          // ::ffff:7f00:1 form
        if (m) { const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16); return privateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
        return true;
    }
    return x === '::' || x === '::1' || x.startsWith('fc') || x.startsWith('fd') || /^fe[89ab]/.test(x) || x.startsWith('ff') || x.startsWith('64:ff9b:') || x.startsWith('2001:db8') || x.startsWith('2001:0:') || x.startsWith('2002:');
}
/** Syntax guard. Reuses reputation.js checkEndpointSyntax, then tightens: plain DNS hostname only. */
export function guardUrl(e, name = 'url') {
    const v = checkEndpointSyntax(e);
    if (v.error) return { error: v.error.replace(/^endpoint/, name) };
    const h = v.host;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) || /\.\d+$/.test(h)) return { error: `${name} must use a plain public DNS hostname` };
    return { url: v.url, host: h, origin: new URL(v.url).origin };
}
const defaultLookup = host => dns.promises.lookup(host, { all: true, verbatim: true });
function withTimeout(p, ms, label) {
    let t; const to = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`${label} timed out`), { code: 'TIMEOUT' })), ms); });
    return Promise.race([p, to]).finally(() => clearTimeout(t));
}
/** Resolves host; throws if any address is non-public. Returns {ok:false, reason} on DNS failure/timeout. */
export async function assertPublicHost(host, lookup = defaultLookup) {
    let addrs;
    try { addrs = await withTimeout(Promise.resolve().then(() => lookup(host)), LIMITS.dnsTimeoutMs, 'dns lookup'); }
    catch (e) { return { ok: false, reason: e && e.code === 'TIMEOUT' ? 'dns lookup timed out' : 'dns lookup failed' }; }
    if (!Array.isArray(addrs) || !addrs.length) return { ok: false, reason: 'dns lookup returned no address' };
    if (addrs.some(x => privateIp(typeof x === 'string' ? x : x.address))) { const err = new Error('host resolves to a non-public address'); err.code = 'SSRF'; throw err; }
    return { ok: true };
}
async function readCapped(r, cap) {
    const reader = r.body && r.body.getReader ? r.body.getReader() : null;
    if (!reader) return { text: '', bytes: 0 };
    let n = 0; const parts = [];
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > cap) { try { await reader.cancel(); } catch {} return { text: Buffer.concat(parts.map(p => Buffer.from(p))).toString('utf8'), bytes: n, tooLarge: true }; } parts.push(value); }
    return { text: Buffer.concat(parts.map(p => Buffer.from(p))).toString('utf8'), bytes: n };
}
const isTimeout = e => !!e && (e.name === 'TimeoutError' || e.name === 'AbortError' || e.code === 'TIMEOUT' || /timed? ?out/i.test(String(e.message || '')));

// ---------- address / amount helpers ----------
const EVM = /^0x[0-9a-fA-F]{40}$/;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function payToFormat(p) {
    if (typeof p !== 'string' || !p.trim()) return 'missing';
    const s = p.trim();
    if (EVM.test(s)) return /^0x0{40}$/.test(s) ? 'zero_address' : 'evm';
    if (B58.test(s)) return 'solana_base58';
    return 'invalid';
}
const sameAddr = (a, b) => typeof a === 'string' && typeof b === 'string' && (EVM.test(a.trim()) && EVM.test(b.trim()) ? low(a) === low(b) : a.trim() === b.trim());
/** Known 6-decimal USD stablecoins (lower-case asset ids). Others: atomic amount reported, USD not inferred. */
const USD6 = new Set([
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC Base
    '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', // USDC Polygon
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC Ethereum
    'epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v', // USDC Solana
    'usd coin', 'usdc',
]);
function atomicToUsd(atomic, asset) {
    if (!/^\d{1,30}$/.test(String(atomic ?? ''))) return null;
    if (asset != null && !USD6.has(low(asset))) return null;
    const b = BigInt(atomic), i = b / 1000000n, f = (b % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
    return f ? `${i}.${f}` : `${i}`;
}
const decNum = v => { if (v == null) return null; const s = String(v).trim(); return /^\d{1,24}(\.\d{1,18})?$/.test(s) ? Number(s) : null; };

// ---------- quote parsing (pure) ----------
function decodeHeader(h) {
    if (!h) return { present: false };
    const s = String(h).trim();
    const bytes = Buffer.byteLength(s, 'utf8');
    for (const enc of ['base64', 'base64url']) {
        try { const j = JSON.parse(Buffer.from(s, enc).toString('utf8')); if (isObj(j)) return { present: true, bytes, decoded: true, doc: j }; } catch {}
    }
    return { present: true, bytes, decoded: false };
}
function acceptsOf(doc) {
    if (!isObj(doc) || !Array.isArray(doc.accepts)) return null;
    return doc.accepts.filter(isObj).slice(0, 20).map(a => {
        const amount = a.amount ?? a.maxAmountRequired ?? null;
        return { scheme: typeof a.scheme === 'string' ? a.scheme : null, network: typeof a.network === 'string' ? a.network : null,
            asset: typeof a.asset === 'string' ? a.asset : null, amount: amount == null ? null : String(amount),
            amountUsd: atomicToUsd(amount, a.asset), payTo: typeof a.payTo === 'string' ? a.payTo : null, payToFormat: payToFormat(a.payTo),
            maxTimeoutSeconds: Number.isFinite(a.maxTimeoutSeconds) ? a.maxTimeoutSeconds : null };
    });
}
/** Pure: classify an unpaid probe response. */
export function analyzeQuote({ status, headerValue, bodyText, bodyTooLarge = false }, { requestedUsd = null, budgetUsd = null } = {}) {
    const flags = [], risks = [];
    const hdr = decodeHeader(headerValue);
    const header = { present: hdr.present, bytes: hdr.present ? hdr.bytes : 0, decoded: hdr.present ? hdr.decoded : null,
        warnAtBytes: LIMITS.headerWarnBytes, limitBytes: LIMITS.headerLimitBytes, oversized: false };
    if (hdr.present && hdr.bytes > LIMITS.headerLimitBytes) { header.oversized = true; risks.push(`PAYMENT-REQUIRED header is ${hdr.bytes} B, over the ${LIMITS.headerLimitBytes} B CDP/aiohttp limit; some clients cannot read it`); }
    else if (hdr.present && hdr.bytes >= LIMITS.headerWarnBytes) { header.oversized = true; flags.push(`PAYMENT-REQUIRED header is ${hdr.bytes} B (>= ${LIMITS.headerWarnBytes} B warning line, limit ${LIMITS.headerLimitBytes} B)`); }
    if (hdr.present && !hdr.decoded) flags.push('PAYMENT-REQUIRED header is not base64 JSON');

    let bodyDoc = null;
    if (bodyText && !bodyTooLarge) { try { const j = JSON.parse(bodyText); if (isObj(j)) bodyDoc = j; } catch {} }
    if (bodyTooLarge) flags.push('response body exceeded the byte cap; body quote not read');
    const hAcc = hdr.decoded ? acceptsOf(hdr.doc) : null, bAcc = acceptsOf(bodyDoc);
    const source = hAcc ? 'PAYMENT-REQUIRED header (x402 v2)' : bAcc ? 'response body (x402 v1 accepts)' : null;
    const accepts = hAcc || bAcc || [];
    const version = hdr.decoded && hdr.doc.x402Version != null ? hdr.doc.x402Version : bodyDoc && bodyDoc.x402Version != null ? bodyDoc.x402Version : null;

    let quoteStatus;
    if (status === 402) quoteStatus = accepts.length ? 'quoted' : 'invalid_quote';
    else if (status >= 200 && status < 300) quoteStatus = 'no_payment_required';
    else if (status >= 300 && status < 400) quoteStatus = 'redirect_not_followed';
    else quoteStatus = 'http_error';
    if (quoteStatus === 'invalid_quote') risks.push('endpoint returned 402 but no readable x402 accepts list');
    if (quoteStatus === 'no_payment_required') flags.push(`endpoint answered HTTP ${status} without asking for payment`);
    if (quoteStatus === 'redirect_not_followed') flags.push(`endpoint answered HTTP ${status} redirect; redirects are not followed`);
    if (quoteStatus === 'http_error') flags.push(`endpoint answered HTTP ${status}`);

    const badPayTo = accepts.filter(a => a.payToFormat !== 'evm' && a.payToFormat !== 'solana_base58');
    if (accepts.length && badPayTo.length === accepts.length) risks.push('no accepts entry has a valid payTo (EVM 0x + 40 hex, or Solana base58)');
    else if (badPayTo.length) flags.push(`${badPayTo.length} accepts entr${badPayTo.length === 1 ? 'y has' : 'ies have'} a missing or invalid payTo`);
    if (accepts.some(a => !a.network)) flags.push('an accepts entry has no network');
    if (accepts.some(a => a.amount == null)) flags.push('an accepts entry has no amount');

    // price: compare the cheapest USD-known quote with the caller's amount and budget
    const usd = accepts.map(a => decNum(a.amountUsd)).filter(x => x != null);
    const quotedUsd = usd.length ? Math.min(...usd) : null;
    const price = { quotedUsd: quotedUsd == null ? null : String(quotedUsd), requestedUsd: requestedUsd == null ? null : String(requestedUsd),
        budgetUsd: budgetUsd == null ? null : String(budgetUsd), matchesRequested: null, withinBudget: null };
    if (quotedUsd != null && requestedUsd != null) {
        price.matchesRequested = Math.abs(quotedUsd - requestedUsd) < 1e-9;
        if (!price.matchesRequested) flags.push(`quoted price $${quotedUsd} differs from payment.amount $${requestedUsd}`);
    }
    const cap = budgetUsd != null ? budgetUsd : requestedUsd;
    if (quotedUsd != null && cap != null) {
        price.withinBudget = quotedUsd <= cap + 1e-9;
        if (!price.withinBudget) risks.push(`quoted price $${quotedUsd} is over ${budgetUsd != null ? 'your budget' : 'payment.amount'} $${cap}`);
    }
    if (accepts.length && quotedUsd == null) flags.push('quoted amount is not in a known 6-decimal USD stablecoin; price not compared');
    return { quoteStatus, httpStatus: status, x402Version: version, quoteSource: source, header, accepts,
        networks: [...new Set(accepts.map(a => a.network).filter(Boolean))], payTo: [...new Set(accepts.filter(a => a.payToFormat === 'evm' || a.payToFormat === 'solana_base58').map(a => a.payTo))],
        price, flags, risks };
}

// ---------- probes ----------
async function guardedFetch(url, { fetchImpl, timeoutMs, cap, method = 'GET' }) {
    const r = await fetchImpl(url, { method, redirect: 'manual', headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    const body = await readCapped(r, cap).catch(() => ({ text: '', bytes: 0 }));
    return { status: r.status, headers: r.headers, body };
}

/** Unpaid probe: GET, then empty POST if GET was not a 402. Never sends payment. */
export async function probePaymentReadiness(url, { fetchImpl = fetch, lookup, requestedUsd = null, budgetUsd = null } = {}) {
    const base = { engine: READINESS_ENGINE, url, checkedAt: new Date().toISOString() };
    const g = guardUrl(url, 'url');
    if (g.error) return { ...base, status: 'blocked', quoteStatus: 'blocked', flags: [], risks: [g.error] };
    let dnsr;
    try { dnsr = await assertPublicHost(g.host, lookup); } catch (e) { return { ...base, status: 'blocked', quoteStatus: 'blocked', flags: [], risks: [e.message] }; }
    if (!dnsr.ok) return { ...base, status: 'unknown', quoteStatus: 'unknown', flags: [dnsr.reason], risks: [] };
    let last = null;
    for (const method of ['GET', 'POST']) {
        let res;
        try { res = await guardedFetch(g.url, { fetchImpl, timeoutMs: LIMITS.probeTimeoutMs, cap: LIMITS.maxChallengeBytes, method }); }
        catch (e) { return { ...base, status: 'unknown', quoteStatus: isTimeout(e) ? 'timeout' : 'unreachable', method, flags: [isTimeout(e) ? `endpoint did not answer within ${LIMITS.probeTimeoutMs} ms` : 'endpoint unreachable'], risks: [] }; }
        last = { method, res };
        if (res.status === 402) break;
    }
    const { method, res } = last;
    const a = analyzeQuote({ status: res.status, headerValue: res.headers.get('payment-required'), bodyText: res.body.text, bodyTooLarge: !!res.body.tooLarge }, { requestedUsd, budgetUsd });
    const status = a.risks.length ? 'not_ready' : a.quoteStatus === 'quoted' ? (a.flags.length ? 'ready_with_warnings' : 'ready') : 'unknown';
    return { ...base, status, method, ...a };
}

// ---------- seller identity (public origin signals only) ----------
function collectPayTo(node, out, depth = 0) {
    if (depth > 8 || node == null) return;
    if (Array.isArray(node)) { for (const x of node.slice(0, 200)) collectPayTo(x, out, depth + 1); return; }
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
        if (/^(payto|pay_to|paymentaddress|payment_address|wallet|recipient)$/i.test(k)) {
            if (typeof v === 'string') out.push(v);
            else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x);
        }
        collectPayTo(v, out, depth + 1);
    }
}
function declaredName(doc) {
    if (!isObj(doc)) return null;
    for (const k of ['serviceName', 'name', 'title']) if (typeof doc[k] === 'string' && doc[k].trim()) return doc[k].trim().slice(0, 120);
    if (isObj(doc.provider) && typeof doc.provider.organization === 'string') return doc.provider.organization.trim().slice(0, 120);
    return null;
}
export async function probeSellerIdentity(url, { fetchImpl = fetch, lookup, expectedPayTo = [], sellerAddress = null } = {}) {
    const g = guardUrl(url, 'url');
    const base = { engine: 'gw8-seller-identity/1', note: 'Public origin signals only. A discovery file is self-declared by whoever controls the origin; it is not proof of legal identity or reputation.' };
    if (g.error) return { ...base, status: 'blocked', origin: null, flags: ['blocked'], risks: [g.error] };
    const out = { ...base, origin: g.origin, host: g.host, https: true, manifests: {}, declaredPayTo: [], declaredNames: [], flags: [], risks: [] };
    let dnsr;
    try { dnsr = await assertPublicHost(g.host, lookup); } catch (e) { return { ...out, status: 'blocked', flags: ['blocked'], risks: [e.message] }; }
    if (!dnsr.ok) return { ...out, status: 'unknown', flags: [dnsr.reason] };
    let fetched = 0, timedOut = 0;
    for (const p of ['/.well-known/x402', '/.well-known/agent.json']) {
        let res;
        try { res = await guardedFetch(g.origin + p, { fetchImpl, timeoutMs: LIMITS.discoveryTimeoutMs, cap: LIMITS.maxDiscoveryBytes }); }
        catch (e) { out.manifests[p] = { status: isTimeout(e) ? 'timeout' : 'unreachable' }; if (isTimeout(e)) timedOut++; continue; }
        const m = { httpStatus: res.status };
        if (res.status >= 300 && res.status < 400) m.status = 'redirect_not_followed';
        else if (res.status !== 200) m.status = 'not_found';
        else if (res.body.tooLarge) m.status = 'too_large';
        else {
            let doc = null; try { doc = JSON.parse(res.body.text); } catch {}
            if (doc == null || typeof doc !== 'object') m.status = 'not_json';
            else {
                m.status = 'found'; fetched++;
                const pays = []; collectPayTo(doc, pays);
                m.declaredPayTo = [...new Set(pays)].slice(0, 20);
                m.name = declaredName(doc);
                out.declaredPayTo.push(...m.declaredPayTo);
                if (m.name) out.declaredNames.push(m.name);
            }
        }
        out.manifests[p] = m;
    }
    out.declaredPayTo = [...new Set(out.declaredPayTo)];
    out.declaredNames = [...new Set(out.declaredNames)];
    const expect = [...new Set([...(expectedPayTo || []), ...(sellerAddress ? [sellerAddress] : [])].filter(Boolean))];
    out.comparedWith = expect;
    if (!fetched) {
        if (timedOut) { out.status = 'unknown'; out.flags.push('discovery fetch timed out'); }
        else { out.status = 'no_discovery_manifest'; out.flags.push('no_discovery_manifest'); }
        return out;
    }
    if (!out.declaredPayTo.length) { out.status = 'manifest_without_payto'; out.flags.push('discovery manifest found but declares no payTo'); return out; }
    if (!expect.length) { out.status = 'unknown'; out.flags.push('no quoted or seller payTo to compare with'); return out; }
    const matched = out.declaredPayTo.filter(d => expect.some(e => sameAddr(d, e)));
    out.matchedPayTo = matched;
    if (matched.length) { out.status = 'match'; }
    else { out.status = 'payTo_mismatch'; out.flags.push('payTo_mismatch'); out.risks.push('discovery manifest declares a different payTo than the 402 quote / seller address');
        if (out.declaredPayTo.some(d => expect.some(e => !sameAddr(d, e) && d.toLowerCase() === e.toLowerCase()))) out.flags.push('differs only by letter case (base58 is case-sensitive)'); }
    return out;
}

// ---------- request validation + combine (opt-in) ----------
const CHECKS = ['paymentReadiness', 'sellerIdentity'];
/** Validates optional body.checks. Returns {error} or {checks|null}. Absent -> null (legacy behaviour, byte-identical response). */
export function validateChecks(body) {
    if (!isObj(body) || body.checks == null) return { checks: null };
    const c = body.checks;
    if (!isObj(c)) return { error: 'checks must be an object {paymentReadiness?, sellerIdentity?, url?, maxAmountUsd?}' };
    const errs = [], out = { paymentReadiness: false, sellerIdentity: false, url: null, maxAmountUsd: null };
    for (const k of Object.keys(c)) if (![...CHECKS, 'url', 'maxAmountUsd'].includes(k)) errs.push(`checks.${k} is not a known option (${[...CHECKS, 'url', 'maxAmountUsd'].join(', ')})`);
    for (const k of CHECKS) if (c[k] != null) { if (typeof c[k] !== 'boolean') errs.push(`checks.${k} must be true or false`); else out[k] = c[k]; }
    if (!out.paymentReadiness && !out.sellerIdentity) errs.push('checks must enable paymentReadiness and/or sellerIdentity');
    if (c.url != null) { const g = guardUrl(c.url, 'checks.url'); if (g.error) errs.push(g.error); else out.url = g.url; }
    else if (isObj(body.seller) && typeof body.seller.endpoint === 'string' && body.seller.endpoint.trim()) { const g = guardUrl(body.seller.endpoint, 'seller.endpoint'); if (!g.error) out.url = g.url; }
    if (!out.url && !errs.length) errs.push('checks needs checks.url or seller.endpoint (x402 https URL)');
    if (c.maxAmountUsd != null) { const n = decNum(c.maxAmountUsd); if (n == null) errs.push('checks.maxAmountUsd must be a non-negative decimal'); else out.maxAmountUsd = n; }
    if (errs.length) return { error: errs.join('; ') };
    return { checks: out };
}

/** Extra verdict steps from the opt-in checks. Only ever makes the verdict stricter. */
export function readinessSteps(pr, si) {
    const steps = [];
    if (pr) {
        if (pr.status === 'blocked') steps.push({ action: 'dont_pay', source: 'payment_readiness', detail: `target blocked by SSRF guard: ${pr.risks.join('; ')}` });
        else if (pr.risks.some(r => /over your budget|over payment.amount/.test(r))) steps.push({ action: 'dont_pay', source: 'payment_readiness', detail: pr.risks.find(r => /over your budget|over payment.amount/.test(r)) });
        else if (pr.status === 'not_ready') steps.push({ action: 'ask_human', source: 'payment_readiness', detail: pr.risks.join('; ') });
        else if (pr.status === 'unknown') steps.push({ action: 'ask_human', source: 'payment_readiness', detail: `payment readiness unknown (${[...(pr.flags || [])].join('; ') || pr.quoteStatus})` });
        else if (pr.header && pr.header.oversized) steps.push({ action: 'ask_human', source: 'payment_readiness', detail: pr.flags.find(f => /PAYMENT-REQUIRED header/.test(f)) || 'oversized PAYMENT-REQUIRED header' });
        else if (pr.price && pr.price.matchesRequested === false) steps.push({ action: 'ask_human', source: 'payment_readiness', detail: pr.flags.find(f => /differs from payment.amount/.test(f)) });
    }
    if (si) {
        if (si.status === 'blocked') steps.push({ action: 'dont_pay', source: 'seller_identity', detail: `origin blocked by SSRF guard: ${si.risks.join('; ')}` });
        else if (si.status === 'payTo_mismatch') steps.push({ action: 'ask_human', source: 'seller_identity', detail: 'discovery manifest declares a different payTo than the 402 quote / seller address' });
    }
    return steps;
}
