# Design Doc: Prop Firm Challenge Simulator & MT5 Report Parser

**Date:** 2026-12-01  
**Status:** Ready for Approval  
**Scope:** Project (multi-module feature)

---

## 1. Intent & Why

Users want to evaluate whether a trading strategy or live/demo account track record can pass a proprietary trading firm ("prop firm") evaluation—covering both **CFD prop firms** (e.g., static drawdown, 2-step evaluations) and **Futures/trailing prop firms**—before paying challenge fees. Specifically, they need to:
1. Upload raw MetaTrader 5 (MT5) exports—both `.html`/`.htm` (default MT5 Account History / Strategy Tester reports) and `.xlsx`/`.xls`/`.csv`—and inspect the parsed trades and daily performance.
2. Simulate thousands of Monte Carlo challenge runs (Phase 1, optional Phase 2, plus Funded stage to First Payout for realistic EV) against **customizable prop firm rules** using **day-block resampling** so intraday volatility clustering and active/inactive calendar days are preserved.
3. Keep the Prop Firm Challenge Simulator completely separate from the existing personal portfolio Monte Carlo tool (`src/MonteCarloSimulator.jsx`), while keeping the UI responsive at 10,000+ iterations via a Web Worker.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Add a dedicated 3rd top-level tab (`Prop Firm Challenge`) in `src/Dashboard.jsx`, backed by a new `src/PropFirmSimulator.jsx` view.
- Upgrade MT5 report parsing (`src/tradeFileParser.js` + `src/mt5HtmlParser.js`) to support:
  - `.html`/`.htm` MT5 reports (including UTF-16LE / UTF-8 BOM decoding, account summary extraction, `Positions` table parsing, and `Deals` fallback).
  - Multi-position and partial-close safe pairing in `Deals` mode (matching by `Position`/`Order` ID or FIFO queue per `symbol`).
  - UTC+0 calendar-day grouping (`calendarDayBlocks` including zero-trade calendar days across the report span, plus `activeDayBlocks`) for day-block resampling, and automatic detection of missing timestamps (`hasTimestamps`) with manual `avg_trades_per_day` fallback.
  - Editable `1R Reference ($)` override in the MT5 Report Inspector.
  - Full backward compatibility with `src/MonteCarloSimulator.jsx`.
- Build a pure simulation engine (`src/propFirmCore.js`) supporting:
  - Day-block resampling over UTC+0 calendar days (preserving inactive days toward `maxTradingDays` while counting only active trading days toward `minTradingDays`), plus synthetic day fallback when timestamps are absent.
  - Sequential evaluation: **Phase 1** → (**Phase 2** if 2-Step) → **Funded Stage (to First Payout)** for realistic Net EV.
  - Custom rules: Overall DD (`Static` for CFD firms, `EOD Trailing`, `Intraday Trailing`), Daily DD (`% of Initial Balance` vs `% of Previous Day Balance/Equity` reset at `00:00 UTC+0`), `Consistency Rule (%)`, `Min Trading Days`, `Max Trading Days`, `Challenge Fee` / `Refund`, `First Payout Target %`, and `Profit Split %`.
  - Risk-per-trade sweep across multiple risk sizes.
- Run `propFirmCore.js` inside a module Web Worker (`src/propFirmWorker.js`) with progress reporting and cancellation support.
- Save/load/delete custom prop firm rule presets in browser `localStorage`.

### Non-Goals
- Modifying personal portfolio Monte Carlo simulation logic or UI in `src/MonteCarloSimulator.jsx` or `src/monteCarloCore.js` (aside from reusing `makeRng` / math helpers).
- Adding Supabase tables, migrations, or server-side storage for prop firm presets or uploaded reports.
- Connecting directly to a live MT5 terminal or broker API.
- Simulating tick-level intra-bar price paths when the MT5 report does not contain tick data.

### Anti-Goals
- Breaking the existing `parseTradeFile()` dataset contract used by `src/MonteCarloSimulator.jsx`.
- Blocking the main UI thread during 10,000+ iteration simulations or multi-risk sweeps.
- Hardcoding prop firm rules without full custom editability.

---

## 3. Constraints

