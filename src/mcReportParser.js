// mcReportParser.js — Reads Trade Monitor's two inputs: the Monte Carlo baseline
// (drift_baseline_*.json) and the HTML file saved from MT5's Reports window.

export const STEP_PERCENTILES = [10, 20, 30, 40, 50, 60, 70, 80, 90];
const DRAWDOWN_PERCENTILES = [50, 90, 95];

/** { p10: 1, p50: 2 } becomes [{ pct: 10, value: 1 }, { pct: 50, value: 2 }]. */
function toPoints(source) {
  return Object.entries(source ?? {})
    .map(([key, value]) => ({ pct: Number(/^p(\d+)$/.exec(key)?.[1]), value }))
    .filter((p) => Number.isFinite(p.pct) && Number.isFinite(p.value))
    .sort((a, b) => a.pct - b.pct);
}

const pickPoints = (step, percentiles, prefix) =>
  percentiles.map((pct) => ({ pct, value: step[`${prefix}${pct}`] }));

/** Finds "window_100_deciles" and similar, whatever the window length is. */
const windowTable = (raw, suffix) =>
  Object.entries(raw).find(([key]) => /^window_\d+_/.test(key) && key.endsWith(suffix))?.[1];

export function parseBaseline(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  const meta = raw?.metadata;
  if (!meta || !Array.isArray(raw.steps) || raw.steps.length === 0) {
    throw new Error('This JSON has no "metadata" and "steps", so it is not a Monte Carlo baseline.');
  }
  if (meta.metric_unit !== 'equity_pct') {
    throw new Error(`Only baselines in equity_pct are supported, and this one uses "${meta.metric_unit}".`);
  }

  const steps = [...raw.steps].sort((a, b) => a.trade_n - b.trade_n).map((step, i) => {
    const equity = pickPoints(step, STEP_PERCENTILES, 'p');
    const drawdown = pickPoints(step, DRAWDOWN_PERCENTILES, 'dd_p');
    if (step.trade_n !== i + 1 || ![...equity, ...drawdown].every((p) => Number.isFinite(p.value))) {
      throw new Error(`The baseline is missing values at trade ${i + 1}.`);
    }
    return { equity, drawdown };
  });

  const triggers = Object.entries(raw.governance_triggers ?? {}).map(([name, rule]) => ({
    name,
    action: typeof rule.action === 'string' ? rule.action : '',
    conditions: Object.entries(rule).flatMap(([key, limit]) => {
      const m = /^(.+)_(below|above)$/.exec(key);
      return m && Number.isFinite(limit) ? [{ metric: m[1], side: m[2], limit }] : [];
    }),
  }));

  const deciles = windowTable(raw, '_deciles');
  // Anything that isn't one strategy is compared with the whole account.
  const isPortfolio = Boolean(meta.scope) && meta.scope !== 'strategy';
  const strategy = meta.strategy_name || meta.strategy_id || (isPortfolio ? 'Portfolio' : 'Strategy');
  return {
    id: isPortfolio ? 'portfolio' : String(meta.strategy_id || strategy),
    isPortfolio,
    strategy,
    symbol: !isPortfolio && typeof meta.symbol === 'string' ? meta.symbol : '',
    steps,
    profitFactor: toPoints(deciles?.profit_factor),
    winRate: toPoints(deciles?.win_rate_pct),
    losingStreak: toPoints(windowTable(raw, '_risk_percentiles')?.max_consec_losses),
    triggers,
  };
}

/** Cuts the object literal after "window.__report =" out of the page. Never runs it. */
function extractReportJson(html) {
  const assigned = /window\.__report\s*=\s*/.exec(html);
  if (!assigned) return null;
  const start = assigned.index + assigned[0].length;
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  return null;
}

const byTime = (points) => new Map((points ?? []).map((p) => [p.x, p.y[0]]));

/**
 * MT5's Reports window saves totals per period (12 hours or a day, depending on
 * the span), not a list of trades. Each period keeps its opening balance, gross
 * profit and loss, win and loss counts, and net and trade count per symbol.
 */
export function parseMt5Dashboard(html) {
  let raw = null;
  try {
    raw = JSON.parse(extractReportJson(html));
  } catch {
    // Handled below, together with a page that has no report data.
  }
  if (!raw?.symbolMoney?.chart || !raw.symbolDeals?.chart || !raw.balance?.chart || !raw.profitMoney || !raw.profitDeals) {
    throw new Error("This isn't a report saved from MT5's Reports window as HTML.");
  }

  const balance = byTime(raw.balance.chart);
  const grossProfit = byTime(raw.profitMoney.profit);
  const grossLoss = byTime(raw.profitMoney.loss);
  const wins = byTime(raw.profitDeals.profit);
  const losses = byTime(raw.profitDeals.loss);
  const profitFactors = new Map(raw.symbolIndicators?.profit_factor ?? []);

  const running = new Map(raw.symbolMoney.chart.map(([symbol, points]) => [symbol, byTime(points)]));
  const symbols = raw.symbolDeals.chart.map(([symbol, points]) => {
    const total = points.reduce((sum, p) => sum + p.y[0], 0);
    const net = [...(running.get(symbol)?.values() ?? [])].at(-1) ?? 0;
    // MT5 leaves the profit factor empty when a symbol has no losing trades.
    return { symbol, trades: total, neverLost: profitFactors.get(symbol) === null && net > 0 };
  });

  const counts = new Map(raw.symbolDeals.chart.map(([symbol, points]) => [symbol, byTime(points)]));
  const previous = new Map();
  const periods = [];
  for (const time of [...wins.keys()].sort((a, b) => a - b)) {
    const bySymbol = {};
    for (const { symbol } of symbols) {
      const total = running.get(symbol)?.get(time);
      const trades = counts.get(symbol).get(time) ?? 0;
      const before = previous.get(symbol) ?? 0;
      if (total !== undefined) previous.set(symbol, total);
      if (trades > 0) bySymbol[symbol] = { trades, net: (total ?? before) - before };
    }
    if (Object.keys(bySymbol).length === 0) continue;
    periods.push({
      time,
      balance: balance.get(time) ?? 0,
      grossProfit: grossProfit.get(time) ?? 0,
      grossLoss: Math.abs(grossLoss.get(time) ?? 0),
      wins: wins.get(time) ?? 0,
      losses: losses.get(time) ?? 0,
      bySymbol,
    });
  }
  if (periods.length === 0) throw new Error('This MT5 report has no closed trades.');

  return {
    account: raw.account?.name ?? '',
    accountType: raw.account?.type ?? '',
    periodSeconds: raw.profitDeals.period ?? 86400,
    symbols,
    periods,
    maxLosingStreak: raw.risksIndicators?.max_consecutive_trades?.[1] ?? null,
  };
}
