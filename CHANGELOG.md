\# GW8 Micro-SaaS Agent — System Changelog \& Master Log



All notable changes, architectural updates, and deployment milestones for the Scout Telemetry Infrastructure \& x402 Gateway will be documented here.



\---



\## \[Unreleased]

### Free routes no longer preview the paid brief (2026-11-30)
- `GET /api/brief/teaser` is today's regime only: risk-on, mixed, or risk-off, and the bar timestamp, plus a pointer to `GET /api/brief` ($0.02). Coin names, scores, dots, and flows stay on the paid brief.
- `GET /api/sample` and MCP `get_sample` return BTC only, from the closed 4h bar before the latest, with `delayed: true` and `asOf`. ETH, SOL, LINK, XRP, and the band-dot count are not in that response. Both routes stay free.

### Receipt copy follows the signing flag, and /api/rails has an output schema (2026-11-22)
- Docs and discovery say a paid response carries a receipt (Ed25519-signed when signing is enabled; see `/.well-known/gw8-receipt-key` `enabled`). `GET /api/rails` publishes an output schema for the JSON `buildRails` already returns, including `recommended`, `sourceStatus`, and `asOf`. Docs and schema only. No price, route, wallet, network, handler, or signing-logic change.

### Discovery copy is 1.2.1, and free crawler aliases (2026-11-20)
- OpenAPI, the A2A agent card, the MCP server card, and `GET /` say version `1.2.1`. The npm `package.json` version stays `1.0.0`. Static `mcp.json` matches `GET /mcp.json` (Base-only payment copy; `mcpInBand` is filled in at request time).
- HTTP discovery (`/openapi.json`, `/.well-known/agent.json`, `/llms.txt`, `/`, `README.md`) names the five paid HTTP routes that accept Base, Polygon, and Solana: `GET /api/rails`, `GET /api/rails/route`, `GET /api/regime`, `POST /api/pay/should-i-pay`, and `GET /api/coin/{symbol}`. Other paid HTTP routes stay Base-only. MCP copy does not claim Polygon or Solana.
- `README.md` documents the live `$1.00` day pass (`POST /api/pass/day`, 24h, `X-GW8-Pass`, fair use 2000/day and 60/min). No price or wallet change.
- Free aliases: `GET /health` (same body as `GET /api/ready`, not counted in stats), `GET /pay` (redirect to `/pay.html`), `GET /robots.txt`, and `GET /sitemap.xml`.

### Render waits for the brief before sending traffic (2026-11-19)
- `GET /api/ready` is free and not counted in stats. It returns 503 while the first brief prewarm is still running, and 200 when that attempt finishes (success or failure), when prewarm is off, or 60 seconds after boot. `GET /` is unchanged.
- A cold `GET /api/brief/teaser` waits at most 3 seconds, then returns 503 with `Retry-After: 5`. A paid `GET /api/brief` does the same before payment verification, so a not-ready brief is not settled.
- There is no `render.yaml` in this repo. The Render dashboard health check path has to be set to `/api/ready` by hand.

### Paid brief is pre-warmed so a request does not pay for a cold build (2026-11-19)
- On process start, the brief build runs in the background. The server listens immediately and does not wait for it.
- A timer rebuilds the brief 75 seconds after each Kraken 4h close (UTC hours 0, 4, 8, 12, 16, and 20) and then re-arms itself. The timer is unref'd. `NODE_ENV=test` or `BRIEF_PREWARM=off` turns it off. No new secret and no price change.
- While that rebuild is running, a request gets the previous brief immediately when it is at most one bar old. `bar`, `barClose`, and `asOf` stay the older bar. A copy older than that waits for the new build. A failed background build is logged and the last good brief is kept. The free teaser is read from that same cached brief.

