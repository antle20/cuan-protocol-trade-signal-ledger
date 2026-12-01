# Prop Firm Challenge Simulator & MT5 Report Parser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an isolated Prop Firm Challenge Monte Carlo Simulator (1-Step/2-Step + Funded First Payout, custom rules, day-block resampling, Web Worker execution, `localStorage` presets) and upgrade the shared MT5 Report Parser (`.html`/`.htm` UTF-16LE + multi-position `Positions`/`Deals` support).

**Architecture:** Upgrade `src/tradeFileParser.js` using a pure-JS HTML table extractor (`src/mt5HtmlParser.js`) while preserving backward compatibility for `src/MonteCarloSimulator.jsx`. Build a standalone, pure-JS `src/propFirmCore.js` simulation engine executed inside a Vite module Web Worker (`src/propFirmWorker.js`) via `src/propFirmWorkerClient.js`, and mount the new `src/PropFirmSimulator.jsx` UI as a 3rd tab (`Prop Firm Challenge`) in `src/Dashboard.jsx` with `localStorage` preset persistence (`src/propFirmPresets.js`).

**Tech Stack:** React 19, Vite 8 (`"type": "module"`), Tailwind CSS v4, SheetJS (`xlsx`), `oxlint`, Node.js built-in test runner (`node --test`).

**Spec:** [2026-12-01-prop-firm-simulator-mt5-parser-design.md](docs/superpowers/specs/2026-12-01-prop-firm-simulator-mt5-parser-design.md)

## Global Constraints

- Stack: React 19, Vite 8 (`"type": "module"`), Tailwind CSS v4, SheetJS (`xlsx`), `oxlint`.
- HTML table parsing in `src/mt5HtmlParser.js` must be implemented in pure JavaScript (without requiring `window.DOMParser`), so it executes identically in the browser, Web Worker, and Node.js (`node --test`) unit tests.
- Visualizations (equity curve paths, breach breakdown bars) use inline SVG and Tailwind CSS consistent with `src/MonteCarloSimulator.jsx` (`#0d0f12` / `#14161a` / `#23262e` / `#f3a910` dark theme) — no external charting dependencies.
- Web Worker bundling uses Vite-native `new Worker(new URL('./propFirmWorker.js', import.meta.url), { type: 'module' })` without extra build plugins.
- Must NOT break the existing `parseTradeFile()` dataset contract consumed by `src/MonteCarloSimulator.jsx` or modify personal portfolio Monte Carlo logic in `src/MonteCarloSimulator.jsx` / `src/monteCarloCore.js`.
- No Supabase migrations or server-side persistence; custom rule presets use `localStorage` (`cuan_propfirm_presets_v1`, `cuan_propfirm_active_v1`).

## Review Focus

- **UTF-16LE BOM / non-ASCII MT5 `.html` exports with space-separated numbers (e.g. `1 234.56`, `−450.20`):** Decoder and number parser must handle UTF-16LE/BE BOMs, `&nbsp;`, space thousands separators, and Unicode minus without returning `NaN` or truncated digits (pinned in Task 1).
- **Overlapping positions, partial closes, and duplicate `Time`/`Price` headers in MT5 reports:** `Positions` tables repeat `Time` and `Price` headers, and `Deals` tables can interleave multiple open tickets or partial exits; parser must pair by positional header / `Position` ID / FIFO queue per `symbol` (pinned in Task 2).
- **Cent/micro accounts (`medianDollarLoss < $0.50`) and timestamp-less inputs (`hasTimestamps: false`):** `1R` must never round to `0`, and `propFirmCore.js` must fall back cleanly to synthetic `avgTradesPerDayFallback` Poisson day-blocks when `calendarDayBlocks` has no real timestamps (pinned in Tasks 2 & 3).
- **Trailing DD vs Static DD breach ordering and `minTradingDays` / `consistencyPct` lockouts:** Reaching profit target before `minTradingDays` or violating `consistencyPct` must continue trading subsequent days where Daily/Overall DD can still breach; `Static`, `EOD Trailing`, and `Intraday Trailing` must compute exact fixed-dollar HWM floors (pinned in Task 3).
- **Rapid re-runs / cancellation in the Web Worker:** Starting a new simulation or risk sweep while an earlier job is in-flight must terminate the previous worker and ignore any late messages from old `jobId`s (pinned in Task 4).

