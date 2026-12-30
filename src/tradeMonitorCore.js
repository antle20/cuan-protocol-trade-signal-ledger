// tradeMonitorCore.js — Places live MT5 results inside a Monte Carlo baseline.

export const MONITOR_STORAGE_KEY = 'cuan_trade_monitor_v3';

// Peter Acklam's approximation of the inverse normal CDF (relative error < 1.2e-9).
function normalQuantile(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (p > 0.5) return -normalQuantile(1 - p);
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/**
 * Percentile of `value`. The baseline says nothing beyond its outer percentiles,
 * so those come back as { percentile: 10, beyond: 'below' }.
 */
export function rankInReport(points, value) {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !(last.value > first.value)) return null;
  if (value < first.value) return { percentile: first.pct, beyond: 'below' };
  if (value > last.value) return { percentile: last.pct, beyond: 'above' };

  // Win rates and streaks repeat over several percentiles: use the middle.
  const tied = points.filter((p) => p.value === value);
  if (tied.length > 0) return { percentile: (tied[0].pct + tied.at(-1).pct) / 2, beyond: null };

  const hi = points.findIndex((p) => p.value > value);
  const [a, b] = [points[hi - 1], points[hi]];
  const t = (value - a.value) / (b.value - a.value);
  // Interpolate along a normal curve: bisect for the percentile at t between a and b.
  const target = normalQuantile(a.pct / 100) * (1 - t) + normalQuantile(b.pct / 100) * t;
  let lo = a.pct / 100;
  let up = b.pct / 100;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + up) / 2;
    if (normalQuantile(mid) < target) lo = mid;
    else up = mid;
  }
  return { percentile: lo * 100, beyond: null };
}

/** The report's name for the baseline's symbol, allowing broker suffixes (BTCUSDm). */
export function matchSymbol(report, symbol) {
  const names = report.symbols.map((s) => s.symbol);
  if (!symbol) return names.length === 1 ? names[0] : null;
  const wanted = symbol.toUpperCase();
  return (
    names.find((n) => n.toUpperCase() === wanted) ??
    names.find((n) => n.toUpperCase().startsWith(wanted)) ??
    null
  );
}

/**
 * Results per period for one symbol, or for the whole account when `symbol` is
 * null, in percent of the account balance when the period opened. The baseline
 * measures trades the same way.
 *
 * MT5 splits wins from losses for the account, not per symbol. They can still be
 * separated when this symbol, or every other symbol traded in that period, never
 * had a loss. Otherwise `split` is null.
 */
export function livePeriods(report, symbol = null) {
  const neverLost = new Set(report.symbols.filter((s) => s.neverLost).map((s) => s.symbol));
  return report.periods
    .filter((p) => symbol === null || p.bySymbol[symbol])
    .map((p) => {
      if (!(p.balance > 0)) throw new Error('The MT5 report has trades in a period without an opening balance.');
      const entries = Object.entries(p.bySymbol);
      const own = entries.filter(([name]) => symbol === null || name === symbol);
      const others = entries.filter(([name]) => symbol !== null && name !== symbol);
      const pct = (money) => (money / p.balance) * 100;
      return {
        time: p.time,
        trades: sum(own, ([, s]) => s.trades),
        pct: pct(sum(own, ([, s]) => s.net)),
        split: neverLost.has(symbol)
          ? { profit: pct(sum(own, ([, s]) => s.net)), loss: 0, wins: sum(own, ([, s]) => s.trades) }
          : others.every(([name]) => neverLost.has(name))
          ? {
              profit: pct(p.grossProfit - sum(others, ([, s]) => s.net)),
              loss: pct(p.grossLoss),
              wins: p.wins - sum(others, ([, s]) => s.trades),
            }
          : null,
      };
    });
}

const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);

function checkTriggers(triggers, live) {
  return triggers.map((trigger) => {
    const conditions = trigger.conditions.map((c) => {
      const value = live[c.metric] ?? null;
      return { ...c, value, met: value === null ? null : c.side === 'below' ? value < c.limit : value > c.limit };
    });
    return { ...trigger, conditions, metCount: conditions.filter((c) => c.met).length };
  });
}

/**
 * Live results of one symbol, or of the whole account when `symbol` is null.
 * MT5 only gives totals per period, so the window is the latest whole periods
 * that fit within `windowSize` trades.
 */
