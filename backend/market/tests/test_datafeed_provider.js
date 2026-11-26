const assert = require('assert');
const createDatafeed = require('../static/market_datafeed.js');

function response(data, ok = true, status = 200) {
  return { ok, status, json: async () => data };
}

(async () => {
  const calls = [];
  let searchFetches = 0;
  const searchQueries = [];
  global.fetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname === '/api/config') {
      return response({
        supports_search: true,
        supports_time: true,
        supported_resolutions: ['1', '3', '60', '240', '1D', '1W', '1M'],
        exchanges: [
          { value: 'OKX', name: 'OKX', desc: 'OKX public market data' },
          { value: 'BINANCE', name: 'Binance', desc: 'Binance futures' },
        ],
        symbols_types: [{ name: '加密货币', value: 'crypto' }],
      });
    }
    if (u.pathname === '/api/search') {
      searchFetches += 1;
      assert.strictEqual(u.searchParams.get('exchange'), 'OKX');
      const query = u.searchParams.get('query');
      searchQueries.push(query);
      if (query === 'BTC') {
        return response([{ symbol: 'OKX:BTC-USDT-SWAP', full_name: 'OKX:BTC-USDT-SWAP', description: 'BTC swap', exchange: 'OKX', ticker: 'OKX:BTC-USDT-SWAP', type: 'crypto' }]);
      }
      if (query === 'ETH') {
        return response([{ symbol: 'OKX:ETH-USDT-SWAP', full_name: 'OKX:ETH-USDT-SWAP', description: 'ETH swap', exchange: 'OKX', ticker: 'OKX:ETH-USDT-SWAP', type: 'crypto' }]);
      }
      throw new Error('debounce failed; unexpected search query ' + query);
    }
    if (u.pathname === '/api/paper/quote') {
      const symbol = u.searchParams.get('symbol');
      return response({ s: 'ok', symbol, price: 123.45, time: Date.now() });
    }
    if (u.pathname === '/api/symbols') {
      const symbol = u.searchParams.get('symbol');
      if (symbol === 'OKX:BAD') return response({ s: 'error', errmsg: 'unknown instrument' });
      return response({
        s: 'ok', name: symbol, ticker: symbol, description: symbol,
        type: 'crypto', session: '24x7', exchange: 'OKX', listed_exchange: 'OKX',
        timezone: 'Etc/UTC', has_intraday: true, has_daily: true,
        has_weekly_and_monthly: true, supported_resolutions: ['1','60','1D'],
        pricescale: 100, minmov: 1, fractional: false, currency_code: 'USDT',
        volume_precision: 8, data_status: 'streaming'
      });
    }
    throw new Error('unexpected URL ' + url);
  };

  const df = createDatafeed({ apiBase: 'http://unit.test', searchDebounceMs: 60, searchCacheTtlMs: 1000 });

  const config = await new Promise((resolve) => df.onReady(resolve));
  assert.deepStrictEqual(config.supported_resolutions, ['1', '3', '60', '240', '1D', '1W', '1M']);
  assert.deepStrictEqual(config.exchanges.map(x => x.value), ['OKX', 'BINANCE']);

  const results = await new Promise((resolve) => df.searchSymbols('BTC', 'OKX', 'crypto', resolve));
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].symbol, 'OKX:BTC-USDT-SWAP');

  // Repeating the same query should use the short browser cache, not another API request.
  const cachedResults = await new Promise((resolve) => df.searchSymbols('BTC', 'OKX', 'crypto', resolve));
  assert.strictEqual(cachedResults.length, 1);
  assert.strictEqual(searchFetches, 1);

  // Rapid typing should debounce the superseded input and only fetch the final query.
  const rapid = [];
  df.searchSymbols('B', 'OKX', 'crypto', (rows) => rapid.push(['B', rows]));
  const finalRapid = new Promise((resolve) => df.searchSymbols('BTC', 'OKX', 'crypto', resolve));
  const rapidRows = await finalRapid;
  assert.strictEqual(rapidRows.length, 1);
  assert.ok(rapid.some((item) => item[0] === 'B' && item[1].length === 0));
  assert.strictEqual(searchFetches, 1, 'final BTC search should still come from browser cache');

  // A genuinely uncached rapid sequence must issue only the final request.
  const superseded = [];
  df.searchSymbols('E', 'OKX', 'crypto', (rows) => superseded.push(rows));
  const ethRows = await new Promise((resolve) => df.searchSymbols('ETH', 'OKX', 'crypto', resolve));
  assert.strictEqual(ethRows[0].symbol, 'OKX:ETH-USDT-SWAP');
  assert.strictEqual(searchFetches, 2);
  assert.deepStrictEqual(searchQueries, ['BTC', 'ETH']);
  assert.ok(superseded.length === 1 && superseded[0].length === 0);

  const meta = await new Promise((resolve, reject) => df.resolveSymbol('OKX:BTC-USDT-SWAP', resolve, reject));
  assert.strictEqual(meta.ticker, 'OKX:BTC-USDT-SWAP');

  let explicitError = '';
  await new Promise((resolve) => {
    df.resolveSymbol('OKX:BAD', () => { throw new Error('explicit provider error must not fall back to stock metadata'); }, (err) => { explicitError = String(err); resolve(); });
  });
  assert.ok(explicitError.includes('unknown instrument'));

  const quotes = await new Promise((resolve, reject) => df.getQuotes(['OKX:BTC-USDT-SWAP'], resolve, reject));
  assert.strictEqual(quotes.length, 1);
  assert.strictEqual(quotes[0].s, 'ok');
  assert.strictEqual(quotes[0].n, 'OKX:BTC-USDT-SWAP');
  assert.strictEqual(quotes[0].v.lp, 123.45);
  assert.strictEqual(quotes[0].v.bid, 123.45);
  assert.strictEqual(quotes[0].v.ask, 123.45);
  assert.strictEqual(quotes[0].v.ch, 0);
  assert.strictEqual(quotes[0].v.chp, 0);

  assert.ok(calls.some(x => x.includes('/api/config')));
  assert.ok(calls.some(x => x.includes('/api/search')));
  console.log('datafeed provider frontend tests: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
