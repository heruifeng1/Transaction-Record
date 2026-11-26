#!/usr/bin/env node
require('../static/pine_runtime.js');
const assert = require('assert');

const values = [1, 2, 3, 2, 5, 4];
const bars = values.map((x, i) => ({
  time: i * 60000, open: x, high: x, low: x, close: x, volume: 1,
}));

function plotSeries(expr, opts) {
  const source = `//@version=5\nstrategy("regression")\nplot(${expr})`;
  const compiled = PineRuntime.compile(source);
  const out = PineRuntime.runBacktest(compiled, bars, {}, opts || {});
  return { series: out.plots.Plot, warnings: out.warnings };
}

function sameNumber(actual, expected) {
  if (Number.isNaN(expected)) assert(Number.isNaN(actual));
  else assert.strictEqual(actual, expected);
}

[
  ['ta.range(close, 3)', [NaN, NaN, 2, 1, 3, 3]],
  ['ta.momentum(close, 2)', [NaN, NaN, 2, 0, 2, 2]],
  ['ta.valuewhen(close >= 3, close, 0)', [NaN, NaN, 3, 3, 5, 4]],
  ['ta.valuewhen(close >= 3, close, 1)', [NaN, NaN, NaN, NaN, 3, 5]],
  ['ta.pivothigh(high, 1, 1)', [NaN, NaN, NaN, 3, NaN, 5]],
].forEach(([expr, expected]) => {
  const actual = plotSeries(expr).series;
  assert.strictEqual(actual.length, expected.length, expr);
  actual.forEach((v, i) => sameNumber(v, expected[i]));
});

const sec = plotSeries('request.security("OTHER", "1D", close)', {
  tickerid: 'US.SPY', resolution: '60',
});
assert(sec.series.every(Number.isNaN));
assert(sec.warnings.some((w) => String(w).includes('request.security')));

console.log('pine-runtime-regressions: OK');
