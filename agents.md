# GW8 Signal API: guide for AI agents

Base URL: `https://micro-saas-agent.onrender.com` · MCP: `https://micro-saas-agent.onrender.com/mcp` (Streamable HTTP, no sign-in)
Pay per call with x402 v2: USDC on Base (`eip155:8453`), asset `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. Base stays first in `accepts`.
Signal only. No trading, no custody, not financial advice. Full route list: `/openapi.json`. Short menu: `/llms.txt`. A2A agent card: `/.well-known/agent.json` (same document at `/.well-known/agent-card.json`).

## Every paid x402 route (brief first)
Row 1 is the daily crypto brief ($0.02): regime, top coins, BTC/ETH/SOL flows. Row 2 is the daily bundle ($0.025): that brief plus the full regime. The token safety screen ($0.01) is still here: honeypot, rug check, contract risk. `signal.verdict` is CLEAR, CAUTION, AVOID, or UNKNOWN. Example requests are the unpaid call; the 402 body includes `extensions.bazaar` input schema, output schema, and description.

<!--PAID_CATALOG-->

## How paying works (all paid calls)
Day pass first: `POST /api/pass/day` ($1.00) is the best value if you call more than N times (N = floor($1.00 / per-call price); $0.002 → more than 500, $0.005 → more than 200, $0.01 → more than 100, $0.02 → more than 50, $0.025 → more than 40, $0.05 → more than 20).
Polygon native USDC (`eip155:137`, `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`) is a second `accepts` entry, at the same price and the same payTo, on GET /api/rails, GET /api/rails/route, GET /api/regime, POST /api/pay/should-i-pay, and GET /api/coin/{symbol}. `POLYGON_PAYMENTS=off` removes it. Other routes stay Base only.
Solana USDC (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, payTo `3ZgRNAMaM39WQt7rvwMf7tZjQakZqA5ieULpoQuo4chD`) is a further entry on those same routes, same price. `SOLANA_PAYMENTS=off` removes it. The Solana payTo needs a USDC token account before a payment can settle.
1. Call the route with no payment. You get **402** and a `PAYMENT-REQUIRED` header (base64 JSON: `accepts[0].amount`, `payTo`, `network`). The JSON body leads with `dayPass`.
2. Sign it with an x402 client (e.g. `wrapFetchWithPayment` from `@x402/fetch`) and retry with `PAYMENT-SIGNATURE`.
3. **Bad input never costs money.** Invalid bodies get `400 {error, note:"no payment was taken"}` before any 402.
4. **No charge on failure.** We verify the payment, build the answer, and settle only if the answer is ready. If an upstream source is down you get 503 and are not charged.
5. **Idempotency / safe retry:** resending the *same* `PAYMENT-SIGNATURE` to the same URL within 15 minutes returns the same response (`X-GW8-Replay: true`) with no second charge. If you time out, retry with the same signature. Do not sign a new payment just to retry.
6. Many calls? `POST /api/pass/day` ($1.00) gives 24h of every paid data call via the `X-GW8-Pass` header (fair use 2000/day, 60/min). Bad input or upstream failures do not use up pass calls.

## Verify a receipt
Every paid response carries a receipt (Ed25519-signed when signing is enabled; see /.well-known/gw8-receipt-key `enabled`) (`receipt` in the body, plus `X-GW8-Receipt` + `X-GW8-Receipt-Signature` headers). The decision endpoints also return their own `decisionReceipt` / `reputationReceipt`.
- Free check: `POST /api/receipt/verify` with `{"payload": "<receipt.payload>", "signature": "<receipt.signature>", "data": <the result object without its receipt>}` → `{valid, dataMatches}`.
- Offline: Ed25519-verify `utf8(payload)` against `base64(signature)` with the key from `GET /api/proof/pubkey`. `response_sha256` = sha256 of `JSON.stringify(data)`.
- `query.requestSha256` = sha256 of the canonical JSON (sorted keys, no spaces) of what you sent. It proves which request the decision was for.

## Featured: daily crypto brief
- **GET /api/brief · $0.02 · MCP `get_daily_brief`.** Start here. Refreshed on each closed Kraken 4h bar (bars close every 4 hours, UTC-aligned): regime score, WaveTrend dot counts, top 10 coins by dot strength, and BTC/ETH/SOL Kraken large-print flows. The payload includes `builtAt`, `asOf`, `bar` (bar open), and `barClose`. If the BTC ETF flow check cannot be read, `etfCheckNote` says so in plain words and that check stays `unknown`. Free teaser `GET /api/brief/teaser` is today's regime only: risk-on, mixed, or risk-off, and the bar timestamp. Coin names, the score, check statuses, dots, and the flow dollars stay on this paid call.
- **GET /api/daily · $0.025 · MCP `get_daily_bundle`.** The brief plus the full Stage 1 regime (raw values and the rule behind each check) in one call. Buying `GET /api/brief` ($0.02) and `GET /api/regime` ($0.01) separately is $0.03. Same Base USDC payTo as the brief.

## Featured: token safety (rug check, honeypot, contract risk)
- **GET /api/verdict/{chain}/{address} · $0.01 · MCP `get_token_verdict`.** Use this before a swap, transfer, or approval when you need a token safety verdict: honeypot, token security, rug pull, scam token, and contract risk. CDP Bazaar service name: `GW8 Token Safety Verdict`. The 402 resource tags are `token safety`, `honeypot`, `rug-pull`, `scam-token`, and `contract-risk`. CDP chooses search order; this name and these tags do not promise a higher place in search results. Example: `GET /api/verdict/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?fresh=0`. Optional `?fresh=1` skips the 10-minute cache. Same screen and price: `GET /api/honeypot/{chain}/{address}` (example `GET /api/honeypot/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?fresh=0`). Before you pay, `GET /api/verdict/example` returns an example of the paid JSON. The unpaid 402 repeats that example. It is not a live screen of the address in your URL: a low/med/high teaser would give away the paid verdict, and it is not cheaper than the paid lookup.
- The paid JSON field `signal` is `{verdict, score, reasons:[{code, points, detail}], unknowns:[{code, detail, limitsVerdict}], sources:[{name, url, status, fetchedAt}], freshness:{checkedAt, cached, cacheTtlSec, ageSec}}`.
- `verdict` is **CLEAR**, **CAUTION**, **AVOID**, or **UNKNOWN**. CLEAR means score >= 75, every unknown has `limitsVerdict: false`, and no control rule that blocks CLEAR fired (mint, freeze, pause, hidden owner, unverified source, unlocked LP). A small flag such as an upgradeable proxy can still be CLEAR. AVOID means a honeypot, a blocked full transfer, mutable balances, a fake-token or airdrop-scam flag, or a score under 40. UNKNOWN means both sources answered and there is no security record and no DEX pair (`score` is null). CAUTION is everything else, including a source that failed while the other still had a record.
- A failed lookup (both sources down, or the only source that answered had nothing on file) is **503** and is not settled. UNKNOWN is a finished lookup. Data: GoPlus token security and DexScreener liquidity, no API key. Chains include base, ethereum, bsc, polygon, arbitrum, optimism, avalanche, solana, and the rest of `coverage.chains` on the result. Free example of the JSON shape: `GET /api/verdict/example`. Optional live sample when the route is in the free sample set: `?sample=1` (score and verdict only).

## Deep honeypot check, token brief, and bottom watch
- **GET /api/verdict-deep/{chain}/{address} · $0.03.** Deep honeypot check for rug pull, token safety, holder concentration, liquidity lock, and scam token. Same price and handler: `GET /api/honeypot-deep/{chain}/{address}`. Example: `GET /api/verdict-deep/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?fresh=0`. The paid `signal` is the $0.01 verdict plus `deep.holderConcentration.top10Pct`, `deep.liquidity` (amount and whether LP is locked or burned), `deep.privileges` (owner, mint, proxy, blacklist), `deep.tax` (buy and sell), and `deep.contractAge`. A field that cannot be read is `UNKNOWN`. GoPlus, honeypot.is, and DexScreener, each with a timeout. A failed lookup is not charged.
- **GET /api/token-brief/{chain}/{address} · $0.02.** Token safety plus price: one token brief and trade check. Example: `GET /api/token-brief/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?fresh=0`. `signal` is the $0.01 verdict plus `marketSnapshot` with price, 24h change, 24h volume, liquidity, and FDV.
- **GET /api/signals/crypto-bottom · $0.01.** Research data, not financial advice. Latest bottom-watch tells for BTC, ETH, SOL, XRP, AAVE, HYPE, MON, CC, and the rest of that set, computed on demand from public candles and cached about 10 minutes. Example: `GET /api/signals/crypto-bottom?fresh=0`. Each coin has `tells_count` and `tier`: **NONE** under 2 tells, **EARLY_TELL** at 2 or more, **CONFIRMED** only when that coin has 2 or more tells and BTC itself has reclaimed its prior 30-day low. Tells: sweep-and-reclaim of the 30-day low, 2x volume, RSI turning up from oversold, 4h higher low, funding or liquidation flush.

## May this agent pay, and here is the audit record

**Use this family when** an agent is about to pay a seller and needs a yes/no/ask-human decision plus a record of that decision.

Every decision response includes decisionReceipt or reputationReceipt plus X-GW8-Receipt and X-GW8-Receipt-Signature. Verify: POST /api/receipt/verify with {payload, signature, data?} → {valid, dataMatches}. Public key: GET /.well-known/gw8-receipt-key.

### POST /api/pay/should-i-pay · $0.02 · MCP `should_i_pay` (start here)
**Use this when** your agent is about to pay an invoice, merchant or x402 seller and you want one answer: **pay / dont_pay / ask_human**.
It runs the spend-policy check and the seller reputation check together. You pay once and get one signed audit record (`decisionReceipt` plus `X-GW8-Receipt` and `X-GW8-Receipt-Signature`).
```json
{"payment": {"amount": "0.05", "currency": "USDC", "chain": "base", "recipientId": "0x1111111111111111111111111111111111111111", "merchantCategory": "data-api", "timestamp": "2026-10-21T15:30:00Z"},
 "policy": {"currency": "USDC", "perTxLimit": "1", "rollingCap": {"limit": "10", "spentSoFar": "2.40"}, "allowedChains": ["base"], "requireApprovalAbove": "0.50"},
 "seller": {"address": "0x1111111111111111111111111111111111111111"},
 "sellerRules": {"onCaution": "ask_human", "onUnknown": "ask_human", "minScore": 50}}
