// Signal API bandwidth patch (offline rework, 2026-12-27). Two independent, env-switchable pieces:
//
// 1. 402 body compression.
//    Measured on the live service: the Cloudflare edge in front of Render brotli-compresses 402 bodies
//    when the client sends "br", but sends 402 bodies UNCOMPRESSED when the client sends only
//    "gzip"/"deflate" (200 responses do get gzip). Cloudflare's published behavior is that it replaces
//    the visitor's Accept-Encoding with "br, gzip" on the request it sends to the origin, so the origin
//    normally cannot tell a gzip-only client from a br client. This gzips a 402 body whenever the
//    Accept-Encoding the origin receives lists gzip, and lets the edge deliver gzip, re-encode
//    as br, or decompress for a client that accepts neither. Whether the edge passes an origin-gzipped
//    402 through to gzip-only clients, and decompresses it for clients that accept no encoding, can only
//    be confirmed after a deploy. Response headers other than Content-Encoding, Vary, Content-Length
//    and ETag (including PAYMENT-REQUIRED) are never touched by compression.
//    GW8_402_GZIP=off disables it. GW8_402_GZIP_MODE=gzip-only restores the older rule (gzip only when
//    the origin sees gzip and not br).
//
// 2. Repeat unpaid-quote limiter.
//    Counts full unpaid 402 quotes per client IP in a fixed window (default 24 h). Once a client passes
//    its tier's per-route or per-client allowance, further unpaid quotes from that client in the window
//    get a small 402 that still carries a valid x402 v2 challenge (PAYMENT-REQUIRED header + the same
//    object in the body: x402Version, error, resource, accepts) but leaves out the Bazaar schema/examples
//    and GW8 funnel extras.
//    Tiers (user agent classified with classifyUA from buyers.js):
//      monitor: known x402 monitors, probers, observers, scanners and crawlers. A few full quotes per
//               route, and a small number per client, per 24 h.
//      other:   everyone else, including raw HTTP libraries and empty user agents (a real agent can use
//               those). A lower allowance than before, over 24 h, that a normal buyer should not reach.
//    Routes are keyed by the stats route template (normalizeRoute), so /api/coin/BTC and /api/coin/ETH
//    share one counter.
//    Never limited: any request carrying a payment signature, day pass, or tx hash; /mkt/ marketplace
//    routes; health/readiness; uptime monitors; Bazaar crawlers; our own Sentry health checker;
//    directory indexers (x402scan, PayAPI Market, Glama); CORS preflight; a client that paid or used a
//    day pass successfully in the last 24 h; anything that is not an unpaid 402.
//    GW8_QUOTE_LIMIT=off disables it.
//
// Client IP: CF-Connecting-IP, then True-Client-IP (both set by the Cloudflare edge in front of Render),
// then X-Forwarded-For. With two or more X-Forwarded-For entries, the entry just before the last one is
// used, because Render's proxy appends one hop and a client-supplied prefix sits further left. A single
// entry is used as is. The socket address is used only when no forwarded header exists.
// Only a truncated SHA-256 of the IP is kept, in memory only.

import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { classifyUA } from './buyers.js';
import { normalizeRoute } from './stats.js';

const OFF = /^(0|off|false|no|disabled)$/i;

function intEnv(name, dflt, min = 1) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt;
}

export function bandwidthConfig() {
    const mode = String(process.env.GW8_402_GZIP_MODE || 'origin').trim().toLowerCase();
    return {
        gzip402: !OFF.test(String(process.env.GW8_402_GZIP || 'on').trim()),
        gzipMode: mode === 'gzip-only' ? 'gzip-only' : 'origin',
        quoteLimit: !OFF.test(String(process.env.GW8_QUOTE_LIMIT || 'on').trim()),
        windowMs: intEnv('GW8_QUOTE_LIMIT_WINDOW_SEC', 86400) * 1000,
        monitorPerRoute: intEnv('GW8_QUOTE_MONITOR_PER_ROUTE', 3),
        monitorPerClient: intEnv('GW8_QUOTE_MONITOR_PER_CLIENT', 6),
        otherPerRoute: intEnv('GW8_QUOTE_OTHER_PER_ROUTE', 8),
        otherPerClient: intEnv('GW8_QUOTE_OTHER_PER_CLIENT', 24),
        paidExemptMs: intEnv('GW8_QUOTE_PAID_EXEMPT_SEC', 86400) * 1000,
        maxClients: intEnv('GW8_QUOTE_LIMIT_MAX_CLIENTS', 20000),
        gzipMinBytes: intEnv('GW8_402_GZIP_MIN_BYTES', 512, 0),
        logSec: intEnv('GW8_BANDWIDTH_LOG_SEC', 3600, 0),
    };
}