export function measureLive(report, symbol = null, windowSize = Infinity) {
  const all = livePeriods(report, symbol);
  if (all.length === 0) throw new Error(`The MT5 report has no closed ${symbol} trades.`);

  let from = all.length;
  let n = 0;
  while (from > 0 && n + all[from - 1].trades <= windowSize) n += all[--from].trades;
  if (n === 0) throw new Error(`The last period in the MT5 report has more than ${windowSize} trades.`);
  const periods = all.slice(from);

  const path = [{ trade: 0, value: 0 }];
  let peak = 0;
  let maxDrawdown = 0;
  for (const p of periods) {
    const last = path.at(-1);
    const value = last.value + p.pct;
    path.push({ trade: last.trade + p.trades, value });
    peak = Math.max(peak, value);
    maxDrawdown = Math.max(maxDrawdown, peak - value);
  }

  const separable = periods.every((p) => p.split);
  const loss = separable ? sum(periods, (p) => p.split.loss) : null;
  return {
    n,
    totalTrades: sum(all, (p) => p.trades),
    startTime: periods[0].time,
    endTime: periods.at(-1).time,
    path,
    net: path.at(-1).value,
    maxDrawdown,
    winRate: separable ? (sum(periods, (p) => p.split.wins) / n) * 100 : null,
    profitFactor: separable ? (loss > 0 ? sum(periods, (p) => p.split.profit) / loss : Infinity) : null,
    // MT5 counts the streak across the whole account.
    losingStreak: symbol === null || report.symbols.length === 1 ? report.maxLosingStreak : null,
  };
}

/** Ranks live results against a baseline at the same trade count. */
export function compareWithBaseline(baseline, report, symbol) {
  const windowSize = baseline.steps.length;
  const live = measureLive(report, symbol, windowSize);
  const { n, net, winRate, profitFactor } = live;

  // Win rate and profit factor are only given for a full window. Fewer trades
  // spread wider, by the square root, so their distance to the median shrinks.
  const root = Math.sqrt(n / windowSize);
  const median = (points) => points.find((p) => p.pct === 50)?.value;
  const step = baseline.steps[n - 1];

  const row = (key, title, format, points, actual, lookup = actual) => ({
    key,
    title,
    format,
    actual,
    points,
    rank: actual === null || points.length === 0 ? null : rankInReport(points, lookup),
  });
  const pfMedian = median(baseline.profitFactor);
  const wrMedian = median(baseline.winRate);

  const rows = [
    row('net', 'Net result', 'signedPct', step.equity, net),
    row('win_rate', 'Win rate', 'pct', baseline.winRate, winRate, wrMedian + (winRate - wrMedian) * root),
    row('profit_factor', 'Profit factor', 'number', baseline.profitFactor, profitFactor,
      profitFactor > 0 ? pfMedian * (profitFactor / pfMedian) ** root : profitFactor),
    row('max_dd', 'Max drawdown', 'pct', step.drawdown, live.maxDrawdown),
    row('losing_streak', 'Longest losing streak', 'count', baseline.losingStreak, live.losingStreak),
  ].filter((r) => r.points.length > 0);

  return {
    ...live,
    windowSize,
    rows,
    headline: rows[0],
    triggers: checkTriggers(baseline.triggers, {
      cum_equity_pct: net,
      max_dd_pct: live.maxDrawdown,
      profit_factor: profitFactor,
      expectancy_pct: net / n,
    }),
  };
}

/** Adds a baseline, replacing an earlier upload of the same strategy. */
export function addBaseline(baselines, added) {
  const rest = baselines.filter((b) => b.id !== added.id);
  // The whole account always comes last.
  return [...rest, added].sort((a, b) => a.isPortfolio - b.isPortfolio);
}

/**
 * One entry per strategy baseline, plus the whole account. The account entry is
 * measured without percentiles until a portfolio baseline is uploaded.
 * `chosenSymbols` holds the user's own symbol picks by baseline id.
 */
export function buildPortfolio(baselines, report, chosenSymbols = {}) {
  const attempt = (entry, run) => {
    try {
      return { ...entry, ...run() };
    } catch (err) {
      return { ...entry, problem: err.message };
    }
  };

  const strategies = baselines.filter((b) => !b.isPortfolio).map((baseline) => {
    const symbol = chosenSymbols[baseline.id] || matchSymbol(report, baseline.symbol);
    const entry = { id: baseline.id, title: baseline.strategy, baseline, symbol };
    if (!symbol) {
      return { ...entry, problem: `This MT5 report has no ${baseline.symbol || 'matching'} trades. Pick the symbol to compare.` };
    }
    return attempt(entry, () => {
      const result = compareWithBaseline(baseline, report, symbol);
      return { live: result, result };
    });
  });
  for (const entry of strategies) {
    entry.sharedWith = strategies.filter((s) => s !== entry && s.symbol && s.symbol === entry.symbol).map((s) => s.title);
  }

  const portfolio = baselines.find((b) => b.isPortfolio) ?? null;
  const account = attempt({ id: 'portfolio', title: 'Whole account', baseline: portfolio, symbol: null, sharedWith: [] }, () => {
    if (!portfolio) return { live: measureLive(report) };
    const result = compareWithBaseline(portfolio, report, null);
    return { live: result, result };
  });

  const covered = new Set(strategies.map((s) => s.symbol));
  return {
    entries: [...strategies, account],
    uncovered: report.symbols.map((s) => s.symbol).filter((name) => !covered.has(name)),
  };
}

export function loadMonitorState(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(MONITOR_STORAGE_KEY));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Returns false when the browser refused to store it (quota or privacy mode). */
export function saveMonitorState(storage, state) {
  try {
    storage.setItem(MONITOR_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