- **Stack:** React 19, Vite 8 (`"type": "module"`), Tailwind CSS v4, SheetJS (`xlsx`), `oxlint`.
- **No DOM-only parser dependency in worker/tests:** HTML table parsing in `src/mt5HtmlParser.js` must be implemented in pure JavaScript (without requiring `window.DOMParser`), so it executes identically in the browser, Web Worker, and Node.js (`node --test`) unit tests.
- **No external charting dependencies:** Visualizations (equity curve paths, breach breakdown bars) use inline SVG and Tailwind CSS consistent with `src/MonteCarloSimulator.jsx` (`#0d0f12` / `#14161a` / `#23262e` / `#f3a910` dark theme).
- **Web Worker bundling:** Use Vite-native `new Worker(new URL('./propFirmWorker.js', import.meta.url), { type: 'module' })` without extra build plugins.

---

## 4. Approaches Considered

1. **Approach A — Shared Parser Core + Isolated Prop Firm Engine, Web Worker & Tab (Selected):**
   - Upgrade `src/tradeFileParser.js` (delegating HTML extraction to `src/mt5HtmlParser.js`) while preserving its existing return contract for `MonteCarloSimulator.jsx`.
   - Build a standalone `src/propFirmCore.js` engine (reusing `makeRng` and percentile helpers from `src/monteCarloCore.js`), wrapped in `src/propFirmWorker.js`, rendered in `src/PropFirmSimulator.jsx` as a 3rd tab in `src/Dashboard.jsx`, with `localStorage` rule presets.
   - *Trade-off:* Requires keeping `parseTradeFile` backward-compatible, in exchange for zero duplicated `xlsx`/PRNG code, clean separation from the 1,921-line `MonteCarloSimulator.jsx`, and non-blocking 10,000+ iteration runs.
2. **Approach B — Completely Isolated Duplication:**
   - Duplicate Excel/CSV parsing and PRNG inside a prop-firm-only module without touching `tradeFileParser.js`.
   - *Trade-off:* Rejected because it duplicates `xlsx` parsing and denies the existing simulator the upgraded MT5 HTML and multi-position parser.
3. **Approach C — Approach A + Supabase Persistence:**
   - Persist custom prop firm rule presets and parsed reports to Supabase tables.
   - *Trade-off:* Deferred—adds unnecessary backend/schema migration scope right now; `localStorage` satisfies current preset persistence needs.

---

## 5. Detailed Design

### 5.1 Module 1: MT5 Report Parser (`src/mt5HtmlParser.js` + `src/tradeFileParser.js`)

#### Supported Inputs & Encoding
- File extensions: `.html`, `.htm`, `.xlsx`, `.xls`, `.csv`.
- **HTML Decoding (`mt5HtmlParser.js`):**
  - Read `ArrayBuffer`. Detect BOM:
    - `0xFF 0xFE` → decode as `utf-16le`.
    - `0xFE 0xFF` → decode as `utf-16be` (or byte-swap to `utf-16le`).
    - `0xEF 0xBB 0xBF` or default → decode as `utf-8`; if `<meta ... charset=utf-16...>` or null-byte pattern is detected without BOM, decode as `utf-16le`.
  - Extract HTML tables/rows into 2D cell arrays (`string[][]`) via pure-JS HTML table/row/cell tokenizer with HTML entity unescaping (`&nbsp;`, `&amp;`, `&lt;`, `&gt;`, numeric entities) and whitespace normalization (stripping spaces inside numbers like `1 234.56`).

#### Table Priority & Pairing Logic
1. **Account Summary Metadata (best-effort):** Scan header/summary key-value rows for `Name`/`Account`/`Strategy`, `Currency`, `Initial Deposit`, `Balance`, `Total Net Profit`, `Profit Factor`. Missing fields default to `null`.
2. **Primary — `Positions` Table:**
   - MT5 Account History exports typically contain a `Positions` section with columns such as `Time` (open), `Position`, `Symbol`, `Type` (`buy`/`sell`), `Volume`, `Price` (open), `S / L`, `T / P`, `Time` (close), `Price` (close), `Commission`, `Swap`, `Profit`.
   - Column mapping must preserve positional occurrences (`openTimeIdx`, `closeTimeIdx`, `openPriceIdx`, `closePriceIdx`) because MT5 `Positions` tables repeat the `Time` and `Price` headers.
   - Net PnL = `profit + commission + swap`.
