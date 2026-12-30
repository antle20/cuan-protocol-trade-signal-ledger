import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBaseline, parseMt5Dashboard } from '../src/mcReportParser.js';
import { makeBaselineJson, makeReportHtml } from './tradeMonitorFixtures.js';

test('parseBaseline reads steps, deciles and governance limits', () => {
  const b = parseBaseline(JSON.stringify(makeBaselineJson()));
  assert.equal(b.symbol, 'BTCUSD');
  assert.equal(b.steps.length, 10);
  assert.deepEqual(b.steps[0].equity.map((p) => p.pct), [10, 20, 30, 40, 50, 60, 70, 80, 90]);
  assert.deepEqual(b.steps[0].drawdown.map((p) => p.pct), [50, 90, 95]);
  assert.deepEqual(b.triggers[0], {
    name: 'warning_zone',
    action: 'Check it.',
    conditions: [
      { metric: 'cum_equity_pct', side: 'below', limit: -1 },
      { metric: 'max_dd_pct', side: 'above', limit: 3 },
    ],
  });
});

test('parseBaseline refuses files it cannot use', () => {
  assert.throws(() => parseBaseline('nope'), /not valid JSON/);
  assert.throws(() => parseBaseline('{"a":1}'), /not a Monte Carlo baseline/);
  const usd = makeBaselineJson();
  usd.metadata.metric_unit = 'usd';
  assert.throws(() => parseBaseline(JSON.stringify(usd)), /equity_pct/);
  const gap = makeBaselineJson();
  gap.steps.splice(3, 1);
  assert.throws(() => parseBaseline(JSON.stringify(gap)), /missing values at trade 4/);
});

test('parseMt5Dashboard turns running totals into results per period', () => {
  const r = parseMt5Dashboard(makeReportHtml());
  assert.equal(r.account, 'Test "A" {demo}');
  assert.deepEqual(r.symbols, [
    { symbol: 'BTCUSD', trades: 7, neverLost: false },
    { symbol: 'USDJPY', trades: 1, neverLost: true },
  ]);
  assert.equal(r.periods.length, 3);
  assert.deepEqual(r.periods[1].bySymbol, { BTCUSD: { trades: 2, net: -30 }, USDJPY: { trades: 1, net: 50 } });
  assert.equal(r.periods[1].balance, 1020);
  assert.equal(r.maxLosingStreak, 1);
});

test('parseMt5Dashboard refuses other HTML files', () => {
  assert.throws(() => parseMt5Dashboard('<html><table></table></html>'), /Reports window/);
  assert.throws(() => parseMt5Dashboard('window.__report = {"account":{}};'), /Reports window/);
  assert.throws(() => parseMt5Dashboard('window.__report = {"broken'), /Reports window/);
});