// Known bot names (from buyers.js) that are NOT treated as monitors.
const GENTLE_BOT_NAMES = new Set(['empty-ua', 'raw-http-lib']);
const EXEMPT_BOT_NAMES = new Set(['bazaar-crawler', 'uptime-monitor']);
const EXEMPT_UA = /bazaar|cdp-?(crawler|indexer|validator)|uptime|pingdom|statuscake|betteruptime|better-stack|checkly|site24x7|freshping|hetrix|cron-?job|render\/health|kube-probe|gw8-sentry-health|x402scan|payapi|glama/i;
const PAYMENT_HEADERS = ['payment-signature', 'x-payment', 'x-gw8-pass', 'x-payment-tx'];

/** 'exempt' | 'monitor' | 'other' for a request's user agent. */
export function uaTier(ua) {
    const s = String(ua || '');
    if (EXEMPT_UA.test(s)) return 'exempt';
    const c = classifyUA(s);
    if (c.cls !== 'bot') return 'other';
    if (EXEMPT_BOT_NAMES.has(c.name)) return 'exempt';
    if (GENTLE_BOT_NAMES.has(c.name)) return 'other';
    return 'monitor';
}

function isIp(s) {
    return typeof s === 'string' && s.length > 0 && s.length <= 64 && /^[0-9a-fA-F:.]+$/.test(s);
}

export function clientIp(req) {
    const h = (req && req.headers) || {};
    const cf = typeof h['cf-connecting-ip'] === 'string' ? h['cf-connecting-ip'].trim() : '';
    if (isIp(cf)) return cf;
    const tc = typeof h['true-client-ip'] === 'string' ? h['true-client-ip'].trim() : '';
    if (isIp(tc)) return tc;
    const xff = h['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        const parts = xff.split(',').map(s => s.trim()).filter(Boolean);
        // Render's proxy appends one hop. With 2+ entries, the one before that hop is the address the
        // edge saw; a client-supplied prefix sits further left and is ignored. A single entry is used as is.
        const pick = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
        if (isIp(pick)) return pick;
    }
    return (req && req.socket && req.socket.remoteAddress) || '';
}

function clientKey(ip) {
    return crypto.createHash('sha256').update('gw8-bw:' + ip).digest('hex').slice(0, 20);
}

// Bounded store: clientKey|tier -> { start, total, routes: Map(route -> n) }
const store = new Map();
// Recently paid clients: clientKey -> time of last successful paid or day-pass response.
const paidClients = new Map();

const startedAt = new Date().toISOString();
const counters = { unpaidQuotes: 0, fullQuotes: 0, compacted: 0, compactedMonitor: 0, compactedOther: 0, exemptRecentPaid: 0, gzipped402: 0 };

export function _resetQuoteLimitStore() {
    store.clear();
    paidClients.clear();
    for (const k of Object.keys(counters)) counters[k] = 0;
}
export function _quoteLimitStoreSize() { return store.size; }

/** In-memory counts since this process started. No IPs, no user agents. */
export function bandwidthCounters() {
    return { sinceBoot: startedAt, ...counters, trackedClients: store.size, recentlyPaidClients: paidClients.size };
}

function prune(now, cfg) {
    for (const [k, v] of store) if (now - v.start >= cfg.windowMs) store.delete(k);
    while (store.size > cfg.maxClients) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        store.delete(oldest);
    }
}

function prunePaid(now, cfg) {
    for (const [k, t] of paidClients) if (now - t >= cfg.paidExemptMs) paidClients.delete(k);
    while (paidClients.size > cfg.maxClients) {
        const oldest = paidClients.keys().next().value;
        if (oldest === undefined) break;
        paidClients.delete(oldest);
    }
}

/** Remember that this client just paid (or used a day pass) successfully. */
export function notePaid(ip, now = Date.now(), cfg = bandwidthConfig()) {
    if (!ip) return;
    const key = clientKey(ip);
    paidClients.delete(key);
    paidClients.set(key, now);
    if (paidClients.size > cfg.maxClients) prunePaid(now, cfg);
}

export function recentlyPaid(ip, now = Date.now(), cfg = bandwidthConfig()) {
    if (!ip) return false;
    const key = clientKey(ip);
    const t = paidClients.get(key);
    if (t === undefined) return false;
    if (now - t >= cfg.paidExemptMs) { paidClients.delete(key); return false; }
    return true;
}