3. **Fallback — `Deals` Table (when `Positions` is absent, e.g., Strategy Tester exports):**
   - Ignore `balance` / `credit` / `charge` rows (except capturing initial `balance` deposit if metadata had none).
   - If a `Position` or `Order` ID column exists and has matching IDs across `in` / `out` / `in/out` deals, aggregate entries and exits per Position ID; otherwise use a **FIFO queue keyed by `symbol`** (matching closing `out` or `in/out` deals against open `in` lots) so overlapping positions and partial closes do not overwrite a single `pendingEntry`.
   - Net PnL per closed trade/partial exit = `profit + commission + swap`.
4. **Generic CSV / Excel Fallback:** Retain existing `Profit` / `R` / `Time` / `Symbol` fallback for generic spreadsheets.

#### Normalized Trade, `1R` & Calendar Day-Block Output
Each parsed trade includes:
```js
{
  index,            // 1-based sequence
  date,             // Date object (closeDate if available, else openDate, else synthetic)
  openDate,         // Date | null
  closeDate,        // Date | null
  hasTime,          // boolean (true if source row had a valid date/timestamp)
  symbol,           // string (e.g. 'XAUUSD')
  side,             // 'buy' | 'sell' | 'unknown'
  volume,           // number
  entryPrice,       // number | null
  exitPrice,        // number | null
  slPrice,          // number | null
  tpPrice,          // number | null
  commission,       // number
  swap,             // number
  grossProfit,      // number
  profit,           // number (net = grossProfit + commission + swap)
  pips,             // number
  r,                // number (R-multiple using detected/configured 1R)
  mae,              // number | null (real MAE from source if available; null when absent)
}
```
- **[Author Call] `1R` Normalization & Override:** When `InpSLPips` is absent, default `1R ($)` uses `Math.max(0.01, medianDollarLoss)` (preventing `Math.round` from collapsing cent/micro losses `< $0.50` to `0`). `hasMae` is `true` only if source rows provide real MAE values (MT5 standard reports keep `mae: null`, `hasMae: false`). The MT5 Report Inspector exposes an editable `1R Reference ($)` input that recomputes `trade.r` on the client before launching the worker.
- **UTC+0 Calendar Day-Block Grouping (`buildDayBlocks`):**
  - `hasTimestamps`: `true` if `>= 80%` of parsed trades had valid source timestamps.
  - When `hasTimestamps === true`, construct `calendarDayBlocks` spanning **every UTC+0 calendar date** from `firstTradeDate` through `lastTradeDate` (`YYYY-MM-DD` via `getUTCFullYear/Month/Date()`):
    - Active days (`tradeCount > 0`) hold `{ dateKey, trades, tradeCount, netProfitUsd, netR, isTradingDay: true }`.
    - Inactive days (`tradeCount === 0`, including empty weekdays and weekends in their exact historical proportion) hold `{ dateKey, trades: [], tradeCount: 0, netProfitUsd: 0, netR: 0, isTradingDay: false }`.
  - Also store `activeDayBlocks` (subset where `isTradingDay === true`) for summary display (`activeDays`, `avgTradesPerActiveDay`, `calendarDaysSpan`).
  - `parseTradeFile()` preserves all existing fields required by `MonteCarloSimulator.jsx` and adds `accountMeta`, `hasTimestamps`, `hasMae`, `calendarDayBlocks`, `activeDayBlocks`, and `reportSummary`.

---

### 5.2 Module 2: Prop Firm Simulation Engine (`src/propFirmCore.js`)

Pure ES module (no React/DOM) importing `makeRng`, `sortedCopy`, `pctSorted`, `mean` from `src/monteCarloCore.js`.

