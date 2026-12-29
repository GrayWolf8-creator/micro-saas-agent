// previews.js — free, static, clearly labeled examples of the paid JSON for the most-quoted routes that had no free example
// (staged offline Dec 28, 2026, quote-to-paid conversion). Same convention as GET /api/verdict/example and GET /api/genius-act/example:
// fixed illustrative values, no lookup of anything the caller sends, no upstream call, no payment, no signature.
// Prices are read from the existing price constants and never changed here.
import { DEEP_PRICE_USD } from './prices.js';
import { VERDICT_RULES, VERDICT_NOTE, VERDICT_TTL_SEC, VERDICT_CHAINS } from './upgrades.js';
import { FUEL_SURCHARGE_PRICE_USD, VERDICT_PRICE_USD } from './prices.js';
import { FUEL_EXAMPLE, DIESEL_SOURCE } from './diesel.js';
import { PAYDECISION_PLAN } from './paydecision.js';

export const PREVIEW_CACHE_CONTROL = 'public, max-age=3600';
const BASE = 'https://micro-saas-agent.onrender.com';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export const PREVIEW_PATHS = Object.freeze({
  regime: '/api/regime/example',
  deep: '/api/honeypot-deep/example',
  deepAlias: '/api/verdict-deep/example',
  fuel: '/api/truck/fuel-surcharge/example',
  shouldIPay: '/api/pay/should-i-pay/example'
});

// ---------- GET /api/regime ($0.01) ----------
// Shape of getRegime(): { asOf, score, outOf, checks: { etfInflows, btcQuietSupport, altsNotFreefall, noGreedChase }, disclaimer }.
export const REGIME_EXAMPLE_SIGNAL = Object.freeze({
  asOf: '2026-12-14T18:00:00.000Z',
  score: 3,
  outOf: 4,
  checks: {
    etfInflows: { status: 'pass', detail: { last3dNetUsdM: 412.5 }, rule: 'BTC spot ETF 3-day net flow > 0' },
    btcQuietSupport: { status: 'pass', detail: { close: 91250, low20d: 88400, pctAboveLow: 3.22, avgRange3dPct: 2.41 }, rule: 'BTC daily close within 5% of 20-day low (holding it) and 3-day avg range < 4%' },
    altsNotFreefall: { status: 'pass', detail: { median1dPct: 0.84, median3dPct: -1.12 }, rule: 'median daily change of ETH/SOL/LINK/XRP > -4% (1d) and > -8% (3d)' },
    noGreedChase: { status: 'fail', detail: { fearGreed: 68, label: 'Greed', weekend: false, btc1dPct: 1.35 }, rule: 'Fear & Greed < 60 and not a weekend pump (Sat/Sun UTC with BTC +3% on the day)' }
  },
  disclaimer: 'signal only, not financial advice'
});

export function regimeExampleBody() {
  return {
    free: true, example: true, live: false,
    note: 'Example of the paid GET /api/regime JSON (inside signal). Fixed illustrative values dated ' + REGIME_EXAMPLE_SIGNAL.asOf + ', not a live regime read. The paid call returns asOf, score 0-4 (checks passed), outOf 4, and checks etfInflows, btcQuietSupport, altsNotFreefall, noGreedChase, each with status (pass, fail, unknown), detail and rule. Cached up to 10 min.',
    paidRoute: 'GET /api/regime',
    paidPriceUsd: '0.01',
    freshness: 'Paid answer is cached up to 10 minutes. This example is fixed and does not change.',
    signal: structuredClone(REGIME_EXAMPLE_SIGNAL),
    disclaimer: 'signal only, not financial advice'
  };
}