/**
 * Count one full unpaid quote for this client+route in the given tier.
 * Returns true if this quote is over that tier's limit.
 */
export function noteQuote(ip, route, now = Date.now(), cfg = bandwidthConfig(), tier = 'other') {
    const key = clientKey(ip || 'unknown') + '|' + tier;
    const perRoute = tier === 'monitor' ? cfg.monitorPerRoute : cfg.otherPerRoute;
    const perClient = tier === 'monitor' ? cfg.monitorPerClient : cfg.otherPerClient;
    let e = store.get(key);
    if (!e || now - e.start >= cfg.windowMs) {
        if (e) store.delete(key);
        e = { start: now, total: 0, routes: new Map() };
        store.set(key, e);
    } else {
        store.delete(key);
        store.set(key, e);
    }
    if (store.size > cfg.maxClients) prune(now, cfg);
    const r = (e.routes.get(route) || 0) + 1;
    if (e.routes.size < 200 || e.routes.has(route)) e.routes.set(route, r);
    e.total += 1;
    return r > perRoute || e.total > perClient;
}

export function isExemptRequest(req) {
    if (!req) return true;
    if (req.method === 'OPTIONS') return true;
    const p = String(req.path || req.url || '').split('?')[0];
    if (p.startsWith('/mkt/') || p === '/mkt') return true;
    if (p === '/health' || p === '/api/ready') return true;
    const h = req.headers || {};
    for (const name of PAYMENT_HEADERS) if (h[name]) return true;
    if (req.query && req.query.tx) return true;
    if (uaTier(h['user-agent']) === 'exempt') return true;
    return false;
}

function encodingAllowed(ae, name) {
    const re = new RegExp('(^|,)\\s*' + name + '\\s*(;\\s*q\\s*=\\s*([0-9.]+))?\\s*(,|$)');
    const m = ae.match(re);
    if (!m) return false;
    if (m[3] !== undefined && Number(m[3]) === 0) return false;
    return true;
}

function shouldGzip(req, mode) {
    const ae = String((req.headers && req.headers['accept-encoding']) || '').toLowerCase();
    if (!ae) return false;
    const gz = encodingAllowed(ae, 'gzip');
    if (mode === 'gzip-only') return gz && !/\bbr\b/.test(ae);
    // Origin mode: Cloudflare asks the origin with "br, gzip" for every visitor, so gzip whenever the
    // origin is told gzip is acceptable, even alongside br. The edge adapts the encoding for the visitor.
    return gz;
}