#### Custom Rules Schema (`rules`)
| Field | Type / Values | Description |
|---|---|---|
| `name` | `string` | Rule profile name (e.g., "CFD 100k 2-Step" or "Futures 50k Trailing") |
| `accountSize` | `number` | Starting balance for each stage (e.g. `100000`) |
| `steps` | `1 \| 2` | 1-Step or 2-Step sequential evaluation before Funded stage |
| `phase1TargetPct` | `number` | Phase 1 profit target % (e.g. `8` or `10`) |
| `phase2TargetPct` | `number` | Phase 2 profit target % (e.g. `5`, used when `steps === 2`) |
| `overallDdPct` | `number` | Max overall drawdown % (e.g. `10`) |
| `overallDdMode` | `'static' \| 'eod_trailing' \| 'intraday_trailing'` | `static` (CFD standard), `eod_trailing`, or `intraday_trailing` |
| `trailStopAtInitial` | `boolean` | Trailing modes only: if `true`, trailing DD floor caps at `accountSize` once HWM reaches `accountSize * (1 + overallDdPct / 100)` |
| `dailyDdPct` | `number` | Max daily loss % (e.g. `5`) |
| `dailyDdBasis` | `'initial_balance' \| 'prev_day_balance'` | Daily DD reset basis at `00:00 UTC+0` |
| `minTradingDays` | `number` (`>= 0`) | Minimum active trading days (`tradeCount > 0`) required per evaluation phase (e.g. `0`–`5`) |
| `maxTradingDays` | `number` (`0` = unlimited) | Max **calendar days** per evaluation phase before `time_expired` |
| `consistencyPct` | `number` (`0` = off, `1..100`) | Max share of total phase profit allowed in any single day (e.g. `30`–`40`) |
| `challengeFee` | `number` | Upfront evaluation fee in USD for EV calculation |
| `refundFeeOnPass` | `boolean` | Whether `challengeFee` is refunded upon reaching First Payout |
| `firstPayoutTargetPct` | `number` | Profit target % in Funded stage to achieve First Payout (default e.g. `4%`) |
| `profitSplitPct` | `number` | Trader's share of Funded profit at First Payout (default e.g. `80%`) |

#### Exact Overall Drawdown Floor Formulas (`computeOverallFloor`)
Let `ddUsd = accountSize * (overallDdPct / 100)`:
- **`static` (CFD prop firms):** `overallFloor = accountSize - ddUsd` (constant throughout the stage).
- **`eod_trailing` / `intraday_trailing` (Fixed Dollar Offset from HWM):**
  - `rawFloor = hwm - ddUsd`
  - If `trailStopAtInitial === true`: `overallFloor = Math.min(accountSize, rawFloor)`
  - Else: `overallFloor = rawFloor`

#### Simulation Config (`config`)
- `iterations`: integer (e.g. `5000`, `10000`, `20000`).
- `sizingMode`: `'risk_pct' | 'report_usd'`
  - `'risk_pct'`: trade PnL = `trade.r * (riskBase * (riskPct / 100))` where `riskBase` is `accountSize` (default, standard fixed-% prop sizing) or `currentBalance` if `compoundRisk === true`.
  - `'report_usd'`: trade PnL = `trade.profit * lotMultiplier`.
- `riskPct`: number (e.g. `1.0`), `compoundRisk`: boolean (default `false`), `lotMultiplier`: number (default `1.0`).
- `avgTradesPerDayFallback`: number (`>= 0.1`, default `2`) used when `!hasTimestamps` (or when user enables manual override); each simulated day samples `k = Math.max(1, poisson(avgTradesPerDayFallback))` trades with replacement from the flat trade pool (all days count as active).
- **[Author Call] Intra-trade MAE Stress (`useMaeStress`, `syntheticMaeR`):**
  - When `hasMae === true` and `useMaeStress === true`: check `equityAtMae = balance + scaledRealMae` against `dailyFloor` and `overallFloor` before applying trade exit PnL.
  - When `hasMae === false`: `useMaeStress` is either off (`0`) or uses an explicit user-configured `syntheticMaeR` stress assumption (e.g. `0.3R` worst-case adverse dip on every trade), clearly labeled as synthetic in the UI rather than silently injecting a `-1R` heuristic.
- `seed`: integer for `makeRng(seed)`.
- `riskSweepLevels`: optional array of `riskPct` values (e.g. `[0.25, 0.5, 0.75, 1.0, 1.5, 2.0]`) for comparative sweep.

#### 3-Stage Simulation Mechanics (Phase 1 → Phase 2 → Funded First Payout)
1. **Day-Block Resampling:** On each simulated calendar day, draw one day-block uniformly at random from `calendarDayBlocks` (if `hasTimestamps` and not overridden), or generate a synthetic day-block of `k` random trades via `avgTradesPerDayFallback`.
2. **Start of UTC+0 Day (`00:00 UTC+0`):**
   - `dayStartBalance = balance`
   - Daily loss floor:
     - `initial_balance`: `dailyFloor = dayStartBalance - accountSize * (dailyDdPct / 100)`
     - `prev_day_balance`: `dailyFloor = dayStartBalance * (1 - dailyDdPct / 100)`
