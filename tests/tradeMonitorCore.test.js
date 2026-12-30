import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBaseline, parseMt5Dashboard } from '../src/mcReportParser.js';
import { compareWithBaseline, matchSymbol, rankInReport, symbolPeriods } from '../src/tradeMonitorCore.js';
import { makeBaselineJson, makeReportHtml } from './tradeMonitorFixtures.js';

const load = (changeReport, changeBaseline = (b) => b) => ({
  baseline: parseBaseline(JSON.stringify(changeBaseline(makeBaselineJson()))),
  report: parseMt5Dashboard(makeReportHtml(changeReport)),
});
const row = (result, key) => result.rows.find((r) => r.key === key);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test('rankInReport interpolates, handles ties and stops at the outer percentiles', () => {
  const points = [{ pct: 10, value: 0 }, { pct: 50, value: 10 }, { pct: 90, value: 20 }];
  assert.equal(rankInReport(points, 10).percentile, 50);
  // Halfway between P10 and P50 of a normal curve is z = -0.641, or P26.1.
  assert.ok(Math.abs(rankInReport(points, 5).percentile - 26.1) < 0.1);
  assert.deepEqual(rankInReport(points, -1), { percentile: 10, beyond: 'below' });
  assert.deepEqual(rankInReport(points, 21), { percentile: 90, beyond: 'above' });
  const ties = [3, 4, 4, 4, 5].map((value, i) => ({ pct: 10 + i * 20, value }));
  assert.equal(rankInReport(ties, 4).percentile, 50);
});

test('matchSymbol allows broker suffixes', () => {
  const report = { symbols: [{ symbol: 'USDJPYm' }, { symbol: 'BTCUSDm' }] };
  assert.equal(matchSymbol(report, 'BTCUSD'), 'BTCUSDm');
  assert.equal(matchSymbol(report, 'XAUUSD'), null);
});

test('one symbol is separated from an account that also trades another', () => {
  const { baseline, report } = load();
  const result = compareWithBaseline(baseline, report, 'BTCUSD');
  assert.equal(result.n, 7);
  // +20 on 1000, -30 on 1020, +40 on 1040
  close(row(result, 'net').actual, 2 - 3000 / 1020 + 4000 / 1040);
  close(row(result, 'max_dd').actual, 3000 / 1020);
  close(row(result, 'win_rate').actual, (6 / 7) * 100);
  close(row(result, 'profit_factor').actual, (2 + 2000 / 1020 + 4000 / 1040) / (5000 / 1020));
  assert.equal(row(result, 'losing_streak').actual, null);
  // Compared with the baseline at trade 7, not at the end of the window.
  close(row(result, 'net').points.find((p) => p.pct === 50).value, 0.7);
});

test('win rate stays unknown when another symbol also had losses', () => {
  const { baseline, report } = load((d) => {
    d.symbolIndicators.profit_factor[1][1] = 2;
    return d;
  });
  assert.equal(symbolPeriods(report, 'BTCUSD')[1].split, null);
  const result = compareWithBaseline(baseline, report, 'BTCUSD');
  assert.equal(row(result, 'win_rate').rank, null);
  assert.ok(row(result, 'net').rank);
});

test('only the latest trades that fit the window are compared', () => {
  const { baseline, report } = load(undefined, (b) => ({ ...b, steps: b.steps.slice(0, 5) }));
  const result = compareWithBaseline(baseline, report, 'BTCUSD');
  assert.equal(result.n, 5);
  assert.equal(result.totalTrades, 7);
  assert.deepEqual(result.path.map((p) => p.trade), [0, 2, 5]);
});

test('governance limits are checked one condition at a time', () => {
  const { baseline, report } = load((d) => {
    d.symbolMoney.chart[0][1].at(-1).y = [-10];
    return d;
  });
  const { triggers } = compareWithBaseline(baseline, report, 'BTCUSD');
  assert.deepEqual(triggers.map((t) => t.metCount), [0, 1]);
  assert.deepEqual(triggers[1].conditions.map((c) => c.met), [false, true]);
});

test('a symbol without trades is explained', () => {
  const { baseline, report } = load();
  assert.throws(() => compareWithBaseline(baseline, report, 'XAUUSD'), /no closed XAUUSD trades/);
});