function toBuffer(chunk, encoding) {
    if (chunk == null) return Buffer.alloc(0);
    if (Buffer.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
    return Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
}

/** Minimal but valid x402 v2 challenge: keeps version, error, resource and accepts exactly. */
export function compactChallenge(challenge) {
    const out = {};
    for (const k of ['x402Version', 'error', 'resource', 'accepts']) if (challenge[k] !== undefined) out[k] = challenge[k];
    return out;
}

/** Route template key, e.g. "GET /api/coin/:symbol". Falls back to the matched Express route, then the path. */
export function routeKey(req) {
    const method = String(req.method || 'GET').toUpperCase();
    const p = String(req.path || req.url || '').split('?')[0];
    let n = null;
    try { n = normalizeRoute(method, p); } catch { n = null; }
    if (n && !n.endsWith(' other')) return n;
    const rp = req.route && req.route.path;
    if (typeof rp === 'string') return method + ' ' + rp;
    if (n) return n;
    return method + ' ' + p.replace(/\/+$/, '').toLowerCase();
}

function isPaidSuccess(req, res) {
    const code = res.statusCode;
    if (!(code >= 200 && code < 300)) return false;
    const l = res.locals || {};
    // Only a verified payment or day pass counts, so a fake payment header on a free route cannot exempt a client.
    return l.gw8Access === 'x402' || l.gw8Access === 'daypass' || l.gw8Replay === true;
}

let logTimer = null;
function armLog(cfg) {
    if (logTimer || !cfg.logSec) return;
    let last = 0;
    logTimer = setInterval(() => {
        if (counters.compacted === last) return;
        last = counters.compacted;
        const c = bandwidthCounters();
        console.log('[bandwidth] since boot ' + c.sinceBoot + ': unpaid 402 quotes ' + c.unpaidQuotes + ', compacted ' + c.compacted + ' (monitor ' + c.compactedMonitor + ', other ' + c.compactedOther + '), gzipped 402 ' + c.gzipped402);
    }, cfg.logSec * 1000);
    if (typeof logTimer.unref === 'function') logTimer.unref();
}

function attachStats(req, res) {
    if (req.method !== 'GET' || req.path !== '/api/stats') return;
    const origJson = res.json;
    res.json = function (body) {
        try {
            if (body && typeof body === 'object' && !Array.isArray(body) && res.statusCode === 200 && body.bandwidth === undefined) {
                body = { ...body, bandwidth: bandwidthCounters() };
            }
        } catch { /* leave stats unchanged */ }
        return origJson.call(this, body);
    };
}

export function bandwidthMiddleware(req, res, next) {
    const cfg = bandwidthConfig();
    if (!cfg.gzip402 && !cfg.quoteLimit) return next();
    armLog(cfg);
    attachStats(req, res);
    const origEnd = res.end;
    const origWrite = res.write;
    let wrote = false;
    res.write = function (...args) { wrote = true; return origWrite.apply(this, args); };
    res.end = function (chunk, encoding, cb) {
        if (typeof chunk === 'function') { cb = chunk; chunk = undefined; encoding = undefined; }
        else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
        try {
            const ip = clientIp(req);
            if (cfg.quoteLimit && isPaidSuccess(req, res)) notePaid(ip, Date.now(), cfg);
            if (res.statusCode === 402 && !wrote && !res.headersSent && !res.getHeader('Content-Encoding')) {
                let body = toBuffer(chunk, encoding);
                const isHead = req.method === 'HEAD';
                let bodyChanged = false;
                // Loopback with no proxy headers is a local process or the test suite, never a public client
            // (public traffic arrives through Cloudflare/Render with CF-Connecting-IP or X-Forwarded-For).
            const localDirect = /^(127\.|::1$|::ffff:127\.)/.test(ip) && !req.headers['cf-connecting-ip'] && !req.headers['true-client-ip'] && !req.headers['x-forwarded-for'];
            if (cfg.quoteLimit && !localDirect && !isExemptRequest(req) && ip) {
                    counters.unpaidQuotes += 1;
                    const tier = uaTier(req.headers && req.headers['user-agent']);
                    if (recentlyPaid(ip, Date.now(), cfg)) {
                        counters.exemptRecentPaid += 1;
                        counters.fullQuotes += 1;
                    } else if (noteQuote(ip, routeKey(req), Date.now(), cfg, tier)) {
                        const pr = res.getHeader('PAYMENT-REQUIRED') || res.getHeader('payment-required');
                        let full = null;
                        try { full = pr ? JSON.parse(Buffer.from(String(pr), 'base64').toString('utf8')) : null; } catch { full = null; }
                        if (full && Array.isArray(full.accepts)) {
                            const compact = compactChallenge(full);
                            const small = { ...compact, gw8Quote: 'compact', note: 'Compact repeat quote: this client asked for many unpaid quotes in the current window. Payment terms (accepts) are unchanged. The full quote with Bazaar discovery details is sent again after the window resets.' };
                            res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(compact)).toString('base64'));
                            res.setHeader('X-GW8-Quote', 'compact');
                            counters.compacted += 1;
                            if (tier === 'monitor') counters.compactedMonitor += 1; else counters.compactedOther += 1;
                            if (!isHead) {
                                body = Buffer.from(JSON.stringify(small));
                                chunk = body;
                                encoding = undefined;
                                bodyChanged = true;
                            }
                        } else {
                            counters.fullQuotes += 1;
                        }
                    } else {
                        counters.fullQuotes += 1;
                    }
                }
                if (cfg.gzip402 && !isHead && body.length >= cfg.gzipMinBytes && shouldGzip(req, cfg.gzipMode)) {
                    const gz = zlib.gzipSync(body, { level: 6 });
                    if (gz.length < body.length) {
                        res.setHeader('Content-Encoding', 'gzip');
                        const vary = res.getHeader('Vary');
                        if (!vary) res.setHeader('Vary', 'Accept-Encoding');
                        else if (!/accept-encoding/i.test(String(vary))) res.setHeader('Vary', String(vary) + ', Accept-Encoding');
                        chunk = gz;
                        encoding = undefined;
                        bodyChanged = true;
                        counters.gzipped402 += 1;
                    }
                }
                // Only touch Content-Length and ETag when this patch changed the body.
                if (bodyChanged && chunk !== undefined && Buffer.isBuffer(chunk) && !isHead) {
                    res.setHeader('Content-Length', String(chunk.length));
                    if (res.getHeader('ETag')) res.removeHeader('ETag');
                }
            }
        } catch { /* never break a response because of the bandwidth patch */ }
        return origEnd.call(this, chunk, encoding, cb);
    };
    next();
}