---

### Task 1: Pure-JS MT5 HTML Decoder & Table Extractor

**Files:**
- Create: `src/mt5HtmlParser.js`
- Test: `tests/mt5HtmlParser.test.js`

**Interfaces:**
- Consumes: Standard Web/Node globals (`ArrayBuffer`, `Uint8Array`, `TextDecoder`).
- Produces (`src/mt5HtmlParser.js`):
  - `decodeHtmlBuffer(buffer: ArrayBuffer): string`
  - `parseMt5Number(raw: string | number | null): number | null`
  - `parseHtmlTables(htmlText: string): string[][][]`
  - `extractMt5HtmlData(buffer: ArrayBuffer): { accountMeta: Object, rows: any[][], hasPositionsSection: boolean, hasDealsSection: boolean }`

- [ ] **Step 1: Write the failing tests in `tests/mt5HtmlParser.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlBuffer, parseMt5Number, parseHtmlTables, extractMt5HtmlData } from '../src/mt5HtmlParser.js';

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

test('decodeHtmlBuffer decodes UTF-16LE BOM MT5 HTML reports', () => {
  const html = '<html><body><table><tr><td>Initial Deposit:</td><td>100 000.00</td></tr></table></body></html>';
  const decoded = decodeHtmlBuffer(encodeUtf16LeWithBom(html));
  assert.match(decoded, /Initial Deposit:/);
  assert.match(decoded, /100 000\.00/);
});

test('parseMt5Number handles space separators, nbsp, and unicode minus', () => {
  assert.equal(parseMt5Number('1 234.56'), 1234.56);
  assert.equal(parseMt5Number('−450.20'), -450.2);
  assert.equal(parseMt5Number('1\u00a0500.00'), 1500);
  assert.equal(parseMt5Number(''), null);
});

test('extractMt5HtmlData extracts accountMeta and rows from UTF-16LE MT5 report', () => {
  const html = `
    <html><body><table>
      <tr><td>Name:</td><td>Test Trader</td><td>Currency:</td><td>USD</td></tr>
      <tr><td>Initial Deposit:</td><td>100 000.00</td><td>Total Net Profit:</td><td>2 500.50</td></tr>
      <tr><th colspan="13">Positions</th></tr>
      <tr><td>Time</td><td>Position</td><td>Symbol</td><td>Type</td><td>Volume</td><td>Price</td><td>S / L</td><td>T / P</td><td>Time</td><td>Price</td><td>Commission</td><td>Swap</td><td>Profit</td></tr>
      <tr><td>2026.01.05 10:00:00</td><td>101</td><td>XAUUSD</td><td>buy</td><td>1.00</td><td>2650.00</td><td>2640.00</td><td>2670.00</td><td>2026.01.05 12:30:00</td><td>2660.00</td><td>-7.00</td><td>0.00</td><td>1 000.00</td></tr>
    </table></body></html>`;
  const result = extractMt5HtmlData(encodeUtf16LeWithBom(html));
  assert.equal(result.hasPositionsSection, true);
  assert.equal(result.accountMeta.name, 'Test Trader');
  assert.equal(result.accountMeta.currency, 'USD');
  assert.equal(result.accountMeta.initialDeposit, 100000);
  assert.ok(result.rows.some((r) => r.includes('XAUUSD') && r.includes('1 000.00')));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/mt5HtmlParser.test.js`  
Expected: FAIL (`Cannot find module '../src/mt5HtmlParser.js'`).

- [ ] **Step 3: Implement `src/mt5HtmlParser.js`**