```
Returns `{verdict, reasons:[{source, action, detail}], spend:{decision,...}, seller:{verdict, score, components,...}, decisionReceipt}`.
Rules (worst wins): spend deny or seller avoid → `dont_pay`. Spend needs_approval, seller caution/unknown (configurable), or recipientId ≠ the seller address scored → `ask_human`. Otherwise `pay`. Not charged if seller data is unavailable.
Optional `checks` (same price, opt-in): `{"paymentReadiness": true, "sellerIdentity": true, "url"?: "https://...", "maxAmountUsd"?: "0.05"}` (url defaults to `seller.endpoint`). `paymentReadiness` makes one unpaid probe of that x402 URL and reports the HTTP status, `PAYMENT-REQUIRED` header bytes (warning at 7,000 B, over limit above 8,190 B), the quote (v2 header or v1 body), networks, `payTo` format, and quoted price vs `payment.amount` / your budget. `sellerIdentity` reads `/.well-known/x402` and `/.well-known/agent.json` on the same https origin and reports `match`, `payTo_mismatch`, `no_discovery_manifest` or `unknown`; discovery files are self-declared, not proof of identity. Only https public hosts are probed; private addresses, redirects and slow hosts are refused or reported `unknown`. These checks can only make the verdict stricter. Without `checks`, the request and response are unchanged.

### POST /api/spend/check · $0.02 · MCP `check_spend_policy`
**Use this when** you only need to check a payment against the buyer's rules: per-tx limit, rolling cap (you send `spentSoFar`), categories, allow/deny lists, hours + timezone, assets/chains, and the human-approval threshold.
Body `{payment, policy}` (same shape as above). Returns `{decision: allow|deny|needs_approval, reasons, checks, remaining, decisionReceipt}`. Pure rules, no network, stateless.

### POST /api/seller/reputation · $0.01 · MCP `check_seller_reputation`
**Use this when** you want to know if an x402 seller is real before paying it.
Body `{"address": "0x…"}` (seller wallet on Base) and/or `{"endpoint": "https://…"}` (we read `payTo` from its unpaid 402), optional `lookbackDays` 1-90.
Returns `{score 0-100, verdict: trusted|caution|avoid|unknown, components:{distinctBuyers, washShare, walletAge, concentration, volume30d}, reasons, flags, reputationReceipt}`.
Data: public USDC transfers on Base (Alchemy Transfers API; keyless Blockscout fallback). Heuristic, not a guarantee. **Free first:** `GET /api/seller/reputation/status` → `{source, keyed, reachable, http_status}`. If `reachable` is false, paid calls return 503 and are not charged.

### Verify the record (free)
POST /api/receipt/verify with {payload, signature, data?} → {valid, dataMatches}. It verifies the Ed25519 signature. Public key: GET /.well-known/gw8-receipt-key.

## Featured: payment rails
- **GET /api/rails?amount=100 · $0.002 · MCP `get_payment_rails`.** Use this when choosing how to move a USD amount: live fee and speed for Base USDC, XRPL, Tempo and Arc vs card, plus a recommended rail.
- **GET /api/rails/route?chain=base&amount=1 · $0.005 · MCP `get_facilitator_route`.** Use this when you need one x402 facilitator and one chain for a payment of that size. The body leads with `recommended: {facilitator, chain, why}`. `alternatives`, `fee`, `settle_time`, and `status` (`up`, `down`, or `unknown`) are supporting fields. `status` is probed from each facilitator's public `/supported` endpoint (short timeout, cached a few minutes). A failed probe is `unknown`. Under $1 the lowest live exact fee wins. At $1 and above the pick stays on Base unless another up chain is cheaper by more than 1% of the payment. Passing `chain` never switches you off that chain.

## Truck fuel
- **GET /api/genius-act/stablecoin/{symbol} · $0.01 · MCP `get_genius_act_stablecoin`.** GENIUS Act readiness check for one USD stablecoin: issuer and permitted-issuer path, reserve composition vs the Sec. 4(a)(1)(A) permitted list, reserve reporting, yield note, watchouts, cited sources, and days to the Jan 18, 2027 effective date. Example: `GET /api/genius-act/stablecoin/USDC`. Free example: `GET /api/genius-act/example`. Free web checker: `/genius-act`. Informational readiness check, not legal advice or official attestation.
- **GET /api/genius-act/stablecoins · $0.005 · MCP `get_genius_act_table`.** Readiness table of covered USD stablecoins (USDC, USDT, PYUSD, USDP, RLUSD, USDG, USAT, USDS, DAI, FDUSD, USDE, TUSD, USDB, OUSD).
- **GET /api/landmine/{symbol} · $0.01 · MCP `get_landmine_verdict`.** One-call structural risk screen returning `LANDMINE`, `WATCH`, `CLEAR`, or `UNKNOWN`. Combines primary-source unlock cliffs (>=3% of circulating supply within 45 days), curated float/FDV overhang, Kraken/Coinbase/Binance delistings, 180-day DefiLlama hacks, and active Snapshot dilution votes (plus optional `?chain=&address=` GoPlus contract check). Unknown stays `UNKNOWN` — never guesses clear. Example: `GET /api/landmine/ONDO`. Free example: `GET /api/landmine/example`.
- **GET /api/landmine/calendar?days=45 · $0.005 · MCP `get_landmine_calendar`.** Upcoming primary-source >=3% token unlock cliffs within `days` (1-365, default 45), sorted soonest first, plus expiring `none_until` flags. Free example: `GET /api/landmine/example`. Watchlist webhook alerts: `POST /api/alerts/subscribe` ($0.50/30d) with `filter: "landmine"` and optional `symbols`.
- **GET /api/gatekeeper/{symbol}?chain=&address= · $0.02 · MCP `get_pretrade_gatekeeper`.** Pre-trade gatekeeper: one safe-to-trade call combining contract risk, liquidity, payment rails, and the Crypto Landmine check (unlock cliff >=3% in 45 days, delistings, hacks, dilution votes). Top-level `verdict` is `PASS`, `WARN`, or `BLOCK`, with `safe_to_trade`, `risk_score` 0-100, `blocking_reasons`, `warnings`, and `data_gaps`. Without `?chain=&address=` the contract and liquidity checks are not run and the verdict is `WARN` at best. A missing critical check never yields `PASS`. Example: `GET /api/gatekeeper/ONDO?chain=ethereum&address=0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3`. Free example: `GET /api/gatekeeper/example`.
- **GET /api/truck/fuel-surcharge?padd=4&base=1.25&mpg=6 · $0.005 · MCP `get_fuel_surcharge`.** Weekly U.S. EIA on-highway diesel for the U.S. or a PADD. Default is Rocky Mountain, PADD 4. Returns the price per gallon, the week-over-week change, `surchargePerMile = max(0, current - base) / mpg`, and the EIA release date. `base` is your base diesel price in USD per gallon (0 to 100). `mpg` is greater than 0 and at most 100. Public weekly page, no API key. Cached until the next Monday 17:30 America/New_York release, or Tuesday when that Monday is a federal holiday. Source: U.S. EIA.
- **GET /api/truck/carrier?dot=44110 · $0.01 · MCP `get_carrier_lookup`.** FMCSA carrier lookup by USDOT (`dot`) or MC/MX/FF docket (`mc`). Returns USDOT status (SAFER), operating authority by docket (Motus), insurance filings on record (Motus Insur; liability forms BMC-91, BMC-91X, BMC-35, BMC-82; bonds BMC-84/85 only with active broker or forwarder authority), out-of-service orders, safety rating, inspections and crashes. `status` is `ok`, `partial` or `not_found`; a source that fails is marked `unavailable` and its fields stay null. Public keyless sources. Informational, not a safety determination.
- **GET /api/truck/diesel?padd=4 · $0.005 · MCP `get_regional_diesel`.** EIA weekly on-highway diesel for the U.S. or a PADD (default Rocky Mountain, PADD 4): price per gallon, prior week, week-over-week change, gap vs the U.S. average, week ending, release date, and every region. Source: U.S. EIA.

## Value-capture and growth lane
Data and rule scores only. Every response has `disclaimer` and `sources`. Missing inputs stay null and lower confidence.

| Call | Price | Use this when |
| --- | --- | --- |
| GET /api/value/status | free | you need coverage and source health before paying |
| GET /api/growth/status | free | you need covered chains, thresholds and source health |

The paid value and growth routes are not featured here. They stay live at their own prices; see the paid table above or `/openapi.json`.

Repeated calls: day pass first. POST /api/pass/day ($1.00) is cheaper after more than N per-call payments (N = floor($1.00 / price): 66 for $0.015, 33 for $0.03, 14 for $0.07).

## Featured: crypto market data
| Call | Price | Use this when |
| --- | --- | --- |
| GET /api/coin/{symbol} | $0.002 | you need one coin's WaveTrend 4h state (cheapest) |
| GET /api/regime | $0.01 | you need risk-on / risk-off (Stage 1 score 0-4: ETF flows, BTC support, alt breadth, Fear & Greed) |
| GET /api/dots | $0.01 | you want every oversold/overbought WaveTrend band dot on 66 Kraken 4h pairs |
| POST /api/agent | $0.02 | you want regime + all dots in one shot |
| GET /api/brief | $0.02 | you want the brief (free teaser is today's regime only: /api/brief/teaser) |
| GET /api/rs | $0.02 | you want relative strength and sector scores |

Example output (`/api/coin/BTC`, inside `signal`): `{"asOf":"…","name":"BTC","wt1":-12.4,"wt2":-10.1,…,"disclaimer":"signal only, not financial advice"}`. Free delayed BTC-only sample: `GET /api/sample` (the closed 4h bar before the latest, not this paid coin call).

## Also paid (not on the homepage featured tiers)
- GET /api/govcontracts ($0.01). Example: `GET /api/govcontracts?ticker=PLTR&sector=ai`. Federal awards. DoD rows lag about 90 days. Free health: `/api/govcontracts/status`.
- GET /api/rules ($0.02). Example: `GET /api/rules`. CFTC and SEC crypto rule changes for 90 days. Free health: `/api/rules/status`.

## Access
Pass, weekly and alerts routes are not featured here. They stay live at their own prices; see the paid table above or `/openapi.json`.

## Free
`/api/brief/teaser` is today's regime only. `/api/sample` is a delayed BTC-only sample. Also free: `/api/verdict/example`, `/api/regime/example`, `/api/honeypot-deep/example` (same at `/api/verdict-deep/example`), `/api/truck/fuel-surcharge/example`, `/api/pay/should-i-pay/example` (static examples of the paid JSON, not live reads), `/api/seller/reputation/status`, `/track`, `/api/stats`, `/api/traffic`, `/api/sales`, `/api/proof/pubkey`, `/api/receipt/verify`, `/llms.txt`, `/openapi.json`, `/.well-known/x402`, `/.well-known/agent.json`, `/.well-known/agent-card.json`.