3. **During the Day (each trade in the sampled day-block; skipped if `tradeCount === 0`):**
   - Compute trade USD PnL (`pnlUsd`).
   - If MAE stress is active, test `equityAtMae` against `dailyFloor` and `overallFloor`.
   - Update `balance += pnlUsd`.
   - If `overallDdMode === 'intraday_trailing'`: update `hwm = Math.max(hwm, balance)` and recompute `overallFloor`.
   - Check breach in strict order:
     1. `balance <= dailyFloor` → fail (`daily_dd`).
     2. `balance <= overallFloor` → fail (`overall_dd`).
4. **End of UTC+0 Day:**
   - Increment `calendarDays += 1`.
   - If `dayBlock.tradeCount > 0`, increment `activeTradingDays += 1`.
   - Track `dayProfit = balance - dayStartBalance` and `maxBestDayProfit = Math.max(maxBestDayProfit, dayProfit)`.
   - If `overallDdMode === 'eod_trailing'`: update `hwm = Math.max(hwm, balance)` and recompute `overallFloor`; if `balance <= overallFloor` → fail (`overall_dd`).
   - Check pass conditions for the current stage:
     - `totalProfit = balance - accountSize`
     - `targetReached = totalProfit >= accountSize * (stageTargetPct / 100)`
     - In Evaluation phases (`Phase 1` / `Phase 2`):
       - `minDaysMet = activeTradingDays >= minTradingDays`
       - `consistencyMet = consistencyPct <= 0 || (totalProfit > 0 && (maxBestDayProfit / totalProfit) <= (consistencyPct / 100))`
       - If `targetReached && minDaysMet && consistencyMet` → **Evaluation Phase Passed!**
     - In Funded stage (to First Payout):
       - Same `consistencyMet` check (if `consistencyPct > 0`), plus `targetReached` for `firstPayoutTargetPct` → **First Payout Reached!**
   - Else if in Evaluation phase and `maxTradingDays > 0 && calendarDays >= maxTradingDays` → fail (`time_expired`).
   - Safety cap: `1000` calendar days per stage (marked `time_expired` / `stalled` to prevent infinite loops on negative/flat EV systems).
5. **Stage Transitions & Net EV Calculation:**
   - If Phase 1 passes and `steps === 2`, reset `balance = accountSize`, `hwm = accountSize`, `calendarDays = 0`, `activeTradingDays = 0`, `maxBestDayProfit = 0`, and run Phase 2 (`phase2TargetPct`).
   - Once all evaluation phases pass (**Funded**), reset stage state to `accountSize` and run Funded stage with `firstPayoutTargetPct` and same DD rules (`overallDdMode`, `dailyDdBasis`) until First Payout or breach. (Funded stage has no `maxTradingDays` expiry; capped at `1000` safety days.)
   - **Per-Run Net Cashflow:**
     - Failed Phase 1 or Phase 2: `-challengeFee`
     - Passed evaluation, breached Funded before First Payout: `-challengeFee`
     - Reached First Payout: `-challengeFee + (refundFeeOnPass ? challengeFee : 0) + (fundedProfit * (profitSplitPct / 100))`
   - Mean Net Cashflow across all iterations = **Challenge Net EV ($)**.

#### Outputs
- `summary`:
  - `phase1PassRate`, `phase2PassRate` (conditional on Phase 1 pass), `fundedPassRate` (full evaluation pass %), `firstPayoutRate` (overall % reaching First Payout from Day 1), `fundedToPayoutRate` (conditional conversion from Funded → First Payout).
  - `breachBreakdown` (Phase 1+2 and Funded counts & % for `daily_dd`, `overall_dd`, `time_expired`).
  - `daysToPass` (`p10`, `p50`, `p90`, `mean` total calendar days to complete Evaluation `Phase 1 + Phase 2`, plus per-phase `p50`).
  - `consistencyDelayedCount` (how often profit target was reached before consistency/minDays cleared).
  - `expectedValueUsd`, `evRoiPct` (`expectedValueUsd / challengeFee * 100` when `challengeFee > 0`).