// ---------- GET /api/honeypot-deep and /api/verdict-deep ($0.03) ----------
// Shape of buildDeepVerdict(): the $0.01 verdict fields plus engine gw8-token-verdict-deep/1 and deep{...}.
export const DEEP_EXAMPLE_SIGNAL = Object.freeze({
  engine: 'gw8-token-verdict-deep/1',
  chain: 'base',
  address: USDC,
  sources: [
    { name: 'goplus', url: 'https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=' + USDC, status: 'ok', fetchedAt: '2026-12-14T18:00:00.000Z' },
    { name: 'dexscreener', url: 'https://api.dexscreener.com/latest/dex/tokens/' + USDC, status: 'ok', fetchedAt: '2026-12-14T18:00:00.000Z' },
    { name: 'honeypot.is', url: 'https://api.honeypot.is/v2/IsHoneypot?address=' + USDC + '&chainID=8453', status: 'ok', fetchedAt: '2026-12-14T18:00:00.000Z' }
  ],
  freshness: { checkedAt: '2026-12-14T18:00:00.000Z', cached: false, cacheTtlSec: VERDICT_TTL_SEC, ageSec: 0 },
  checkedAt: '2026-12-14T18:00:00.000Z',
  cached: false,
  rules: [...VERDICT_RULES, 'Deep check adds holder concentration, liquidity lock, privileges, tax, and contract age. A missing read is UNKNOWN and does not by itself block CLEAR. honeypot.is isHoneypot forces AVOID. A honeypot.is timeout does not fail the lookup.'],
  note: VERDICT_NOTE,
  disclaimer: VERDICT_NOTE,
  coverage: { chains: Object.keys(VERDICT_CHAINS) },
  verdict: 'CLEAR',
  score: 90,
  reasons: [{ code: 'proxy', points: -10, detail: 'upgradeable proxy' }],
  unknowns: [],
  market: { symbol: 'USDC', priceUsd: 1, liquidityUsd: 2000000, volume24hUsd: 1000000, pairs: 12, topPair: 'https://dexscreener.com/base/' + USDC, pairAgeHours: 9600 },
  token: { name: 'USD Coin', symbol: 'USDC', holders: 1000000, trustListed: true },
  deep: {
    holderConcentration: { top10Pct: 12.5, status: 'ok' },
    liquidity: { amountUsd: 2000000, lockedOrBurned: true, lockedOrBurnedPct: 80, source: 'goplus', status: 'ok' },
    privileges: { owner: 'renounced', mint: false, proxy: true, blacklist: false, status: 'ok' },
    tax: { buyPct: 0, sellPct: 0, source: 'goplus', status: 'ok' },
    contractAge: { days: 400, createdAt: '2025-11-10T00:00:00.000Z', source: 'dexscreener', basis: 'pair_creation', status: 'ok' }
  }
});

export function deepExampleBody() {
  return {
    free: true, example: true, live: false,
    note: 'Example of the paid deep honeypot JSON (inside signal). Fixed illustrative values for Base USDC, not a screen of a contract you choose. GET /api/honeypot-deep/{chain}/{address} and GET /api/verdict-deep/{chain}/{address} ($' + DEEP_PRICE_USD + ') return the $' + VERDICT_PRICE_USD + ' verdict (CLEAR, CAUTION, AVOID, UNKNOWN) plus deep: holderConcentration, liquidity (USD, LP locked or burned), privileges, tax, contractAge. Missing reads stay UNKNOWN.',
    paidRoute: 'GET /api/honeypot-deep/{chain}/{address}',
    paidAlias: 'GET /api/verdict-deep/{chain}/{address}',
    paidPriceUsd: DEEP_PRICE_USD,
    freshness: 'Paid answer uses a 10-minute cache (?fresh=1 re-reads sources). This example is fixed and does not change.',
    signal: structuredClone(DEEP_EXAMPLE_SIGNAL),
    disclaimer: 'signal only, not financial advice'
  };
}

// ---------- GET /api/truck/fuel-surcharge ($0.005) ----------
export function fuelExampleBody() {
  const signal = {
    ...structuredClone(FUEL_EXAMPLE),
    cached: false,
    disclaimer: 'Weekly retail on-highway diesel from the public U.S. EIA page. Not a carrier fuel quote and not financial advice.'
  };
  return {
    free: true, example: true, live: false,
    note: 'Example of the paid GET /api/truck/fuel-surcharge JSON (inside signal) for ?padd=4&base=1.25&mpg=6. Fixed values from the EIA week ending ' + signal.weekEnding + ', not the current week. The paid call reads the latest EIA weekly release and returns pricePerGallon, previousPricePerGallon, weekOverWeek, weekEnding, releaseDate, basePerGallon, mpg, surchargePerMile = max(0, current - base) / mpg, source. Source: U.S. EIA.',
    paidRoute: 'GET /api/truck/fuel-surcharge?padd=4&base=1.25&mpg=6',
    paidPriceUsd: FUEL_SURCHARGE_PRICE_USD,
    freshness: 'EIA publishes weekly; the paid answer is cached until the next release. This example is fixed.',
    inputs: { padd: 'us or 1, 1A, 1B, 1C, 2-5 (default 4, Rocky Mountain)', base: 'required, USD per gallon', mpg: 'required, miles per gallon' },
    signal,
    source: DIESEL_SOURCE,
    disclaimer: signal.disclaimer
  };
}