### Paid brief refreshes each closed 4h bar; ETF check names a blocked source (2026-11-19)
- `GET /api/brief` ($0.02) is rebuilt when a new Kraken 4h bar closes, and concurrent buyers share that one build. The payload adds `builtAt`, `asOf`, `bar`, and `barClose`. Price, route, and payment are unchanged.
- The BTC ETF regime check still scores the last 3 daily net totals the same way (sum > 0 is pass). Farside is read first, with a browser-like request and one retry. If that page is blocked, the check uses CoinBoss's public no-key US spot BTC ETF totals. If both fail, the check stays `unknown` and `etfCheckNote` says why in plain words.
- 402 text, OpenAPI, MCP `get_daily_brief`, `/agents.md`, and `/llms.txt` say the brief refreshes on each closed 4h bar.

### Own wallets tagged as self in /api/stats (2026-11-18)
- Settled payments from GW8's own public test wallet `0x605885d301e739a78ebceb60f955df392ad6c1f1` now count as `self`, not `likelyBuyer` or grader. The address is a built-in public list in `buyers.js` (`GW8_OWN_WALLET_ADDRESSES`). Optional env `GW8_OWN_WALLETS` (comma-separated public addresses, not a secret) can add more. No Render env change is required for the built-in address.
- `/api/stats` audience `payers.self` and `settledPaidCalls.self` pick this up at read time for the built-in list; a wallet already stored as a grader is still reported as `self` when it is on the list. Live counts change only after this is deployed.

