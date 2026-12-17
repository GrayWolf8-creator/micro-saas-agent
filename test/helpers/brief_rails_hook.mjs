// Test-only: fixed paid brief so the P8 test does not fan out to Kraken.
globalThis.__gw8TestBrief = async () => ({
  date: '2026-11-18', regime: { score: 3, outOf: 4 }, dots: { green: 1, red: 0 },
  top10ByDotStrength: [{ name: 'LINK', kind: 'green', strength: 68.5 }],
  flowsSummary: [{ symbol: 'BTC', bias: 'balanced' }],
  disclaimer: 'signal only, not financial advice'
});
