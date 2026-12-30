import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBaseline, parseMt5Dashboard } from '../src/mcReportParser.js';
import { addBaseline, buildPortfolio, compareWithBaseline, livePeriods, matchSymbol, measureLive, rankInReport } from '../src/tradeMonitorCore.js';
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
  assert.equal(livePeriods(report, 'BTCUSD')[1].split, null);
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

const strategy = (id, symbol) =>
  parseBaseline(JSON.stringify({ ...makeBaselineJson(), metadata: { ...makeBaselineJson().metadata, strategy_id: id, strategy_name: id, symbol } }));
const portfolioBaseline = () =>
  parseBaseline(JSON.stringify({ ...makeBaselineJson(), metadata: { ...makeBaselineJson().metadata, scope: 'portfolio', symbol: 'BTCUSD+USDJPY' } }));

test('the whole account adds every symbol together', () => {
  const { report } = load();
  const live = measureLive(report);
  assert.equal(live.n, 8);
  // +20 on 1000, then -30 and +50 on 1020, then +40 on 1040
  close(live.net, 2 + 2000 / 1020 + 4000 / 1040);
  close(live.winRate, (7 / 8) * 100);
  close(live.profitFactor, (2 + 7000 / 1020 + 4000 / 1040) / (5000 / 1020));
  assert.equal(live.losingStreak, 1);
  const parts = ['BTCUSD', 'USDJPY'].map((s) => measureLive(report, s).net);
  close(parts[0] + parts[1], live.net);
  // USDJPY never lost, so its split is known even next to a losing symbol.
  assert.equal(measureLive(report, 'USDJPY').winRate, 100);
});

test('buildPortfolio ranks each strategy, and the account once it has a baseline', () => {
  const { report } = load();
  const strategies = [strategy('pac', 'BTCUSD'), strategy('gotobi', 'USDJPY')];
  const before = buildPortfolio(strategies, report);
  assert.deepEqual(before.entries.map((e) => [e.id, e.symbol, Boolean(e.result)]), [
    ['pac', 'BTCUSD', true],
    ['gotobi', 'USDJPY', true],
    ['portfolio', null, false],
  ]);
  assert.equal(before.entries[2].live.n, 8);
  assert.deepEqual(before.uncovered, []);

  const after = buildPortfolio(addBaseline(strategies, portfolioBaseline()), report);
  assert.ok(after.entries[2].result.headline.rank);
  assert.equal(after.entries[2].result.n, 8);
});

test('buildPortfolio reports gaps and strategies it cannot tell apart', () => {
  const { report } = load();
  const { entries, uncovered } = buildPortfolio([strategy('a', 'BTCUSD'), strategy('b', 'BTCUSD'), strategy('c', 'XAUUSD')], report);
  assert.deepEqual(entries[0].sharedWith, ['b']);
  assert.match(entries[2].problem, /no XAUUSD trades/);
  assert.deepEqual(uncovered, ['USDJPY']);
  const chosen = buildPortfolio([strategy('c', 'XAUUSD')], report, { c: 'USDJPY' });
  assert.equal(chosen.entries[0].result.n, 1);
});

test('addBaseline replaces the same strategy and keeps the account last', () => {
  const first = strategy('a', 'BTCUSD');
  const list = [first, portfolioBaseline(), strategy('b', 'USDJPY'), strategy('a', 'EURUSD')].reduce(addBaseline, []);
  assert.deepEqual(list.map((b) => [b.id, b.symbol]), [['b', 'USDJPY'], ['a', 'EURUSD'], ['portfolio', '']]);
});
