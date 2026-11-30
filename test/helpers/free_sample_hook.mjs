// Test-only preload. Serves a fixed teaser and a multi-coin WaveTrend scan so
// GET /api/sample and MCP get_sample do not call Kraken.
globalThis.__gw8TestTeaserInput = {
  bar: '2026-11-18T20:00:00.000Z',
  regime: {
    score: 1,
    checks: {
      etfInflows: { status: 'fail', detail: { name: 'ETH', secret: 1 } },
      btcQuietSupport: { status: 'fail' }
    }
  },
  dots: {
    bandDots: [
      { name: 'LINK', kind: 'green', band: 'outer', wt1: -70, latest: true },
      { name: 'SOL', kind: 'red', band: 'inner', wt1: 55, latest: true },
      { name: 'XRP', kind: 'green', band: 'inner', wt1: -54, latest: false }
    ]
  }
};
globalThis.__gw8TestWaveTrend = {
  asOf: '2026-11-19T16:05:00.000Z',
  bandDots: [
    { name: 'ETH', kind: 'green' },
    { name: 'SOL', kind: 'red' },
    { name: 'LINK', kind: 'green' },
    { name: 'XRP', kind: 'red' }
  ],
  core: [
    { name: 'ETH', barOpen: '2026-11-19T16:00:00.000Z', wt1: 11, wt2: 9, prevWt1: 4, prevWt2: 3 },
    { name: 'BTC', barOpen: '2026-11-19T16:00:00.000Z', wt1: -10.1, wt2: -8.2, prevWt1: -22.5, prevWt2: -20.1, close: 90123 },
    { name: 'SOL', barOpen: '2026-11-19T16:00:00.000Z', wt1: 2, wt2: 1, prevWt1: -40, prevWt2: -38 },
    { name: 'LINK', barOpen: '2026-11-19T16:00:00.000Z', wt1: -60, wt2: -58, prevWt1: -61, prevWt2: -59 },
    { name: 'XRP', barOpen: '2026-11-19T16:00:00.000Z', wt1: 15, wt2: 14, prevWt1: 12, prevWt2: 11 }
  ]
};