// ---------- POST /api/pay/should-i-pay ($0.02) ----------
const SIP_DISCLAIMER = 'Deterministic combination of your spend policy and a heuristic public-data seller score. Not custody, not a payment, not a guarantee; the agent and its owner stay responsible for the payment.';
export const SHOULD_I_PAY_EXAMPLE_SIGNAL = Object.freeze({
  engine: 'gw8-should-i-pay/1',
  verdict: 'ask_human',
  reasons: [{ source: 'seller_reputation', action: 'ask_human', detail: 'seller verdict caution (score 58) -> ask_human' }],
  steps: [
    { source: 'spend_policy', action: 'pay', detail: 'spend decision allow' },
    { source: 'seller_reputation', action: 'ask_human', detail: 'seller verdict caution (score 58) -> ask_human' }
  ],
  sellerRules: { onCaution: 'ask_human', onUnknown: 'ask_human' },
  spend: { engine: 'gw8-spend-policy/1', decision: 'allow', reasons: [], checks: [{ rule: 'per_tx_limit', result: 'pass', detail: '0.05 <= per-tx limit 1' }], remaining: { perTx: '0.95' } },
  seller: { verdict: 'caution', score: 58, seller: { address: '0x1111111111111111111111111111111111111111' } },
  evaluatedFor: '2026-12-14T18:00:00.000Z',
  decisionReceipt: {
    endpoint: 'POST /api/pay/should-i-pay', accessType: 'PAY_DECISION',
    query: { type: 'gw8.should-i-pay', engine: 'gw8-should-i-pay/1', verdict: 'ask_human', spendDecision: 'allow', sellerVerdict: 'caution', sellerScore: 58, requestSha256: '<sha256 of canonical request JSON>' },
    signed: false, alg: 'none', signature: null,
    unsigned: 'example only: the paid call returns the Ed25519-signed decisionReceipt',
    verify_url: BASE + '/api/receipt/verify'
  },
  stateless: 'GW8 does not store the payment, policy, memo or seller you check.',
  disclaimer: SIP_DISCLAIMER
});

export function shouldIPayExampleBody() {
  return {
    free: true, example: true, live: false,
    note: 'Example of the paid POST /api/pay/should-i-pay JSON (inside signal). Fixed illustrative values, not a check of any seller. The paid call takes {payment, policy, seller, sellerRules?} and returns one verdict (pay, dont_pay, ask_human), reasons, steps, the spend-policy result, the seller reputation result, and an Ed25519 decisionReceipt. Optional checks {url, paymentReadiness, sellerIdentity} add paymentReadiness and sellerIdentity blocks. The receipt in this example is unsigned.',
    paidRoute: 'POST /api/pay/should-i-pay',
    paidPriceUsd: PAYDECISION_PLAN.priceUsd,
    freshness: 'Computed per request from your body and current public seller data. This example is fixed.',
    exampleRequest: {
      payment: { amount: '0.05', currency: 'USDC', chain: 'base', recipientId: '0x1111111111111111111111111111111111111111', merchantCategory: 'data-api', timestamp: '2026-12-14T18:00:00Z', agentId: 'research-agent-1' },
      policy: { currency: 'USDC', perTxLimit: '1', rollingCap: { limit: '10', spentSoFar: '2.40' }, allowedChains: ['base'], allowedAssets: ['USDC'], requireApprovalAbove: '0.50' },
      seller: { address: '0x1111111111111111111111111111111111111111' }
    },
    signal: structuredClone(SHOULD_I_PAY_EXAMPLE_SIGNAL),
    disclaimer: SIP_DISCLAIMER
  };
}

/** 402-body freeExample objects, same shape as the verdict route's freeExample (body only; never in PAYMENT-REQUIRED). */
export const previewFreeExample = {
  regime: () => ({ ...regimeExampleBody(), url: BASE + PREVIEW_PATHS.regime }),
  deep: () => ({ ...deepExampleBody(), url: BASE + PREVIEW_PATHS.deep }),
  fuel: () => ({ ...fuelExampleBody(), url: BASE + PREVIEW_PATHS.fuel }),
  shouldIPay: () => ({ ...shouldIPayExampleBody(), url: BASE + PREVIEW_PATHS.shouldIPay })
};
