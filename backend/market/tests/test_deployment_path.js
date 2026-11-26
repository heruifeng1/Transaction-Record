const assert = require('assert');
const createDatafeed = require('../static/market_datafeed.js');

function response(data, ok = true, status = 200) {
  return { ok, status, json: async () => data };
}

async function check(pathname, expectedPrefix) {
  const calls = [];
  global.location = { origin: 'https://example.test', pathname };
  global.fetch = async (url) => {
    calls.push(String(url));
    return response({
      supports_search: true,
      supports_time: true,
      supported_resolutions: ['1', '5', '60', '240', '1D', '1W', '1M'],
      exchanges: [{ value: 'OKX', name: 'OKX', desc: 'OKX public market data' }],
      symbols_types: [{ name: '加密货币', value: 'crypto' }],
    });
  };
  const df = createDatafeed();
  await new Promise((resolve) => df.onReady(resolve));
  assert.ok(calls.length > 0);
  assert.strictEqual(calls[0], `https://example.test${expectedPrefix}/api/config`);
}

(async () => {
  await check('/tv/static/market_chart.html', '/tv');
  await check('/chart/static/market_chart.html', '/chart');
  await check('/static/market_chart.html', '');
  console.log('deployment path detection tests: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
