const assert = require('assert');
const createDatafeed = require('../static/market_datafeed.js');

function response(data, ok = true, status = 200) {
  return { ok, status, json: async () => data };
}

(async () => {
  const historyCalls = [];
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/history') {
      historyCalls.push(u);
      const endMs = 1600000000000;
      return response({
        s: 'ok',
        t: [endMs - 2 * 86400000, endMs - 86400000, endMs],
        o: [1,2,3], h: [2,3,4], l: [0,1,2], c: [1.5,2.5,3.5], v: [10,11,12]
      });
    }
    throw new Error('unexpected URL ' + url);
  };

  const df = createDatafeed({ apiBase: 'http://unit.test' });
  df.setReplayMode({ endTimeMs: 1600000000000 });

  const symbolInfo = { ticker: 'OKX:BTC-USDT-SWAP', name: 'OKX:BTC-USDT-SWAP' };
  const bars = await new Promise((resolve, reject) => {
    df.getBars(symbolInfo, '1D', {
      from: 1700000000,
      to: 1700100000,
      countBack: 0,
      firstDataRequest: false
    }, (rows) => resolve(rows), reject);
  });
  assert.strictEqual(bars.length, 3, 'cursor bar and prior history should survive replay clipping');
  assert.strictEqual(historyCalls.length, 1);
  const call = historyCalls[0];
  assert.strictEqual(call.searchParams.get('to'), '1600000001', 'exclusive to must include cursor bar');
  const from = Number(call.searchParams.get('from'));
  const to = Number(call.searchParams.get('to'));
  assert.ok(from < to, 'replay request window must remain non-empty');
  assert.ok(to - from >= 100000, 'original request span should be preserved when shifted into replay history');

  historyCalls.length = 0;
  await new Promise((resolve, reject) => {
    df.getBars(symbolInfo, '1D', {
      from: 1700000000,
      to: 1700100000,
      countBack: 300,
      firstDataRequest: false
    }, () => resolve(), reject);
  });
  assert.strictEqual(historyCalls[0].searchParams.get('countback'), '300');
  assert.strictEqual(historyCalls[0].searchParams.get('to'), '1600000001');

  historyCalls.length = 0;
  await new Promise((resolve, reject) => {
    df.getBars(symbolInfo, '5', {
      from: 0,
      to: 1700100000,
      countBack: 0,
      firstDataRequest: false
    }, () => resolve(), reject);
  });
  const zeroFromCall = historyCalls[0];
  const zFrom = Number(zeroFromCall.searchParams.get('from'));
  const zTo = Number(zeroFromCall.searchParams.get('to'));
  assert.strictEqual(zTo, 1600000001, 'replay new-study request must anchor to replay cursor');
  assert.ok(zFrom > 0 && zFrom < zTo, 'from=0 new-study request must be converted to a bounded replay lookback');
  assert.ok(zTo - zFrom <= 30 * 86400 + 5, '5m replay fallback should stay within configured lookback instead of 1970->now');

  console.log('replay datafeed regression: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