### Solana USDC on the same five routes (2026-11-17)
- After Base and Polygon, `accepts` on GET /api/rails, GET /api/rails/route, GET /api/regime, POST /api/pay/should-i-pay, and GET /api/coin/{symbol} can list Solana mainnet USDC (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`). The amount matches that route's Base price. payTo is `3ZgRNAMaM39WQt7rvwMf7tZjQakZqA5ieULpoQuo4chD`, set next to the Base payout address. `extra.feePayer` is read from the public facilitator and is not hardcoded. `SOLANA_PAYMENTS` defaults to on; `off` removes the entry.
- Verify and settle go to `https://facilitator.payai.network` with no API key. Docs: https://docs.payai.network/x402/solana-mainnet-express and https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md . If the payTo has no USDC token account, settlement is refused and nothing is submitted. PayAI does not create that account.
- `/pay.html` can pay the Base, Polygon, or Solana accept when the route's 402 lists it. Base stays the default and still signs Base EIP-3009.

### Polygon USDC on five paid routes (2026-11-17)
- The 402 `accepts` list on GET /api/rails, GET /api/rails/route, GET /api/regime, POST /api/pay/should-i-pay, and GET /api/coin/{symbol} now has a second entry: Polygon mainnet (`eip155:137`), native USDC `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`, the same atomic amount as that route's Base price, and the same payTo as Base. Base USDC stays first and is otherwise unchanged. Other paid routes, prices, OpenAPI prices, and the payout address are unchanged.
- Those three extra routes are the paid methods with the most 2xx calls in GET /api/stats over 30 Mountain Time days, OPTIONS excluded: regime 9, should-i-pay 6, then a tie at 3 between coin, verdict, and govcontracts. likely-buyer paid calls break the tie (coin 2, verdict 1, govcontracts 1). GET /api/sales could not rank three routes: the on-disk log has two settlements (rails/route and the fuel surcharge).
- Polygon verify and settle go to the public facilitator `https://x402.polygon.technology` (no new secret). Docs: https://docs.polygon.technology/payment-services/agentic-payments/x402/intro and https://docs.polygon.technology/payment-services/agentic-payments/x402/guides/quickstart-sellers . Base payments still use the CDP facilitator and still require the existing CDP keys.
- `POLYGON_PAYMENTS` defaults to on. Set it to `off` to drop the Polygon entry from `accepts` without a code change.

### Token safety verdict name and tags (2026-11-06)
- `resource.serviceName` on `GET /api/verdict/{chain}/{address}` and the existing same-handler alias `GET /api/honeypot/{chain}/{address}` is `GW8 Token Safety Verdict`. It was `GW8 Honeypot Check`. The MCP tool id stays `get_token_verdict`; its title is `Token safety verdict`.
- Resource tags are `honeypot`, `token safety`, `rug-pull`, `scam-token`, `contract-risk`. The plain phrase `token safety` takes the slot of the hyphenated `token-safety` tag. Bazaar keeps at most five tags, so the other four prior tags stay and both forms are not published together.
- Price stays $0.01 (amount `10000`). Routes, settlement fields, scoring, and the response shape are unchanged. This does not claim a change in CDP Bazaar search rank.
- CDP Bazaar copies `serviceName` and `tags` from the resource block echoed on a settled payment. Refreshing the live index with this wording would take a later settlement of the updated 402. That settlement was not run. The settlements on 2026-11-05 already indexed the previous name and tags.

### Deep honeypot check, token brief, and crypto bottom watch (2026-11-05)
- `GET /api/verdict-deep/{chain}/{address}` is **$0.05**. Alias `GET /api/honeypot-deep/{chain}/{address}` is the same handler and price. It returns the $0.01 verdict plus holder concentration (top-10 %), liquidity amount and whether LP is locked or burned, owner/mint/proxy/blacklist privileges, buy and sell tax, and contract age. Missing reads are UNKNOWN. Sources are GoPlus, honeypot.is, and DexScreener, each with a timeout. Verdict is CLEAR, CAUTION, AVOID, or UNKNOWN. The $0.01 route is unchanged.
- `GET /api/token-brief/{chain}/{address}` is **$0.02**. One call returns the $0.01 safety verdict plus a market snapshot: price, 24h change, 24h volume, liquidity, and FDV.
- `GET /api/signals/crypto-bottom` is **$0.01**. Research data, not financial advice. Per coin (BTC, ETH, SOL, XRP, AAVE, HYPE, MON, CC, and the rest of that set): sweep-and-reclaim of the 30-day low, 2x volume, RSI turning up from oversold, 4h higher low, and funding or liquidation flush. `tells_count` and tier NONE, EARLY_TELL at 2 or more, CONFIRMED only when BTC itself has reclaimed. Computed on demand from public Kraken OHLC, with Binance public klines as fallback, and cached about 10 minutes.
- All three are in the paid catalog that feeds `/llms.txt`, `/agents.md`, `/.well-known/x402`, `/.well-known/agent.json`, `/openapi.json`, and `/pay.html`. Verdict stays first. Each 402 carries bazaar input and output schemas. `/api/sales` counts them on their route templates. Existing prices and handlers are unchanged.

### Agent discovery files and honeypot search terms (2026-11-05)
- `GET /.well-known/agent.json` and `GET /.well-known/agent-card.json` serve one A2A agent card. The first skill is the token safety screen. Every paid x402 route is a skill, with method, price, and an example request.
- `/llms.txt`, `/agents.md`, `/.well-known/x402`, and `/openapi.json` list every paid route from the same catalog, verdict first, with price, description, and example request. `/.well-known/x402` `resources[0]` stays the day pass.
- Each paid 402 already carries `extensions.bazaar`. Output schemas are filled from the response example when a route has no hand-written schema. GETs with no query string advertise `sample=0` so `queryParams` is not an empty object.
- Verdict 402 copy now uses the words paying agents search for: honeypot check, honeypot, rug pull, rug check, token safety, token security, scam token, contract risk. Service name is `GW8 Honeypot Check`. Tags are `honeypot`, `token-safety`, `rug-pull`, `scam-token`, `contract-risk`. Input and output schema descriptions use the same words. Price stays $0.01.
- `GET /api/honeypot/{chain}/{address}` is the same screen, same price, and same handler as `/api/verdict/{chain}/{address}`. The path is so a Bazaar URL match can find a honeypot check. It does not change settlement.

### Which paid routes sold (2026-11-05)
- `GET /api/sales` (free, public, not an x402 route and not in the Bazaar paid list): counts of successful sales by route template, surface, and UTC day. `paid` is a new x402 facilitator settlement (HTTP, not a safe-retry replay) or an MCP in-band settlement, or a RapidAPI/Apify proxy response of 2xx. `pass` is a call served by a day pass (the USDC sale is `POST /api/pass/day`). `quotes` is every HTTP 402. `sample` and `free` are unpaid 2xx. `?days=` is 1..35, default 7.
- The response is route names, counts, and dates only. No IPs, wallet addresses, headers, query strings, or request bodies.
- Persistence without a new service or secret: `data/sales-counts.json` on the instance disk (reloaded on boot, about 35 days) plus one stdout line per sale, `[gw8-sale] {"v":1,"day","route","surface","event":"paid"}`. SIGTERM/SIGINT also prints `[gw8-sales-snapshot]` with the aggregates. Render free disk is wiped on redeploy and can be wiped when the instance sleeps, and this process does not read the logs back, so after a wipe the endpoint shows only what the file still holds. Older sales stay in the Render logs for as long as Render keeps them: search for `[gw8-sale]`.
- Prices, the payment flow, and the payout wallet are unchanged. `/api/stats` and `/api/traffic` are unchanged apart from a link to `/api/sales`.

### Stats Redis command use (2026-10-31)
- Per-request stats and traffic counters are summed in memory and flushed to Upstash about every 5 minutes, and on SIGTERM/SIGINT, as one APPEND per dirty key (`gw8:stats:buf:<MT day>`, `gw8:traffic:v1:buf:<UTC day>`). `/api/stats` and `/api/traffic` merge those buffers with anything not yet flushed, so the report shapes and day boundaries stay the same. A hard crash can drop up to about 5 minutes of counts; a deploy flush does not.
- A failed Redis read of the alerts (and weekly-brief) subscriber list no longer looks like an empty list. Subscribe or cancel will not SET over the stored list unless the read succeeded.

### Token safety verdict (2026-11-05)
- `GET /api/verdict/{chain}/{address}` stays **$0.01**. `signal.verdict` is now CLEAR, CAUTION, AVOID, or UNKNOWN, with scored reasons, unknowns (`limitsVerdict`), source status, and freshness. GoPlus plus DexScreener. Failed lookups return 503 and are not settled. A completed UNKNOWN (both sources answered, nothing on file) is a finished lookup.
- Chains are every slug both public APIs answer: the previous five, plus polygon, optimism, avalanche, linea, scroll, zksync, mantle, opbnb, cronos, gnosis, blast, unichain, berachain, sonic, worldchain, abstract, soneium, and story. Tron is not included.
- Bazaar: the 402 description names token safety, rug check, honeypot, and contract risk. Tags are `token-safety`, `rug-check`, `honeypot`, `contract-risk`, `goplus`. Optional `?fresh=1` is a real query param so `queryParams` is not `{}` (CDP validate rejects an empty object). Output example and schema describe the screen. Price unchanged.

### Request traffic report (2026-10-27)
- `GET /api/traffic` and `GET /traffic.html`: route template x HTTP status x UTC day, surfaces (x402 `/api`, RapidAPI `/mkt/rapidapi`, free/public), and a capped sanitized list of unmatched probe paths (`/.env`, `/wp-admin`, and the rest). Extends `stats.js`; the Mountain Time audience/conversion counters are unchanged.
- Not on the x402 paywall. These URLs are not counted in the report. No IPs, headers, bodies, or payment payloads are stored.
- Since-boot totals are in-memory and clear on restart. Daily rollups use Upstash Redis when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set (about 35 days); otherwise daily totals also clear on restart.
- Optional gate: set `TRAFFIC_REPORT_TOKEN` in the Render environment (do not commit a value). When set, send `Authorization: Bearer <token>`. When unset, the report is public, same as `/api/stats`.

### Value-capture score, growth-lane screen, and quote conversion (2026-10-27)
- Paid value-capture routes: `GET /api/value/:symbol` ($0.015), `GET /api/value` ($0.03), `GET /api/value/:symbol/history` ($0.07), plus free `GET /api/value/status`. Paid growth-lane routes: `GET /api/growth/:chain` ($0.015), `GET /api/growth` ($0.03), `GET /api/growth/history` ($0.07), plus free `GET /api/growth/status`. Public DefiLlama and Kraken data only. Every payload has `disclaimer` and `sources`. Missing supply, unlock and RWA figures stay null.
- Day pass is listed first on 402 bodies, `/.well-known/x402`, OpenAPI 402 descriptions and `/llms.txt`, with "best value if you call more than N times" computed from current prices.
- Free `?sample=1` on the three fallback most-quoted routes (verdict, coin, rails) when no quote counters are stored. Truncated preview, per-address daily cap (`GW8_SAMPLE_DAILY_CAP`, default 20).
- `/api/stats` adds `audience.conversion`: likely-bot quotes (known user-agents, repeat no-payment address hashes, grader wallets) versus likely real buyers, with quote-to-paid for the real-buyer group. Existing totals, routes and audience buckets are unchanged.
- Every paid GET discovery challenge now declares a `queryParams` input schema (including the seven GETs that previously had none). Optional non-secret bases: `GW8_LLAMA_BASE`, `GW8_STABLES_BASE`, `GW8_COINS_BASE`, `GW8_KRAKEN_BASE`.

### GET quotes for POST-only paid routes, for x402dash (proposal 26, 2026-10-23)
- x402dash's listing checker only sends GET, so it only listed GET routes. An unpaid GET to `/api/spend/check`, `/api/seller/reputation`, `/api/pay/should-i-pay`, `/api/alerts/subscribe`, `/api/brief/weekly/subscribe` and `/api/pass/day` now returns the same 402 challenge as an unpaid POST (same accepts, price, description, bazaar schema with method POST), plus `Allow: POST`.
- A GET never delivers, verifies, settles or uses a day pass: with PAYMENT-SIGNATURE / X-PAYMENT / X-GW8-Pass / X-Payment-Tx / ?tx= it returns 405 "use POST" with "no payment was taken". POST behavior and pricing unchanged (product configs moved into shared factories). Tests: `test/get_quote_p26.test.js`.

### Keyed seller-reputation data source (2026-10-21)
- Blockscout answers Render with a Cloudflare 403, so the seller reputation and should-i-pay checks always returned 503 (free). `reputation.js` now has a provider layer: when the server env var `ALCHEMY_API_KEY` is set it reads Base USDC transfers from the Alchemy Transfers API (`alchemy_getAssetTransfers` on base-mainnet: erc20, USDC contract only, fromBlock = last ~91 days, newest 1000 in + out, plus the first-ever transfer for wallet age); without it, keyless Blockscout as before.
- Same filters (canonical USDC only, $0.001 floor, 90-day window, 8s timeouts, 8 MB cap), same scoring, same "not charged when the data is unavailable". Should-i-pay uses the same layer.
- The key is read from process.env at call time only and sent only in the `Authorization: Bearer` header (never in a URL). Errors carry no provider text, and a scrubber removes anything key-like before an error can reach a response.
- `GET /api/seller/reputation/status` now reports the active `source` (alchemy | blockscout) and `keyed`, probing the active source. It never shows the key or a URL.
- Output `data.provider` says which source scored the seller. Tests: `test/keyed-source.test.js` (10, offline, fake placeholder key, including "key never appears in output, errors or logs").

### Should-I-pay, agents.md, repricing, featured cleanup (2026-10-21)
- New paid POST /api/pay/should-i-pay ($0.02, x402; day pass accepted) + MCP tool should_i_pay: {payment, policy, seller, sellerRules?} -> spend-policy check + seller reputation -> one verdict pay / dont_pay / ask_human (worst wins), reasons, both sub-results and ONE signed decisionReceipt (accessType PAY_DECISION). Validate-first 400; not charged when the seller data source is unavailable. New paydecision.js; reputation.js gains evaluateSellerReputation (shared, no behavior change).
- New /agents.md (linked from /, llms.txt, README, pay.html): "use this when" per endpoint, examples, prices, idempotency, receipt verification.
- Category keywords (catalog.js) prefixed on openapi summaries (+ openapi tags), 402 descriptions and MCP tool descriptions: Payment decision, Spend policy, Seller reputation, Token risk check, Payment rails, Market data, Access.
- Reprice: seller reputation $0.02 -> $0.01 (10000), rails $0.01 -> $0.002 (2000), coin snapshot $0.005 -> $0.002 (2000). Spend check stays $0.02.
- pay.html: new "Agent payments" group (should-i-pay, spend check, seller reputation) that sends a fixed valid sample body, so a human can settle these POST routes from a wallet (the old page sent {} which now gets 400).
- No longer featured (routes, MCP tools, openapi and /.well-known/x402 unchanged): /api/rules, /api/rwa, /api/govcontracts dropped from / tiers, llms.txt menus, x-guidance, agents.md and pay.html; openapi tags them not-featured.

### x402 seller reputation check (2026-10-21)
- New paid POST /api/seller/reputation ($0.02, x402; day pass accepted) + MCP tool check_seller_reputation. Agent sends a seller wallet on Base and/or an x402 endpoint URL (payTo read from its unpaid 402 challenge; https only, public hosts only, no redirects, 5s timeout). Returns score 0-100, verdict trusted / caution / avoid / unknown, components, reasons, flags and a signed receipt built with trust.js buildReceipt (query carries requestSha256 and dataSha256 of the scored transfers).
- Data: public USDC Transfer history from Blockscout's keyless Etherscan-compatible API (newest 1000 transfers + first-ever transfer, 8s timeouts, 8 MB cap, max 90-day window; REPUTATION_EXPLORER_URL can point at another Blockscout). Canonical USDC only; dust < $0.001 and lookalike tokens ignored.
- Scoring (new reputation.js, pure + deterministic): buyers /30, wash share (self-transfers + round-trip payers) /25, wallet age /15, top-payer concentration /20, 30d organic volume /10. avoid if score < 40, wash >= 50% or payTo mismatch; trusted needs >= 70, >= 5 organic buyers and >= 30d age; unknown when no payments in the window.
- Validate-first: malformed bodies get 400 {error, note:'no payment was taken'} before the x402 challenge or pass check. Data source down -> 503, not settled / pass call refunded. Stateless: the checked address/endpoint is not stored. Listed in /, openapi, /.well-known/x402, llms.txt, MCP server card, stats, 402 paid-adds. 10 offline tests.
- Free GET /api/seller/reputation/status: {source:'blockscout', reachable, http_status, latency_ms, checked_at, cached, cache_ttl_s}. One fixed probe (newest 1 USDC transfer of the USDC contract; no user input), 4s timeout, 64 KB cap, cached 60s with a shared in-flight probe, no receipt, no URL/env in the output. 4 offline tests (reachable, 403, timeout, cache hit).

### Spend-policy check for AI agents (2026-10-21)
- New paid POST /api/spend/check ($0.02, x402; day pass accepted) + MCP tool check_spend_policy. Agent sends {payment, policy}; returns allow / deny / needs_approval, the rules that fired, every check, remaining limits and a signed decision receipt built with trust.js buildReceipt (same Ed25519 key, /api/proof/pubkey; checkable at free /api/receipt/verify; signed:false when no key). The receipt's signed fields carry query.requestSha256 (hash of the exact request) and response_sha256 (hash of the evaluation).
- Rules: currency match (no FX), deny list, allow list (onUnlisted deny|needs_approval), blocked/allowed merchant categories, allowed assets, allowed chains, allowed hours + IANA timezone (+days, overnight windows), per-tx limit, rolling cap (caller supplies spentSoFar), human-approval threshold. Exact decimal math (BigInt), deterministic.
- Stateless: nothing about the payment/policy/memo is stored or logged. Invalid bodies get 400 before payment (no charge). New spend.js; listed in /, openapi, /.well-known/x402, llms.txt, MCP server card, stats, 402 paid-adds. Not custody, no payment execution.

### Retire manual tx-hash redemption (2026-10-19)
- `/api/agent` with X-Payment-Tx or ?tx= now returns 410 MANUAL_TX_RETIRED plus the x402 challenge; no data. Anyone could redeem a public transfer to the payout wallet. Stats showed 0 uses. ethers import dropped from server.js (dependency left in package.json). x402 flows unchanged.

### Buyer-vs-bot stats + trust/funnel (2026-10-19)
- Stats: audience split (known x402 monitors/indexers/graders, crawlers, empty UA = bot; else likely buyer; GW8_OWN_WALLETS = self). Per-route buyer/bot quotes and paid calls, unique/repeat/returning payers by anonymized id, top bot names. Legacy totals unchanged except safe-retry replays are tallied as "other", not paid.
- 402s: extra `gw8` body field + X-GW8-Free-Teaser / X-GW8-Best-Value / X-GW8-Paid-Adds / Link headers (free teaser, what the paid call adds, day pass). x402 v2 fields and PAYMENT-REQUIRED header unchanged.
- Payments: verify now also rejects HTTP-200 `isValid:false`; settle network errors handled; day-pass and legacy-tx paths no longer consume a pass/tx when data fails; legacy tx replay guard persisted in Redis. Safe retry: same PAYMENT-SIGNATURE + same URL within 15 min returns the stored response (no second verify/settle).
- Signed receipts: X-GW8-Receipt + X-GW8-Receipt-Signature (Ed25519 via SIGNING_KEY; unsigned when unset). Key at /.well-known/gw8-receipt-key.
- Docs: pay.html, openapi, /.well-known/x402, llms.txt carry the "no charge on failure, signed receipts" line.



\### Planned / Upcoming

\- \[ ] Connect x402 payment facilitator verification logic to live Base Mainnet contract.

\- \[ ] Implement automated telemetry health alerts for cluster drops.



\---



\## \[1.1.0] - 2026-08-02



\### Added

\- \*\*Visual Telemetry Dashboard\*\*: Integrated `index.html` frontend into the Express gateway.

\- \*\*Static Asset Serving\*\*: Enabled `express.static` middleware in `server.js` to serve root dashboard assets.

\- \*\*ES Module Support\*\*: Added `fileURLToPath` and `path` resolution to `server.js` for clean ESM path handling.

\- \*\*Master Changelog\*\*: Created `CHANGELOG.md` to track architectural state and versioning.



\### Changed

\- \*\*Gateway Root Route (`/`)\*\*: Refactored `server.js` from plain text status response (`GW8 Capital Telemetry Gateway Online`) to dynamically serving `index.html`.



\---



\## \[1.0.0] - 2026-08-01



\### Added

\- \*\*Multi-Cluster Local Scout Agents\*\*:

&#x20; - `scout\_cluster\_1.py`: Asset class \& liquidity telemetry node.

&#x20; - `scout\_cluster\_2.py`: Market sentiment \& volume node.

&#x20; - `scout\_cluster\_3.py`: Cross-chain flow \& wallet tracker node.

\- \*\*Express / Node.js Gateway (`server.js`)\*\*: Render-hosted ingestion point for incoming cluster streams.

\- \*\*x402 Micro-Payment Gatekeeper\*\*: Added HTTP 402 challenge response headers targeting USDC on Base (`0x8335...2913`) and VIP bearer token bypass (`[redacted — retired]`).

\- \*\*Automation Pipeline (`start\_pack.ps1`)\*\*: Background process script for starting, monitoring, and killing local scout processes.



\### Fixed

\- Resolved JSON decoding errors and "file not found" execution bugs by consolidating cluster execution scripts.

