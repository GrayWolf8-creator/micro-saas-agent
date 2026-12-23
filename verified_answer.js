// verified_answer.js — Proposal N1 "Verified answer" trust layer (offline prototype, Dec 23, 2026).
// Adds one top-level "verification" block to PAID answers on three routes that already sell:
//   GET /api/rails, GET /api/rails/route, GET /api/verdict/:chain/:address
// The block lists the source URLs, the source time, the last-verified time, and where the receipt is (Ed25519-signed when signing is enabled; see /.well-known/gw8-receipt-key).
// It is added beside "signal", never inside it, so signal bytes and receipt.response_sha256 (hash of signal) do not change.
// Free routes, the 402 challenge, prices, and every other paid route are untouched. Signal only, not financial advice.
import { ORIGIN, RECEIPT_KEY_PATH, VERIFY_PATH } from './trust.js';

export const VERIFIED_ROUTES = ['GET /api/rails', 'GET /api/rails/route', 'GET /api/verdict/:chain/:address'];

export function verifiedRouteKey(method, path) {
    const m = String(method || '').toUpperCase(), p = String(path || '');
    if (m !== 'GET') return null;
    if (p === '/api/rails') return 'GET /api/rails';
    if (p === '/api/rails/route') return 'GET /api/rails/route';
    const v = p.match(/^\/api\/verdict\/([^/]+)\/([^/]+)$/);
    if (v && v[1].toLowerCase() !== 'example') return 'GET /api/verdict/:chain/:address';
    return null;
}

const urlsIn = s => (String(s || '').match(/https?:\/\/[^\s;,)]+/g) || []).map(u => u.replace(/[.]+$/, ''));
const uniq = a => [...new Set(a.filter(Boolean))];
const iso = t => { const n = Date.parse(t); return Number.isFinite(n) ? new Date(n).toISOString() : null; };
const oldest = arr => { const ts = arr.map(iso).filter(Boolean).sort(); return ts[0] || null; };

const RECEIPT_INFO = () => ({
    inBody: 'receipt',
    headers: ['X-GW8-Receipt', 'X-GW8-Receipt-Signature'],
    publicKey: ORIGIN + RECEIPT_KEY_PATH,
    verify: ORIGIN + VERIFY_PATH,
    covers: 'receipt.response_sha256 is the SHA-256 of JSON.stringify(signal); verification is outside that hash'
});

// Pure. signal = the route's paid data object. receipt = body receipt built for this answer (may be null).
export function buildVerification(routeKey, signal, receipt = null) {
    const s = signal && typeof signal === 'object' ? signal : {};
    let sources = [], sourceTime = null, lastVerifiedAt = null, cached = null, timeNote = '';
    if (routeKey === 'GET /api/rails') {
        const rails = Array.isArray(s.rails) ? s.rails : [];
        sources = uniq(rails.flatMap(r => urlsIn(r && r.source)));
        if (rails.some(r => r && /Kraken/.test(String(r.source || '')))) sources.push('https://api.kraken.com/0/public/Ticker?pair=ETHUSD,XRPUSD');
        if (rails.some(r => r && r.rail === 'card')) sources.push('static published card reference rate (see signal.rails card source); not live');
        const live = rails.filter(r => r && r.status === 'live');
        sourceTime = oldest(live.map(r => r.dataAt));
        lastVerifiedAt = sourceTime;
        cached = typeof s.cached === 'boolean' ? s.cached : false;
        timeNote = 'sourceTime is the oldest live read among the live rails (each rail also has its own dataAt). Live reads are cached about 60s, so a cached answer keeps the earlier read time. Card is a static estimate with no read time.';
    } else if (routeKey === 'GET /api/rails/route') {
        sources = uniq(Array.isArray(s.sources) ? s.sources : []);
        sourceTime = iso(s.probedAt);
        lastVerifiedAt = sourceTime;
        cached = typeof s.cached === 'boolean' ? s.cached : null;
        timeNote = 'sourceTime = probedAt, when each facilitator public /supported endpoint was last probed (cached a few minutes). settle_time is a published chain block time, not a measured value.';
    } else if (routeKey === 'GET /api/verdict/:chain/:address') {
        sources = uniq((Array.isArray(s.sources) ? s.sources : []).map(x => x && x.url));
        sourceTime = iso(s.freshness && s.freshness.checkedAt) || iso(s.checkedAt);
        lastVerifiedAt = sourceTime;
        cached = s.freshness && typeof s.freshness.cached === 'boolean' ? s.freshness.cached : (typeof s.cached === 'boolean' ? s.cached : null);
        timeNote = 'sourceTime = freshness.checkedAt, when GoPlus and DexScreener were read for this screen (cached up to 10 minutes unless ?fresh=1).';
    } else return null;
    return {
        route: routeKey,
        sources,
        sourceTime,
        lastVerifiedAt,
        servedAt: new Date().toISOString(),
        cached,
        timeNote,
        receipt: { ...RECEIPT_INFO(), signed: receipt ? !!receipt.signed : null, alg: receipt ? (receipt.alg || null) : null, id: receipt ? (receipt.id || null) : null }
    };
}