- **[Author Call] Stage Chart Data (`stages`):**
  - Separate `samplePaths` (up to 40 trajectories) and daily percentile bands (`p10`, `p50`, `p90`) for each stage (`phase1`, `phase2`, `funded`) so horizontal Target and DD floor lines map cleanly to each stage's balance axis. Terminated runs hold their terminal balance flat across subsequent plotted days to avoid survivorship bias.
- `riskSweep`: array of `{ riskPct, fundedPassRate, firstPayoutRate, phase1PassRate, dailyDdRate, overallDdRate, medianDays, expectedValueUsd }`.

---

### 5.3 Module 3: Web Worker (`src/propFirmWorker.js`)

- Instantiated lazily inside `src/PropFirmSimulator.jsx` via `new Worker(new URL('./propFirmWorker.js', import.meta.url), { type: 'module' })`.
- Protocol:
  - Main → Worker: `{ jobId, type: 'run' | 'sweep', payload: { calendarDayBlocks, flatTrades, hasTimestamps, hasMae, rules, config } }`
  - Worker → Main:
    - `{ jobId, type: 'progress', completed, total, stage }` (emitted every ~250–500 iterations)
    - `{ jobId, type: 'result', data }`
    - `{ jobId, type: 'error', message }`
- Cancellation: Starting a new run while one is in-flight terminates the previous worker (`worker.terminate()`) and spawns a fresh worker so stale results never overwrite UI state.

---

### 5.4 Module 4: UI & `localStorage` Presets (`src/PropFirmSimulator.jsx` & `src/Dashboard.jsx`)

- **`src/Dashboard.jsx`:** Expand `mainTab` state from `'signals' | 'montecarlo'` to `'signals' | 'montecarlo' | 'propfirm'`, adding a 3rd pill button (`Prop Firm Challenge`) in the global header.
- **`src/PropFirmSimulator.jsx`:**
  1. **MT5 Report Upload & Inspector Panel:**
     - Drag-and-drop / file picker (`.html`, `.htm`, `.xlsx`, `.xls`, `.csv`), plus quick-load Demo data or Supabase Ledger trades.
     - Displays parsed account metadata, summary metrics (Trades, Calendar Span, Active UTC Days, Avg Trades/Active Day, Win Rate, Profit Factor, Net PnL, Detected/Override `1R ($)`), warning banner + manual `avg_trades_per_day` input when `!hasTimestamps` (plus optional override toggle), and collapsible trade list & daily P&L preview.
  2. **Custom Prop Firm Rules Builder + Presets (`localStorage`):**
     - Stored under key `cuan_propfirm_presets_v1` (array of saved `{ id, name, rules }` objects) + `cuan_propfirm_active_v1`.
     - Editable form for all evaluation, DD (`Static` / `EOD Trailing` / `Intraday Trailing`), Daily DD basis, consistency, min/max days, and First Payout / Profit Split fields, plus `Save Preset`, `Save As New`, `Load`, and `Delete` controls.
     - Simulation controls: Iterations (`1,000` – `20,000`), Sizing Mode (`Risk %` vs `Report USD`), Risk %, Compounding toggle, Synthetic/Real MAE Stress toggle, Seed.
     - Primary buttons: **Run Simulation** and **Run Risk Sweep**.
  3. **Results & Analytics View:**
     - Live progress bar during Web Worker execution + Cancel button.
     - KPI Cards: Evaluation Pass Rate (Phase 1 / Full Funded), First Payout Rate, Median Total Days to Pass, Challenge Net EV ($ & ROI %).
     - Breach Breakdown bar/table (`Daily DD`, `Overall DD`, `Time Expired` across Evaluation & Funded).
     - Inline SVG Equity Curve Paths chart with **Phase 1 | Phase 2 | Funded** stage switcher, P10/P50/P90 bands, sample trajectories, Target line, and DD limit line.
     - Risk-% Sweep Comparison table highlighting both the highest First-Payout Rate and highest Net EV risk levels.

---

## 6. What Is Left to the Builder

- Exact Tailwind CSS layout grid, responsive breakpoints, and component sub-splitting inside `PropFirmSimulator.jsx`.
- Exact initial default values / optional editable starter preset templates in `localStorage`.
- Exact pagination/row limit for the MT5 Parsed Trades preview table.
- Automated unit test suite (`tests/tradeFileParser.test.js`, `tests/propFirmCore.test.js`) using Node's built-in `node --test` runner with synthetic MT5 HTML/XLSX/Deals/Positions fixtures.
