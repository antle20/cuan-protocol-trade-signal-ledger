import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  parseTradeFile,
  extractTradesFromRows,
  buildDayBlocks,
  buildTradeDataset,
  recomputeDatasetWith1R,
  splitDataset,
  combineDatasets,
  buildDatasetFromSupabase,
} from '../src/tradeFileParser.js';

function encodeUtf16LeWithBom(str) {
  const buf = new ArrayBuffer(2 + str.length * 2);
  const view = new Uint8Array(buf);
  view[0] = 0xff;
  view[1] = 0xfe;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    view[2 + i * 2] = code & 0xff;
    view[2 + i * 2 + 1] = code >> 8;
  }
  return buf;
}

test('MT5 Positions duplicate Time/Price headers, net profit, and hasMae: false', () => {
  const rows = [
    ['Positions'],
    ['Time', 'Position', 'Symbol', 'Type', 'Volume', 'Price', 'S / L', 'T / P', 'Time', 'Price', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 10:00:00', '101', 'XAUUSD', 'buy', '1.00', '2650.00', '2640.00', '2670.00', '2026.01.05 14:30:00', '2660.00', '-7.00', '-1.50', '1 000.00'],
    ['2026.01.06 08:00:00', '102', 'XAUUSD', 'sell', '0.50', '2670.00', '2680.00', '2650.00', '2026.01.06 09:15:00', '2675.00', '-3.50', '0.00', '−250.00'],
  ];

  const ds = extractTradesFromRows(rows, 'mt5-positions.html');
  assert.equal(ds.N, 2);
  assert.equal(ds.hasMae, false);
  assert.equal(ds.hasTimestamps, true);

  const first = ds.trades[0];
  assert.ok(first.openDate instanceof Date);
  assert.ok(first.closeDate instanceof Date);
  assert.notEqual(first.openDate.getTime(), first.closeDate.getTime());
  assert.equal(first.openDate.toISOString(), '2026-01-05T10:00:00.000Z');
  assert.equal(first.closeDate.toISOString(), '2026-01-05T14:30:00.000Z');
  assert.equal(first.entryPrice, 2650);
  assert.equal(first.exitPrice, 2660);
  assert.notEqual(first.entryPrice, first.exitPrice);
  assert.equal(first.slPrice, 2640);
  assert.equal(first.tpPrice, 2670);
  assert.equal(first.commission, -7);
  assert.equal(first.swap, -1.5);
  assert.equal(first.grossProfit, 1000);
  assert.equal(first.profit, 991.5);
  assert.equal(first.mae, null);
  assert.equal(ds.mae.length, 2);
  assert.ok(ds.mae.every((v) => Number.isFinite(v) && v <= 0));
});

test('MT5 Deals overlapping positions & partial closes with FIFO queue per symbol', () => {
  const rows = [
    ['Deals'],
    ['Time', 'Deal', 'Symbol', 'Type', 'Direction', 'Volume', 'Price', 'Order', 'Commission', 'Swap', 'Profit', 'Balance', 'Comment'],
    ['2026.01.01 00:00:00', '1', '', 'balance', '', '', '', '', '0.00', '0.00', '100 000.00', '100 000.00', 'Initial deposit'],
    // Concurrent buy #1 (1.00 lot) & buy #2 (0.50 lot) on XAUUSD
    ['2026.01.05 09:00:00', '2', 'XAUUSD', 'buy', 'in', '1.00', '2600.00', '10', '-7.00', '0.00', '0.00', '100 000.00', ''],
    ['2026.01.05 09:30:00', '3', 'XAUUSD', 'buy', 'in', '0.50', '2610.00', '11', '-3.50', '0.00', '0.00', '100 000.00', ''],
    // Partial close 0.50 from buy #1 @ 2600 -> 2615
    ['2026.01.05 11:00:00', '4', 'XAUUSD', 'sell', 'out', '0.50', '2615.00', '12', '-3.50', '0.00', '750.00', '100 746.50', ''],
    // Full close of remaining 0.50 from buy #1 @ 2600 -> 2620
    ['2026.01.05 13:00:00', '5', 'XAUUSD', 'sell', 'out', '0.50', '2620.00', '13', '-3.50', '-2.00', '1 000.00', '101 741.00', ''],
    // Full close of buy #2 (0.50) @ 2610 -> 2605
    ['2026.01.05 15:00:00', '6', 'XAUUSD', 'sell', 'out', '0.50', '2605.00', '14', '-3.50', '0.00', '-250.00', '101 487.50', ''],
  ];

  const ds = extractTradesFromRows(rows, 'deals-fifo.xlsx');
  assert.equal(ds.N, 3);

  assert.equal(ds.trades[0].entryPrice, 2600);
  assert.equal(ds.trades[0].exitPrice, 2615);
  assert.equal(ds.trades[0].volume, 0.5);
  assert.equal(ds.trades[0].profit, 743); // 750 - 3.5 (entry share) - 3.5 (exit)

  assert.equal(ds.trades[1].entryPrice, 2600);
  assert.equal(ds.trades[1].exitPrice, 2620);
  assert.equal(ds.trades[1].volume, 0.5);
  assert.equal(ds.trades[1].profit, 991); // 1000 - 3.5 - 3.5 - 2.0

  assert.equal(ds.trades[2].entryPrice, 2610);
  assert.equal(ds.trades[2].exitPrice, 2605);
  assert.equal(ds.trades[2].volume, 0.5);
  assert.equal(ds.trades[2].profit, -257); // -250 - 3.5 - 3.5
});

test('MT5 Deals with Position ID column matches overlapping same-symbol positions by Position ID', () => {
  const rows = [
    ['Deals'],
    ['Time', 'Deal', 'Symbol', 'Type', 'Direction', 'Volume', 'Price', 'Order', 'Position', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 09:00:00', '1', 'XAUUSD', 'buy', 'in', '1.00', '2600.00', '10', '1001', '-5.00', '0.00', '0.00'],
    ['2026.01.05 09:10:00', '2', 'XAUUSD', 'buy', 'in', '1.00', '2620.00', '11', '1002', '-5.00', '0.00', '0.00'],
    // Close Position 1002 BEFORE Position 1001
    ['2026.01.05 10:00:00', '3', 'XAUUSD', 'sell', 'out', '1.00', '2630.00', '12', '1002', '-5.00', '0.00', '1000.00'],
    ['2026.01.05 11:00:00', '4', 'XAUUSD', 'sell', 'out', '1.00', '2590.00', '13', '1001', '-5.00', '0.00', '-1000.00'],
  ];

  const ds = extractTradesFromRows(rows, 'deals-posid.html');
  assert.equal(ds.N, 2);
  assert.equal(ds.trades[0].entryPrice, 2620);
  assert.equal(ds.trades[0].exitPrice, 2630);
  assert.equal(ds.trades[0].profit, 990);
  assert.equal(ds.trades[1].entryPrice, 2600);
  assert.equal(ds.trades[1].exitPrice, 2590);
  assert.equal(ds.trades[1].profit, -1010);
});

test('Cent/micro account 1R floor prevents collapse to zero', () => {
  const rows = [
    ['Time', 'Symbol', 'Profit'],
    ['2026.01.05 10:00:00', 'EURUSD', -0.10],
    ['2026.01.05 12:00:00', 'EURUSD', 0.24],
    ['2026.01.06 10:00:00', 'EURUSD', -0.12],
    ['2026.01.06 14:00:00', 'EURUSD', -0.08],
    ['2026.01.07 09:00:00', 'EURUSD', 0.30],
  ];

  const ds = extractTradesFromRows(rows, 'cent-account.csv');
  assert.equal(ds.detectedRisk.mode, 'USD');
  assert.ok(ds.detectedRisk.value >= 0.01);
  assert.ok(Math.abs(ds.detectedRisk.value - 0.1) < 1e-6);
  assert.ok(ds.R.every((r) => Number.isFinite(r) && r !== 0));
});

test('UTC+0 buildDayBlocks spans calendar days and preserves boundary around 00:00 UTC', () => {
  const trades = [
    { index: 1, date: new Date(Date.UTC(2026, 0, 5, 0, 5, 0)), hasTime: true, profit: 150, r: 1.5, symbol: 'XAUUSD' },
    { index: 2, date: new Date(Date.UTC(2026, 0, 5, 23, 55, 0)), hasTime: true, profit: -50, r: -0.5, symbol: 'XAUUSD' },
    { index: 3, date: new Date(Date.UTC(2026, 0, 8, 12, 0, 0)), hasTime: true, profit: 200, r: 2.0, symbol: 'XAUUSD' },
  ];

  const result = buildDayBlocks(trades);
  assert.equal(result.hasTimestamps, true);
  assert.equal(result.calendarDaysSpan, 4);
  assert.equal(result.activeDays, 2);
  assert.equal(result.avgTradesPerActiveDay, 1.5);
  assert.equal(result.calendarDayBlocks.length, 4);
  assert.deepEqual(
    result.calendarDayBlocks.map((d) => d.dateKey),
    ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08']
  );
  assert.equal(result.activeDayBlocks.length, 2);
  assert.equal(result.calendarDayBlocks[0].tradeCount, 2);
  assert.equal(result.calendarDayBlocks[0].netProfitUsd, 100);
  assert.equal(result.calendarDayBlocks[0].netR, 1);
  assert.equal(result.calendarDayBlocks[0].isTradingDay, true);
  assert.equal(result.calendarDayBlocks[1].tradeCount, 0);
  assert.equal(result.calendarDayBlocks[1].netProfitUsd, 0);
  assert.equal(result.calendarDayBlocks[1].isTradingDay, false);
});

test('parseTradeFile routes UTF-16LE HTML reports and recomputeDatasetWith1R updates R and dayBlocks', async () => {
  const html = `
    <html><body><table>
      <tr><td>Name:</td><td>Prop EA</td><td>Currency:</td><td>USD</td></tr>
      <tr><td>Initial Deposit:</td><td>100 000.00</td><td>Total Net Profit:</td><td>750.00</td></tr>
      <tr><th colspan="13">Positions</th></tr>
      <tr><td>Time</td><td>Position</td><td>Symbol</td><td>Type</td><td>Volume</td><td>Price</td><td>S / L</td><td>T / P</td><td>Time</td><td>Price</td><td>Commission</td><td>Swap</td><td>Profit</td></tr>
      <tr><td>2026.01.05 10:00:00</td><td>1</td><td>XAUUSD</td><td>buy</td><td>1.00</td><td>2650.00</td><td>2640.00</td><td>2670.00</td><td>2026.01.05 11:00:00</td><td>2660.00</td><td>0.00</td><td>0.00</td><td>1 000.00</td></tr>
      <tr><td>2026.01.07 10:00:00</td><td>2</td><td>XAUUSD</td><td>buy</td><td>1.00</td><td>2660.00</td><td>2650.00</td><td>2680.00</td><td>2026.01.07 11:00:00</td><td>2657.50</td><td>0.00</td><td>0.00</td><td>-250.00</td></tr>
    </table></body></html>`;

  const ds = await parseTradeFile({
    name: 'report.html',
    arrayBuffer: async () => encodeUtf16LeWithBom(html),
  });

  assert.equal(ds.accountMeta.name, 'Prop EA');
  assert.equal(ds.accountMeta.initialDeposit, 100000);
  assert.equal(ds.N, 2);
  assert.equal(ds.hasTimestamps, true);
  assert.equal(ds.hasMae, false);
  assert.equal(ds.calendarDayBlocks.length, 3);
  assert.equal(ds.activeDayBlocks.length, 2);
  assert.equal(ds.reportSummary.totalTrades, 2);
  assert.equal(ds.reportSummary.calendarDaysSpan, 3);
  assert.equal(ds.reportSummary.activeDays, 2);

  // Override 1R = $500
  const updated = recomputeDatasetWith1R(ds, 500);
  assert.deepEqual(updated.R, [2, -0.5]);
  assert.equal(updated.trades[0].r, 2);
  assert.equal(updated.trades[1].r, -0.5);
  assert.equal(updated.calendarDayBlocks[0].netR, 2);
  assert.equal(updated.calendarDayBlocks[2].netR, -0.5);
  assert.equal(updated.detectedRisk.value, 500);
});

test('parseTradeFile supports xlsx buffer input and preserves MonteCarloSimulator contract', async () => {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Time', 'Symbol', 'Profit'],
    ['2026-01-05 10:00:00', 'EURUSD', 500],
    ['2026-01-06 10:00:00', 'EURUSD', -250],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const ds = await parseTradeFile({ name: 'sample_IS.xlsx', buffer: xlsxBuf });
  assert.equal(ds.sampleTag, 'IS');
  assert.equal(ds.N, 2);
  assert.ok(Array.isArray(ds.mae));
  assert.ok(Array.isArray(ds.stop_usd));
  assert.ok(Array.isArray(ds.month_idx));
  assert.ok(Array.isArray(ds.year_idx));
  assert.ok(Array.isArray(ds.px_in));
  assert.ok(Array.isArray(ds.px_out));
  assert.ok(Array.isArray(ds.is_sl));
  assert.ok(Array.isArray(ds.pips));
  assert.ok(Array.isArray(ds.qty));

  const { isDataset, oosDataset } = splitDataset(ds, 'ratio', 0.5);
  assert.equal(isDataset.N, 1);
  assert.equal(oosDataset.N, 1);
  const combined = combineDatasets(isDataset, oosDataset);
  assert.equal(combined.N, 2);

  const supaDs = buildDatasetFromSupabase([
    { status: 'TP', order_price: 100, stop_loss_price: 90, take_profit_price: 120, pair_name: 'XAUUSD', created_at: '2026-01-05T10:00:00Z' },
    { status: 'SL', pair_name: 'XAUUSD', created_at: '2026-01-06T10:00:00Z' },
  ]);
  assert.equal(supaDs.N, 2);
  assert.equal(supaDs.hasTimestamps, true);
  assert.equal(supaDs.hasMae, false);
});

test('buildTradeDataset handles timestamp-less fallback and real MAE detection', () => {
  const noTimeTrades = [
    { index: 1, date: new Date(Date.UTC(2024, 0, 2)), hasTime: false, profit: 200, r: 2, symbol: 'EURUSD', mae: null },
    { index: 2, date: new Date(Date.UTC(2024, 0, 3)), hasTime: false, profit: -100, r: -1, symbol: 'EURUSD', mae: null },
  ];
  const noTimeDs = buildTradeDataset(noTimeTrades, 'no-time.csv');
  assert.equal(noTimeDs.hasTimestamps, false);
  assert.equal(noTimeDs.hasMae, false);
  assert.deepEqual(noTimeDs.calendarDayBlocks, []);
  assert.deepEqual(noTimeDs.activeDayBlocks, []);
  assert.equal(noTimeDs.reportSummary.calendarDaysSpan, 0);

  const realMaeTrades = [
    { index: 1, date: new Date(Date.UTC(2026, 0, 5, 10)), hasTime: true, profit: 300, r: 3, symbol: 'XAUUSD', mae: -45 },
    { index: 2, date: new Date(Date.UTC(2026, 0, 6, 10)), hasTime: true, profit: -100, r: -1, symbol: 'XAUUSD', mae: -110 },
  ];
  const maeDs = buildTradeDataset(realMaeTrades, 'with-mae.csv');
  assert.equal(maeDs.hasTimestamps, true);
  assert.equal(maeDs.hasMae, true);
  assert.deepEqual(maeDs.mae, [-45, -110]);
});

test('MT5 Deals in/out reversal and InpSLPips detection', () => {
  const rows = [
    ['Inputs:', 'InpSLPips=10'],
    ['Deals'],
    ['Time', 'Deal', 'Symbol', 'Type', 'Direction', 'Volume', 'Price', 'Order', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 09:00:00', '1', 'EURUSD', 'buy', 'in', '1.00', '1.10000', '1', '0.00', '0.00', '0.00'],
    // Reversal in/out: closes 1.00 buy (+20 pips) and opens 1.00 sell
    ['2026.01.05 12:00:00', '2', 'EURUSD', 'sell', 'in/out', '2.00', '1.10200', '2', '0.00', '0.00', '200.00'],
    // Closes 1.00 sell (+15 pips)
    ['2026.01.05 15:00:00', '3', 'EURUSD', 'buy', 'out', '1.00', '1.10050', '3', '0.00', '0.00', '150.00'],
  ];

  const ds = extractTradesFromRows(rows, 'reversal.html');
  assert.equal(ds.N, 2);
  assert.equal(ds.detectedRisk.mode, 'PIPS');
  assert.equal(ds.detectedRisk.value, 10);
  assert.equal(ds.trades[0].side, 'buy');
  assert.equal(ds.trades[0].pips, 20);
  assert.equal(ds.trades[0].r, 2);
  assert.equal(ds.trades[1].side, 'sell');
  assert.equal(ds.trades[1].pips, 15);
  assert.equal(ds.trades[1].r, 1.5);
});

test('MT5 Positions skips trailing xlsx empty-prefix totals/summary rows', () => {
  const rows = [
    ['Positions'],
    ['Time', 'Position', 'Symbol', 'Type', 'Volume', 'Price', 'S / L', 'T / P', 'Time', 'Price', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 10:00:00', 101, 'XAUUSD', 'buy', 1.0, 2650, 2640, 2670, '2026.01.05 14:30:00', 2660, -7, -1.5, 1000],
    ['2026.01.06 08:00:00', 102, 'EURUSD', 'sell', 0.5, 1.1, 1.11, 1.09, '2026.01.06 09:15:00', 1.095, -3.5, 0, 1500],
    [null, null, null, null, null, null, null, null, null, null, -10.5, -1.5, 2500],
    ['', '', '', '', 1.5, '', '', '', '', '', -10.5, -1.5, 2500],
  ];

  const ds = extractTradesFromRows(rows, 'mt5-positions-totals.xlsx');
  assert.equal(ds.N, 2);
  assert.deepEqual(
    ds.trades.map((t) => t.symbol),
    ['XAUUSD', 'EURUSD']
  );
});

test('parseTradeFile respects non-zero byteOffset when passed a Uint8Array subarray directly', async () => {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Time', 'Symbol', 'Profit'],
    ['2026-01-05 10:00:00', 'XAUUSD', 500],
    ['2026-01-06 10:00:00', 'XAUUSD', -250],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const rawBytes = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));

  const prefixLen = 17;
  const suffixLen = 19;
  const padded = new Uint8Array(prefixLen + rawBytes.length + suffixLen);
  padded.fill(0xaa);
  padded.set(rawBytes, prefixLen);
  const subarray = padded.subarray(prefixLen, prefixLen + rawBytes.length);

  const dsDirect = await parseTradeFile(subarray);
  assert.equal(dsDirect.N, 2);
  assert.equal(dsDirect.reportSummary.netProfitUsd, 250);

  const dsWrapped = await parseTradeFile({ name: 'wrapped.xlsx', buffer: subarray });
  assert.equal(dsWrapped.N, 2);
  assert.equal(dsWrapped.reportSummary.netProfitUsd, 250);
});

test('MT5 Deals ignores placeholder Order/Position IDs (0, -) and falls back to per-symbol FIFO', () => {
  const rows = [
    ['Deals'],
    ['Time', 'Deal', 'Symbol', 'Type', 'Direction', 'Volume', 'Price', 'Order', 'Position', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 09:00:00', '1', 'XAUUSD', 'buy', 'in', '1.00', '2600.00', '0', '-', '-5.00', '0.00', '0.00'],
    ['2026.01.05 09:05:00', '2', 'EURUSD', 'sell', 'in', '1.00', '1.1000', '0', '-', '-4.00', '0.00', '0.00'],
    ['2026.01.05 10:00:00', '3', 'EURUSD', 'buy', 'out', '1.00', '1.0950', '0', '-', '-4.00', '0.00', '500.00'],
    ['2026.01.05 11:00:00', '4', 'XAUUSD', 'sell', 'out', '1.00', '2620.00', '0', '-', '-5.00', '0.00', '2000.00'],
  ];

  const ds = extractTradesFromRows(rows, 'deals-placeholder-ids.xlsx');
  assert.equal(ds.N, 2);
  assert.equal(ds.trades[0].symbol, 'EURUSD');
  assert.equal(ds.trades[0].side, 'sell');
  assert.equal(ds.trades[0].entryPrice, 1.1);
  assert.equal(ds.trades[0].exitPrice, 1.095);
  assert.equal(ds.trades[0].profit, 492);
  assert.equal(ds.trades[1].symbol, 'XAUUSD');
  assert.equal(ds.trades[1].side, 'buy');
  assert.equal(ds.trades[1].entryPrice, 2600);
  assert.equal(ds.trades[1].exitPrice, 2620);
  assert.equal(ds.trades[1].profit, 1990);
});