// Returns the paid body with "verification" added for the three routes; other bodies are returned unchanged.
export function withVerification(req, body) {
    try {
        if (!body || typeof body !== 'object' || !body.signal || body.verification) return body;
        const key = verifiedRouteKey(req.method, req.path);
        if (!key) return body;
        const v = buildVerification(key, body.signal, body.receipt || null);
        return v ? { ...body, verification: v } : body;
    } catch (e) { console.error('[verified-answer] skipped', e && e.message); return body; }
}

// "Use when" line + documented errors, shown in the unpaid 402 JSON body under gw8 (not in the PAYMENT-REQUIRED header).
const USE_WHEN = {
    'GET /api/rails': 'Use when an agent must pick the cheapest or fastest payment rail for a USD amount before it pays or settles.',
    'GET /api/rails/route': 'Use when an agent must choose which x402 facilitator and which chain to pay one payment on.',
    'GET /api/verdict/:chain/:address': 'Use when an agent must screen a token for honeypot, rug pull, or contract risk before a swap, transfer, or approval.'
};
const COMMON_ERRORS = [
    { status: 402, error: 'PAYMENT_REQUIRED', when: 'No payment or pass header. Body and PAYMENT-REQUIRED header carry the x402 v2 quote. Nothing is charged.' },
    { status: 400, error: 'Payment verification failed', when: 'The payment signature was unreadable or the facilitator rejected it. No payment was taken.' },
    { status: 402, error: 'Payment settlement failed', when: 'Settlement failed after the data was built. No data is returned and nothing is created; retry is safe.' },
    { status: 503, error: 'upstream data unavailable, retry shortly', when: 'A required data source failed. Payment is verified but not settled, so no charge.' }
];
const ROUTE_ERRORS = {
    'GET /api/rails': [{ status: 400, error: 'amount must be a USD number > 0 and <= 10000000 (default 100)', when: 'Bad ?amount= on an unpaid call. No payment was taken.' }],
    'GET /api/rails/route': [{ status: 400, error: 'chain must be a mainnet name or CAIP-2 id ... / amount must be a USD number > 0 and <= 10000000 (default 1)', when: 'Bad ?chain= or ?amount= sent with a payment or pass header. Returned before verify, so no charge.' }],
    'GET /api/verdict/:chain/:address': [{ status: 400, error: 'unsupported chain or invalid address', when: 'Bad chain or address sent with a payment or pass header. Returned before verify, so no charge. The body lists supported chains.' }]
};
export function verifiedAnswerQuoteExtras(method, path) {
    const key = verifiedRouteKey(method, path);
    if (!key) return null;
    return {
        useWhen: USE_WHEN[key],
        verifiedAnswer: 'Paid answers add a top-level "verification" block: sources (source URLs), sourceTime, lastVerifiedAt, servedAt, cached, and where the receipt is (Ed25519-signed when signing is enabled; see /.well-known/gw8-receipt-key).',
        errors: [...(ROUTE_ERRORS[key] || []), ...COMMON_ERRORS]
    };
}
