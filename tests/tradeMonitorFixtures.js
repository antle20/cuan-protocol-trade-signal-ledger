// Small made-up inputs in the same shape as the real baseline and MT5 report.

export function makeBaselineJson() {
  const pcts = [10, 20, 30, 40, 50, 60, 70, 80, 90];
  return {
    metadata: { strategy_name: 'Test EA', symbol: 'BTCUSD', magic_number: 1, metric_unit: 'equity_pct', window_size: 10 },
    window_100_deciles: {
      profit_factor: { p10: 0.8, p50: 1.6, p90: 3.2 },
      win_rate_pct: { p10: 60, p50: 70, p90: 80 },
    },
    window_100_risk_percentiles: { max_consec_losses: { p50: 2, p90: 3, p95: 4 } },
    governance_triggers: {
      warning_zone: { cum_equity_pct_below: -1, max_dd_pct_above: 3, action: 'Check it.' },
      hard_kill_switch: { max_dd_pct_above: 20, expectancy_pct_below: 0, action: 'Stop.' },
    },
    steps: Array.from({ length: 10 }, (_, i) => ({
      trade_n: i + 1,
      ...Object.fromEntries(pcts.map((p) => [`p${p}`, (i + 1) * 0.1 + (p - 50) / 10])),
      dd_p50: 1,
      dd_p90: 3,
      dd_p95: 5,
    })),
  };
}

const chart = (values) => values.map((v, i) => ({ x: 1000 * (i + 1), y: Array.isArray(v) ? v : [v] }));

// Period 2 holds two BTCUSD trades (+20, -50) and one USDJPY win (+50).
export function makeReportHtml(change = (data) => data) {
  const data = {
    account: { name: 'Test "A" {demo}', type: 'demo' },
    balance: { chart: chart([[1000, 1000], [1000, 1000], [1020, 1020], [1040, 1040]]) },
    profitMoney: { profit: chart([0, 20, 70, 40]), loss: chart([0, 0, -50, 0]) },
    profitDeals: { period: 86400, profit: chart([0, 2, 2, 3]), loss: chart([0, 0, 1, 0]) },
    symbolMoney: { chart: [['BTCUSD', chart([0, 20, -10, 30])], ['USDJPY', chart([0, 0, 50, 50])]] },
    symbolDeals: { chart: [['BTCUSD', chart([0, 2, 2, 3])], ['USDJPY', chart([0, 0, 1, 0])]] },
    symbolIndicators: { profit_factor: [['BTCUSD', 1.6], ['USDJPY', null]] },
    risksIndicators: { max_consecutive_trades: [5, 1] },
  };
  return `<html><script>window.__report = ${JSON.stringify(change(data))};</script><script>function a(){}</script></html>`;
}