Implement:
- `decodeHtmlBuffer(buffer)`: inspect BOM (`0xFF 0xFE` → `utf-16le`, `0xFE 0xFF` → `utf-16be` via byte-swap + `utf-16le`, `0xEF 0xBB 0xBF` → `utf-8`), and if no BOM check null-byte prevalence or `<meta charset=utf-16...>` before falling back to `utf-8`.
- `parseMt5Number(raw)`: normalize `\u2212` (Unicode minus) to `-`, strip spaces, `\u00a0`, commas when acting as thousands separator (keep decimal dot), return `Number` or `null`.
- `parseHtmlTables(htmlText)`: pure-JS regex/state scan over `<table>`, `<tr>`, `<td>`/`<th>` (handling nested attributes, stripping inner tags, unescaping `&nbsp;`, `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#...;`).
- `extractMt5HtmlData(buffer)`: flatten table rows into `rows` suitable for section/header scanning, detect `positions` / `deals` section markers, and extract `accountMeta` (`name`, `currency`, `initialDeposit`, `balance`, `totalNetProfit`, `profitFactor`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/mt5HtmlParser.test.js`  
Expected: PASS (3/3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/mt5HtmlParser.js tests/mt5HtmlParser.test.js
git commit -m "feat: add pure-JS UTF-16LE MT5 HTML report parser"
```

---

### Task 2: Upgraded Shared Trade File Parser & UTC+0 Day-Block Builder

**Files:**
- Modify: `src/tradeFileParser.js:1-469`
- Test: `tests/tradeFileParser.test.js`

**Interfaces:**
- Consumes: `extractMt5HtmlData`, `parseMt5Number` from `src/mt5HtmlParser.js`; `* as XLSX` from `xlsx`.
- Produces (`src/tradeFileParser.js` — preserves all existing exports and adds new helpers):
  - `parseTradeFile(fileOrInput, options?)`: accepts browser `File` or `{ name, arrayBuffer() }` / `{ name, buffer }`; routes `.html`/`.htm` to `extractMt5HtmlData` and `.xlsx`/`.xls`/`.csv` to `XLSX.read`.
  - `extractTradesFromRows(rows, filename?, options?)`: supports `Positions` (with duplicate `Time`/`Price` columns), `Deals` (Position ID aggregation + FIFO queue per `symbol` for parallel trades and partial closes), and generic CSV/Excel.
  - `buildDayBlocks(trades)`: returns `{ hasTimestamps: boolean, calendarDayBlocks: DayBlock[], activeDayBlocks: DayBlock[], calendarDaysSpan: number, activeDays: number, avgTradesPerActiveDay: number }`.
  - `buildTradeDataset(trades, sourceName?, sampleTag?, extras?)`: keeps all existing `MonteCarloSimulator.jsx` fields (`trades, N, M, R, profits, dates, month_idx, year_idx, date, pnl, mae, qty, px_in, px_out, is_sl, pips, stop_usd, years, months, startDate, endDate, stats, detectedRisk`) and adds `accountMeta`, `hasTimestamps`, `hasMae`, `calendarDayBlocks`, `activeDayBlocks`, `reportSummary`.
  - `recomputeDatasetWith1R(dataset, oneRUsd: number)`: returns updated dataset with recomputed `trade.r` and `R` array when user overrides `1R ($)` in the UI.
  - Preserves `splitDataset`, `combineDatasets`, `buildDatasetFromSupabase`.

- [ ] **Step 1: Write failing tests in `tests/tradeFileParser.test.js`**

Test cases to write:
1. **MT5 `Positions` duplicate `Time`/`Price` headers & `hasMae: false`:** feed synthetic `Positions` rows (with two `Time` and two `Price` columns, `Commission`, `Swap`, `Profit`) into `extractTradesFromRows`; assert `openDate` != `closeDate`, `entryPrice` != `exitPrice`, net `profit = profit + comm + swap`, `hasMae === false`, `trades[0].mae === null`.
2. **MT5 `Deals` overlapping positions & partial closes:** feed 2 concurrent `buy` `in` deals on `XAUUSD` (different Position IDs or FIFO), a partial `out` deal, and full `out` deals; assert 3 normalized closed trades with accurate entry/exit prices and net profits.
3. **Cent/micro account `1R` floor:** feed trades with losses `-$0.10`, `-$0.12`, `-$0.08`; assert `dataset.detectedRisk.value >= 0.01` and `dataset.R.every((r) => Number.isFinite(r) && r !== 0)`.
4. **UTC+0 `buildDayBlocks` calendar span:** feed trades on `2026-01-05` (2 trades) and `2026-01-08` (1 trade); assert `calendarDayBlocks.length === 4` (`2026-01-05`, `06`, `07`, `08`), `activeDayBlocks.length === 2`, `calendarDayBlocks[1].tradeCount === 0`, `calendarDayBlocks[1].isTradingDay === false`.
5. **HTML file routing in `parseTradeFile` & `recomputeDatasetWith1R`:** pass mock `{ name: 'report.html', arrayBuffer: async () => utf16HtmlBuf }` to `parseTradeFile`, then call `recomputeDatasetWith1R(ds, 500)` and assert `R` updates cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/tradeFileParser.test.js`  
Expected: FAIL (missing `recomputeDatasetWith1R`, `calendarDayBlocks`, or FIFO pairing mismatch).

- [ ] **Step 3: Update `src/tradeFileParser.js`**

- Import `extractMt5HtmlData, parseMt5Number` from `./mt5HtmlParser.js`.
- Route `.html` / `.htm` files in `parseTradeFile` through `extractMt5HtmlData(buffer)` and pass `accountMeta` into `extractTradesFromRows` / `buildTradeDataset`.
- Implement `Positions` parser handling positional `Time` (`openTimeIdx`, `closeTimeIdx`) and `Price` (`openPriceIdx`, `closePriceIdx`), `S / L`, `T / P`, `Commission`, `Swap`, `Profit`, and UTC+0 date parsing (`YYYY.MM.DD HH:MM:SS` parsed explicitly as UTC via `Date.UTC(...)` so local machine timezone never shifts `00:00 UTC+0` day boundaries!).
- Upgrade `Deals` parser: parse `Position` / `Order` ID if available, otherwise maintain FIFO queue `openLotsBySymbol` (`Map<string, Array<{ time, side, volumeRemaining, price, commissionPerLot }>>`) so partial closes and parallel trades match accurately.
- Keep `mae: null` when source lacks MAE (`hasMae: false`) on raw trades; note: in `buildTradeDataset`, preserve `mae` array (`-0.3 * medianLossUsd` fallback for `MonteCarloSimulator.jsx` compatibility!) **while keeping `trade.mae = null` and `dataset.hasMae = false`** on the dataset so `propFirmCore.js` knows whether real MAE exists!
- Set `finalRiskValue = Math.max(0.01, medianDollarLoss)` (avoiding `Math.round` collapse to `0` when `< 1`).
- Implement `buildDayBlocks(trades)` and `recomputeDatasetWith1R(dataset, oneRUsd)`.

- [ ] **Step 4: Run tests to verify all parser tests pass**

Run: `node --test tests/mt5HtmlParser.test.js tests/tradeFileParser.test.js`  
Expected: PASS (all tests).

- [ ] **Step 5: Commit**

```bash
git add src/tradeFileParser.js tests/tradeFileParser.test.js
git commit -m "feat: upgrade MT5 parser for HTML, Positions, multi-position Deals, and UTC+0 day-blocks"
```

---

### Task 3: Prop Firm Simulation Engine (`src/propFirmCore.js`)

**Files:**
- Create: `src/propFirmCore.js`
- Test: `tests/propFirmCore.test.js`

**Interfaces:**
- Consumes: `makeRng`, `sortedCopy`, `pctSorted`, `mean` from `src/monteCarloCore.js`.
- Produces (`src/propFirmCore.js`):
  - `DEFAULT_PROP_FIRM_RULES`: complete default custom rules object (`accountSize: 100000`, `steps: 2`, `phase1TargetPct: 8`, `phase2TargetPct: 5`, `overallDdPct: 10`, `overallDdMode: 'static'`, `trailStopAtInitial: false`, `dailyDdPct: 5`, `dailyDdBasis: 'prev_day_balance'`, `minTradingDays: 4`, `maxTradingDays: 30`, `consistencyPct: 0`, `challengeFee: 549`, `refundFeeOnPass: true`, `firstPayoutTargetPct: 4`, `profitSplitPct: 80`).
  - `computeOverallFloor(hwm: number, accountSize: number, overallDdPct: number, overallDdMode: string, trailStopAtInitial: boolean): number`
  - `runPropFirmSimulation(input, rules, config, onProgress?): PropFirmResult`
  - `runPropFirmRiskSweep(input, rules, config, onProgress?): RiskSweepRow[]`

- [ ] **Step 1: Write failing tests in `tests/propFirmCore.test.js`**

Test cases to write:
1. **`computeOverallFloor` across all 3 modes:**
   - `'static'`: `accountSize=100000, overallDdPct=10, hwm=105000` → `90000`.
   - `'eod_trailing'` & `'intraday_trailing'` (fixed-dollar offset): `hwm=105000` → `95000`; with `trailStopAtInitial: true` and `hwm=112000` → capped at `100000`.
2. **Daily DD Basis (`initial_balance` vs `prev_day_balance`) reset at 00:00 UTC+0:**
   - Day 1 gains `+$4,000` (`dayStart=104,000` on Day 2).
   - Under `initial_balance` (`5%` of `100,000 = $5,000`), Day 2 loss of `-$5,100` breaches `daily_dd`; under `prev_day_balance` (`5%` of `104,000 = $5,200`), Day 2 loss of `-$5,100` survives.
3. **`minTradingDays` & `consistencyPct` continuation + breach:**
   - Strategy hits `+10%` on Day 1 (`1` active day), while `minTradingDays = 4` (or `consistencyPct = 35`), and subsequent days hit `-6%` daily loss → run must NOT pass on Day 1 and must record `daily_dd` breach on the subsequent day.
4. **Calendar days (`maxTradingDays`) vs active days (`minTradingDays`):**
   - `calendarDayBlocks` with 1 active day (`+$500`) and 9 empty days (`tradeCount: 0`), `maxTradingDays = 5` → expires (`time_expired`) because calendar days hit `5` while `activeTradingDays < minTradingDays` or target not reached.
5. **Timestamp-less fallback (`hasTimestamps: false`) with `avgTradesPerDayFallback`:**
   - Pass `hasTimestamps: false`, `calendarDayBlocks: []`, `flatTrades: [...]`, `avgTradesPerDayFallback: 3`; assert simulation completes deterministically with `seed` and produces valid `fundedPassRate`, `firstPayoutRate`, and `expectedValueUsd`.
6. **2-Step + Funded Stage EV & Risk Sweep:**
   - Deterministic positive-expectancy day-blocks; assert `firstPayoutRate <= fundedPassRate <= phase1PassRate`, `stages.phase1`, `stages.phase2`, `stages.funded` bands exist, and `runPropFirmRiskSweep` returns one row per `riskSweepLevels` entry.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/propFirmCore.test.js`  
Expected: FAIL (`Cannot find module '../src/propFirmCore.js'`).

- [ ] **Step 3: Implement `src/propFirmCore.js`**

Implement the exact mechanics specified in Spec Section 5.2:
- `computeOverallFloor` (static vs fixed-dollar HWM offset + `trailStopAtInitial` cap).
- Poisson sampler (`samplePoissonCount(lambda, rng)`) clamped `>= 1` for synthetic day fallback when `!hasTimestamps` or `forceManualTradesPerDay`.
- `simulateStage` helper shared across Phase 1, Phase 2, and Funded stage (parameterized by `stageTargetPct`, `enforceTimeLimit`, `enforceMinDays`, `enforceConsistency`).
- Per-run cashflow for Net EV (`-challengeFee` + payout/refund upon First Payout).
- Per-stage equity trajectory recorder (up to 40 sample paths + day-by-day `P10/P50/P90` bands holding terminal equity flat for completed runs).
- Periodic `onProgress(completed, total, stageLabel)` callback every 250 iterations.
- `runPropFirmRiskSweep` executing `runPropFirmSimulation` across `config.riskSweepLevels` with aggregated progress.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/propFirmCore.test.js`  
Expected: PASS (all tests).

- [ ] **Step 5: Commit**

```bash
git add src/propFirmCore.js tests/propFirmCore.test.js
git commit -m "feat: add Prop Firm Challenge Monte Carlo engine with day-block resampling"
```

---

### Task 4: Web Worker Wrapper & Cancellation Client

**Files:**
- Create: `src/propFirmWorker.js`
- Create: `src/propFirmWorkerClient.js`
- Test: `tests/propFirmWorker.test.js`

**Interfaces:**
- Consumes: `runPropFirmSimulation`, `runPropFirmRiskSweep` from `src/propFirmCore.js`.
- Produces:
  - `src/propFirmWorker.js`: worker message handler (`handleWorkerMessage(msg, postMessage)` exported for unit tests + `self.onmessage` binding when running inside a Worker).
  - `src/propFirmWorkerClient.js`: `createPropFirmRunner(workerFactory?)` returning `{ run({ type, payload, onProgress }): Promise<any>, cancel(): void, dispose(): void }`.

- [ ] **Step 1: Write failing tests in `tests/propFirmWorker.test.js`**

Test cases to write:
1. `handleWorkerMessage` dispatches `'run'` and `'sweep'` jobs, emits `'progress'` messages with matching `jobId`, and emits final `'result'` message.
2. `handleWorkerMessage` emits `{ jobId, type: 'error', message }` on invalid input (e.g. empty trades).
3. `createPropFirmRunner` cancellation: start job 1 with a mock worker that stays pending, start job 2 immediately; assert mock worker 1 had `.terminate()` called and job 1 promise rejects with cancellation (or resolves cleanly as cancelled without triggering stale state), while job 2 resolves normally.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/propFirmWorker.test.js`  
Expected: FAIL (`Cannot find module '../src/propFirmWorker.js'`).

- [ ] **Step 3: Implement `src/propFirmWorker.js` and `src/propFirmWorkerClient.js`**

- In `src/propFirmWorker.js`: export `handleWorkerMessage(msg, postFn)` and guard `if (typeof self !== 'undefined' && typeof self.postMessage === 'function') { self.onmessage = (e) => handleWorkerMessage(e.data, (m) => self.postMessage(m)); }`.
- In `src/propFirmWorkerClient.js`: default `workerFactory = () => new Worker(new URL('./propFirmWorker.js', import.meta.url), { type: 'module' })`. Track `activeWorker` & `activeJobId`; on new `run()` or `cancel()`, call `activeWorker.terminate()`, reject active promise with `{ cancelled: true }` (or `CancelledError`), and spawn fresh worker.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/propFirmWorker.test.js`  
Expected: PASS (all tests).

- [ ] **Step 5: Commit**

```bash
git add src/propFirmWorker.js src/propFirmWorkerClient.js tests/propFirmWorker.test.js
git commit -m "feat: add Prop Firm Web Worker and cancellation-safe client runner"
```

---

### Task 5: `localStorage` Presets, `PropFirmSimulator.jsx` UI & `Dashboard.jsx` Tab Integration

**Files:**
- Create: `src/propFirmPresets.js`
- Create: `src/PropFirmSimulator.jsx`
- Modify: `src/Dashboard.jsx:19,597-618,990-993`
- Test: `tests/propFirmPresets.test.js`

**Interfaces:**
- Consumes: `parseTradeFile`, `buildDatasetFromSupabase`, `buildTradeDataset`, `recomputeDatasetWith1R` (`src/tradeFileParser.js`); `DEFAULT_PROP_FIRM_RULES` (`src/propFirmCore.js`); `createPropFirmRunner` (`src/propFirmWorkerClient.js`).
- Produces:
  - `src/propFirmPresets.js`: `PRESETS_STORAGE_KEY = 'cuan_propfirm_presets_v1'`, `ACTIVE_RULES_STORAGE_KEY = 'cuan_propfirm_active_v1'`, `loadPropFirmPresets(storage)`, `savePropFirmPreset(storage, name, rules, id?)`, `deletePropFirmPreset(storage, id)`, `loadActiveRules(storage)`, `saveActiveRules(storage, rules)`.
  - `src/PropFirmSimulator.jsx`: `PropFirmSimulator({ supabaseTrades = [] })` default export.
  - `src/Dashboard.jsx`: `mainTab` supports `'signals' | 'montecarlo' | 'propfirm'` with 3rd header button `Prop Firm Challenge`.

- [ ] **Step 1: Write failing tests for `src/propFirmPresets.js` in `tests/propFirmPresets.test.js`**

Test cases using an in-memory mock `Storage` (`getItem`/`setItem`):
1. `loadPropFirmPresets` handles empty storage and corrupted JSON gracefully without throwing.
2. `savePropFirmPreset` creates/updates preset under `cuan_propfirm_presets_v1`, merges missing fields with `DEFAULT_PROP_FIRM_RULES`, and `deletePropFirmPreset` removes by `id`.
3. `saveActiveRules` / `loadActiveRules` persists draft rules under `cuan_propfirm_active_v1`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/propFirmPresets.test.js`  
Expected: FAIL (`Cannot find module '../src/propFirmPresets.js'`).

- [ ] **Step 3: Implement `src/propFirmPresets.js`**

Implement storage helpers with `try/catch` around `JSON.parse`/`setItem` and schema normalization against `DEFAULT_PROP_FIRM_RULES`.

- [ ] **Step 4: Run preset tests**

Run: `node --test tests/propFirmPresets.test.js`  
Expected: PASS.

- [ ] **Step 5: Implement `src/PropFirmSimulator.jsx` and wire 3rd tab in `src/Dashboard.jsx`**

In `src/PropFirmSimulator.jsx` (matching existing `#0d0f12` / `#14161a` / `#23262e` / `#f3a910` palette):
1. **MT5 Report Upload & Inspector Panel:**
   - Accept `.html,.htm,.xlsx,.xls,.csv`, plus Demo Data & Supabase Ledger buttons.
   - Show account metadata (`name`, `currency`, `initialDeposit`), summary stats (Total Trades, Calendar Span, Active UTC Days, Avg Trades/Active Day, Win Rate, Profit Factor, Net PnL), editable `1R Reference ($)` override input, and `avgTradesPerDayFallback` input (auto-highlighted when `!hasTimestamps`, with optional manual override toggle).
   - Collapsible paginated preview table for parsed trades & UTC+0 daily blocks.
2. **Custom Prop Firm Rules Builder + Preset Manager:**
   - Controls for all fields in `DEFAULT_PROP_FIRM_RULES` (1-Step / 2-Step toggle, Account Size, Phase 1 & Phase 2 Target %, Overall DD % + Mode `Static` / `EOD Trailing` / `Intraday Trailing` + `trailStopAtInitial`, Daily DD % + Basis `Initial Balance` / `Prev Day Balance (00:00 UTC+0)`, Min Active Trading Days, Max Calendar Days `0 = Unlimited`, Consistency Rule %, Challenge Fee, Refund Fee toggle, First Payout Target %, Profit Split %).
   - Preset selector + `Save`, `Save As`, `Delete` buttons via `src/propFirmPresets.js`.
   - Simulation settings (`iterations` up to 20,000+, `sizingMode` `risk_pct` vs `report_usd`, `riskPct`, `compoundRisk`, `syntheticMaeR` / real MAE toggle, `seed`) + **Run Simulation** & **Run Risk Sweep** buttons + Cancel button & progress bar.
3. **Results & Analytics View:**
   - KPI cards (Evaluation Pass Rate Phase 1 / Full Funded, First Payout Rate, Median Total Days to Pass, Challenge Net EV $ & ROI %).
   - Breach Breakdown bar/table (`Daily DD`, `Overall DD`, `Time Expired` across Evaluation & Funded).
   - Inline SVG Equity Curve chart with **Phase 1 | Phase 2 | Funded** stage tabs, `P10/P50/P90` bands, up to 40 sample paths, Target line, and DD limit line.
   - Risk-% Sweep Comparison table highlighting highest First-Payout Rate and highest Net EV risk levels.

In `src/Dashboard.jsx`:
- Import `PropFirmSimulator` from `./PropFirmSimulator`.
- Update `mainTab` state comment to `'signals' | 'montecarlo' | 'propfirm'`.
- Add 3rd header tab button `Prop Firm Challenge` and render `<PropFirmSimulator supabaseTrades={activeTrades} />` when `mainTab === 'propfirm'`.

- [ ] **Step 6: Verify full test suite, linter, and production build**

Run:
1. `node --test tests/*.test.js` — Expected: all tests PASS.
2. `npm run lint` — Expected: 0 errors (`oxlint` passes cleanly).
3. `npm run build` — Expected: `vite build` succeeds and bundles worker & chunks cleanly without errors.

- [ ] **Step 7: Commit**

```bash
git add src/propFirmPresets.js src/PropFirmSimulator.jsx src/Dashboard.jsx tests/propFirmPresets.test.js
git commit -m "feat: add Prop Firm Challenge Simulator tab and UI with localStorage presets"
```
