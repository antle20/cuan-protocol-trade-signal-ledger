import React, { useEffect, useMemo, useRef, useState } from 'react';
import { parseBaseline, parseMt5Dashboard } from './mcReportParser.js';
import { addBaseline, buildPortfolio, loadMonitorState, saveMonitorState } from './tradeMonitorCore.js';

const CARD = 'bg-[#14161a] border border-[#23262e] rounded-lg shadow-2xl p-6';
const LABEL = 'block text-[10px] font-semibold text-gray-400 uppercase tracking-wider mb-1';

const FORMAT = {
  signedPct: (v) => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(2)}%`,
  pct: (v) => `${v.toFixed(1)}%`,
  number: (v) => (Number.isFinite(v) ? v.toFixed(2) : 'No losses'),
  count: (v) => String(Math.round(v)),
};
const fmt = (row, value) => (value === null || value === undefined ? '—' : FORMAT[row.format](value));
const fmtDay = (seconds) =>
  new Date(seconds * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const fmtRank = (rank) =>
  rank.beyond === 'below'
    ? `Below P${rank.percentile}`
    : rank.beyond === 'above'
      ? `Above P${rank.percentile}`
      : `P${Math.round(rank.percentile)}`;

// In these rows a high percentile is the bad end, as in the baseline itself.
const HIGH_IS_BAD = new Set(['max_dd', 'losing_streak']);

function rankTone(key, rank) {
  const highIsBad = HIGH_IS_BAD.has(key);
  if (rank.beyond) {
    return (rank.beyond === 'above') === highIsBad ? 'text-red-400' : 'text-green-400';
  }
  const fromBadEnd = highIsBad ? 100 - rank.percentile : rank.percentile;
  return fromBadEnd < 25 ? 'text-[#f3a910]' : 'text-green-400';
}

function verdict(rank) {
  if (rank.beyond === 'below') return `Worse than at least ${100 - rank.percentile}% of simulated runs`;
  if (rank.beyond === 'above') return `Better than at least ${rank.percentile}% of simulated runs`;
  if (rank.percentile < 25) return 'On the low side of what the simulation expects';
  if (rank.percentile <= 75) return 'In line with the simulation';
  return 'On the high side of what the simulation expects';
}

const TRIGGER_NAMES = {
  warning_zone: 'Warning zone',
  de_risk_trigger: 'De-risk trigger',
  hard_kill_switch: 'Hard kill switch',
};
const CONDITIONS = {
  cum_equity_pct: ['Net result', 'signedPct'],
  max_dd_pct: ['Max drawdown', 'signedPct'],
  profit_factor: ['Profit factor', 'number'],
  expectancy_pct: ['Average per trade', 'signedPct'],
};
const fmtCondition = (metric, value) => {
  const text = FORMAT[CONDITIONS[metric]?.[1] ?? 'number'](value);
  return metric === 'max_dd_pct' ? text.replace('+', '') : metric === 'expectancy_pct' ? `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(3)}%` : text;
};

const UploadBox = ({ title, hint, accept, action, busy, error, multiple = false, onFiles, children }) => {
  const inputRef = useRef(null);
  const [isDragging, setIsDragging] = useState(false);
  return (
    <div
      onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        onFiles([...e.dataTransfer.files]);
      }}
      className={`border border-dashed rounded-lg p-5 transition-colors ${isDragging ? 'border-[#f3a910] bg-[#f3a910]/5' : 'border-[#2a2d36] bg-[#0d0f12]/50'}`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-xs font-bold tracking-wider text-white uppercase">{title}</h3>
          <p className="text-xs mt-1 text-gray-500">{hint}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => inputRef.current?.click()}
          className="shrink-0 bg-[#f3a910] hover:bg-[#d9930b] disabled:opacity-50 text-black px-3 py-2 rounded text-xs font-bold"
        >
          {busy ? 'Reading…' : action}
        </button>
      </div>
      {children}
      {error && <p role="alert" className="text-xs text-red-400 mt-3">{error}</p>}
      <input
        ref={inputRef}
        type="file"
        multiple={multiple}
        accept={accept}
        aria-label={title}
        className="hidden"
        onChange={(e) => {
          onFiles([...e.target.files]);
          e.target.value = '';
        }}
      />
    </div>
  );
};

const RangeChart = ({ steps, path }) => {
  const W = 900, H = 320, L = 60, R = 44, T = 16, B = 32;
  const series = (pct) => [0, ...steps.map((s) => s.equity.find((p) => p.pct === pct).value)];
  const [p10, p20, p50, p80, p90] = [10, 20, 50, 80, 90].map(series);
  const all = [...p10, ...p90, ...path.map((p) => p.value)];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const x = (k) => L + (k / steps.length) * (W - L - R);
  const y = (v) => T + (1 - (v - min) / (max - min)) * (H - T - B);
  const points = (values) => values.map((v, k) => `${x(k).toFixed(1)},${y(v).toFixed(1)}`);
  const line = (values) => `M${points(values).join('L')}`;
  const area = (lo, hi) => `M${[...points(hi), ...points(lo).reverse()].join('L')}Z`;
  const last = path.at(-1);
  const tick = [1, 2, 5, 10, 20, 50].find((t) => (max - min) / t <= 7) ?? 100;
  const ticks = [];
  for (let v = Math.ceil(min / tick) * tick; v <= max; v += tick) ticks.push(v);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img"
      aria-label="Live running result against the simulated range, by trade number">
      {ticks.map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={v === 0 ? '#4b5563' : '#1f232b'} />
          <text x={L - 8} y={y(v) + 3} textAnchor="end" fill="#9ca3af" fontSize="10" fontFamily="monospace">{v}%</text>
        </g>
      ))}
      <path d={area(p10, p90)} fill="#f3a910" fillOpacity="0.12" />
      <path d={area(p20, p80)} fill="#f3a910" fillOpacity="0.18" />
      <path d={line(p50)} fill="none" stroke="#f3a910" strokeWidth="1.5" strokeDasharray="5 4" />
      {[['P90', p90], ['P50', p50], ['P10', p10]].map(([label, values]) => (
        <text key={label} x={W - R + 6} y={y(values.at(-1)) + 3} fill="#9ca3af" fontSize="10">{label}</text>
      ))}
      <path d={`M${path.map((p) => `${x(p.trade).toFixed(1)},${y(p.value).toFixed(1)}`).join('L')}`}
        fill="none" stroke="#38bdf8" strokeWidth="2.5" />
      <circle cx={x(last.trade)} cy={y(last.value)} r="4" fill="#38bdf8" />
      {[0, 25, 50, 75, 100].map((t) => (
        <text key={t} x={x((t / 100) * steps.length)} y={H - 10} textAnchor="middle" fill="#9ca3af" fontSize="10">
          {t === 0 ? 'Start' : `Trade ${Math.round((t / 100) * steps.length)}`}
        </text>
      ))}
    </svg>
  );
};

const rowOf = (entry, key) => entry.result?.rows.find((r) => r.key === key);

// Live value with its percentile underneath, for the overview table.
const OverviewCell = ({ row, value, format }) => (
  <td className="px-3 py-2.5 whitespace-nowrap">
    <div className="text-white">{value === null || value === undefined ? '—' : FORMAT[format](value)}</div>
    {row?.rank && <div className={`font-bold ${rankTone(row.key, row.rank)}`}>{fmtRank(row.rank)}</div>}
  </td>
);

const Overview = ({ entries, selectedId, onSelect }) => (
  <div className="overflow-x-auto">
    <table className="w-full text-xs font-mono">
      <thead>
        <tr className="text-gray-400 text-right border-b border-[#23262e]">
          <th className="text-left py-2 font-semibold">Strategy</th>
          <th className="py-2 px-3 font-semibold">Trades</th>
          <th className="py-2 px-3 font-semibold">Net result</th>
          <th className="py-2 px-3 font-semibold">Win rate</th>
          <th className="py-2 px-3 font-semibold">Profit factor</th>
          <th className="py-2 px-3 font-semibold">Max drawdown</th>
          <th className="py-2 pl-3 font-semibold">Limits crossed</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry) => {
          const { live, result } = entry;
          const limits = result?.triggers.flatMap((t) => t.conditions) ?? [];
          return (
            <tr key={entry.id} className={`text-right align-top border-b border-[#1c1e24] ${entry.id === selectedId ? 'bg-[#1c1e24]' : ''}`}>
              <td className="text-left py-2.5 pl-2">
                <button
                  type="button"
                  onClick={() => onSelect(entry.id)}
                  aria-pressed={entry.id === selectedId}
                  className="text-left text-gray-200 hover:text-[#f3a910] font-bold"
                >
                  {entry.title}
                </button>
                <div className="text-gray-500">{entry.id === 'portfolio' ? 'All symbols' : entry.symbol ?? 'No symbol'}</div>
              </td>
              {live ? (
                <>
                  <td className="px-3 py-2.5 text-white">{live.n}{live.n < live.totalTrades && <div className="text-gray-500">of {live.totalTrades}</div>}</td>
                  <OverviewCell row={rowOf(entry, 'net')} value={live.net} format="signedPct" />
                  <OverviewCell row={rowOf(entry, 'win_rate')} value={live.winRate} format="pct" />
                  <OverviewCell row={rowOf(entry, 'profit_factor')} value={live.profitFactor} format="number" />
                  <OverviewCell row={rowOf(entry, 'max_dd')} value={live.maxDrawdown} format="pct" />
                  <td className="pl-3 pr-2 py-2.5 text-white">
                    {limits.length > 0 ? `${limits.filter((c) => c.met).length} of ${limits.length}` : '—'}
                  </td>
                </>
              ) : (
                <td colSpan={6} className="pl-3 pr-2 py-2.5 text-[#f3a910] font-sans">{entry.problem}</td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

const Details = ({ entry, report }) => {
  const { result, baseline } = entry;
  const isAccount = entry.id === 'portfolio';
  const hasOtherSymbols = report.symbols.length > 1;
  const name = isAccount ? 'Whole account' : `${entry.title}, ${entry.symbol}`;

  return (
    <>
      <div className={CARD}>
        <div className="mb-5">
          <p className={LABEL}>
            {name}: net result, {result.n < result.totalTrades ? `latest ${result.n} of ${result.totalTrades}` : `all ${result.n}`} trades
          </p>
          <p className={`text-4xl font-bold font-mono ${rankTone('net', result.headline.rank)}`}>{fmtRank(result.headline.rank)}</p>
          <p className="text-sm text-gray-300 mt-1">{verdict(result.headline.rank)}</p>
          <p className="text-xs text-gray-500 mt-1">{fmtDay(result.startTime)} to {fmtDay(result.endTime)}</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs font-mono">
            <thead>
              <tr className="text-gray-400 text-right border-b border-[#23262e]">
                <th className="text-left py-2 font-semibold">Metric</th>
                <th className="py-2 px-3 font-semibold">Live</th>
                <th className="py-2 px-3 font-semibold">P10</th>
                <th className="py-2 px-3 font-semibold">P50</th>
                <th className="py-2 px-3 font-semibold">P90</th>
                <th className="py-2 pl-3 font-semibold">Percentile</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.key} className="text-right border-b border-[#1c1e24]">
                  <td className="text-left py-2.5 text-gray-200">
                    {row.title}
                    {HIGH_IS_BAD.has(row.key) && <span className="text-gray-500"> (higher is worse)</span>}
                  </td>
                  <td className="px-3 text-white">{fmt(row, row.actual)}</td>
                  {[10, 50, 90].map((pct) => (
                    <td key={pct} className="px-3 text-gray-400">{fmt(row, row.points.find((p) => p.pct === pct)?.value)}</td>
                  ))}
                  <td className={`pl-3 font-bold ${row.rank ? rankTone(row.key, row.rank) : 'text-gray-500'}`}>
                    {row.rank ? fmtRank(row.rank) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="text-[11px] text-gray-500 mt-4 space-y-1">
          <p>Results are in percent of the account balance. Net result and drawdown are compared with simulated runs of the same {result.n} trades.</p>
          <p>MT5 saves totals per {report.periodSeconds === 86400 ? 'day' : `${report.periodSeconds / 3600} hours`}, not single trades, so the real drawdown may be deeper than shown.</p>
          {result.losingStreak === null && <p>MT5 reports the losing streak for the whole account, so it isn&apos;t shown for one symbol.</p>}
          {result.losingStreak !== null && result.n < result.totalTrades && <p>The losing streak covers all {result.totalTrades} trades in the report.</p>}
          {result.winRate === null && (
            <p>Win rate and profit factor can&apos;t be separated by symbol here, because another symbol also had losses.</p>
          )}
          {!isAccount && <p>The report has no magic numbers, so every {entry.symbol} trade on this account is included, whichever strategy made it.</p>}
          {isAccount && hasOtherSymbols && <p>Every trade in the report is included, so this only fits a simulation of the same strategies.</p>}
        </div>
      </div>

      <div className={CARD}>
        <h3 className="text-xs font-bold tracking-wider text-white uppercase mb-1">{name}: running result against the expected range</h3>
        <div className="flex flex-wrap gap-4 text-[11px] text-gray-400 mb-3">
          <span><i className="inline-block w-4 h-0.5 bg-[#38bdf8] align-middle mr-1.5" />Live</span>
          <span><i className="inline-block w-4 border-t border-dashed border-[#f3a910] align-middle mr-1.5" />P50</span>
          <span><i className="inline-block w-4 h-2 bg-[#f3a910]/40 align-middle mr-1.5" />P20 to P80</span>
          <span><i className="inline-block w-4 h-2 bg-[#f3a910]/15 align-middle mr-1.5" />P10 to P90</span>
        </div>
        <RangeChart steps={baseline.steps} path={result.path} />
      </div>

      {result.triggers.length > 0 && (
        <div className={CARD}>
          <h3 className="text-xs font-bold tracking-wider text-white uppercase">{name}: governance limits</h3>
          <p className="text-[11px] text-gray-500 mt-1 mb-4">
            Limits from the baseline, set for {result.windowSize} trades.{result.n < result.windowSize && ` This compares ${result.n}.`}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {result.triggers.map((trigger) => (
              <div key={trigger.name} className="bg-[#0d0f12] border border-[#23262e] rounded-lg p-4">
                <h4 className="text-xs font-bold text-white">{TRIGGER_NAMES[trigger.name] ?? trigger.name.replaceAll('_', ' ')}</h4>
                <p className={`text-xs mt-0.5 ${trigger.metCount === 0 ? 'text-green-400' : trigger.metCount === trigger.conditions.length ? 'text-red-400' : 'text-[#f3a910]'}`}>
                  {trigger.metCount} of {trigger.conditions.length} limits crossed
                </p>
                <ul className="mt-3 space-y-2 text-[11px]">
                  {trigger.conditions.map((c) => (
                    <li key={`${c.metric}-${c.side}`} className={c.met ? 'text-gray-200' : 'text-gray-500'}>
                      {c.met ? '✕' : c.met === null ? '?' : '✓'} {CONDITIONS[c.metric]?.[0] ?? c.metric.replaceAll('_', ' ')}{' '}
                      <span className="font-mono">{c.value === null ? 'unknown' : fmtCondition(c.metric, c.value)}</span>
                      <span className="text-gray-500"> (limit: {c.side} <span className="font-mono">{fmtCondition(c.metric, c.limit)}</span>)</span>
                    </li>
                  ))}
                </ul>
                {trigger.action && <p className="text-[11px] text-gray-400 mt-3 pt-3 border-t border-[#23262e]">{trigger.action}</p>}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
};

const TradeMonitor = () => {
  const [saved] = useState(() => loadMonitorState(window.localStorage));
  const [baselines, setBaselines] = useState(saved.baselines ?? []);
  const [report, setReport] = useState(saved.report ?? null);
  const [chosenSymbols, setChosenSymbols] = useState(saved.chosenSymbols ?? {});
  const [selectedId, setSelectedId] = useState(null);
  const [busy, setBusy] = useState(null);
  const [errors, setErrors] = useState({});
  const [notSaved, setNotSaved] = useState(false);

  useEffect(() => {
    setNotSaved(!saveMonitorState(window.localStorage, { baselines, report, chosenSymbols }));
  }, [baselines, report, chosenSymbols]);

  const readFiles = async (kind, files, parse, store) => {
    if (files.length === 0) return;
    setBusy(kind);
    const problems = [];
    for (const file of files) {
      try {
        store({ fileName: file.name, ...parse(await file.text()) });
      } catch (err) {
        console.error(err);
        problems.push(`${file.name}: ${err.message || 'could not be read.'}`);
      }
    }
    setErrors((prev) => ({ ...prev, [kind]: problems.join(' ') }));
    setBusy(null);
  };

  const portfolio = useMemo(
    () => (report && baselines.length > 0 ? buildPortfolio(baselines, report, chosenSymbols) : null),
    [baselines, report, chosenSymbols]
  );
  const entries = portfolio?.entries ?? [];
  const selected =
    entries.find((e) => e.id === selectedId) ??
    (entries.at(-1)?.result ? entries.at(-1) : entries.find((e) => e.result) ?? entries[0]);
  const hasPortfolioBaseline = baselines.some((b) => b.isPortfolio);
  const shared = entries.filter((e) => e.sharedWith.length > 0);

  return (
    <div className="space-y-6">
      <div className={CARD}>
        <div className="mb-5 pb-3 border-b border-[#23262e]">
          <h2 className="text-sm font-bold tracking-wider text-white uppercase">Trade Monitor</h2>
          <p className="text-xs text-gray-500 mt-0.5">See which percentile of their Monte Carlo baselines your live strategies are at.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <UploadBox
            title="Monte Carlo baselines"
            hint="One JSON per strategy, plus one for the whole portfolio if you have it"
            accept=".json"
            action={baselines.length > 0 ? 'Add' : 'Upload'}
            multiple
            busy={busy === 'baseline'}
            error={errors.baseline}
            onFiles={(files) =>
              readFiles('baseline', files, parseBaseline, (added) => setBaselines((prev) => addBaseline(prev, added)))
            }
          >
            {baselines.length > 0 && (
              <ul className="mt-4 space-y-3">
                {baselines.map((b) => {
                  const symbol = entries.find((e) => e.id === b.id)?.symbol ?? '';
                  return (
                    <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <p className="text-gray-200">{b.strategy}{b.isPortfolio && ' (whole account)'}</p>
                        <p className="text-[11px] text-gray-500 font-mono break-all">{b.fileName}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        {!b.isPortfolio && report && (
                          <select
                            aria-label={`Symbol for ${b.strategy}`}
                            value={symbol}
                            onChange={(e) => setChosenSymbols((prev) => ({ ...prev, [b.id]: e.target.value }))}
                            className="bg-[#0d0f12] border border-[#23262e] rounded px-2 py-1 text-xs text-white font-mono focus:outline-none focus:border-[#f3a910]"
                          >
                            {!symbol && <option value="">Choose a symbol</option>}
                            {report.symbols.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol}</option>)}
                          </select>
                        )}
                        <button
                          type="button"
                          aria-label={`Remove ${b.strategy}`}
                          onClick={() => {
                            setBaselines((prev) => prev.filter((other) => other.id !== b.id));
                            setChosenSymbols(({ [b.id]: _removed, ...rest }) => rest);
                          }}
                          className="text-gray-400 hover:text-red-400 px-2 py-1"
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </UploadBox>
          <UploadBox
            title="MT5 trade report"
            hint="HTML file saved from MT5's Reports window"
            accept=".html,.htm"
            action={report ? 'Replace' : 'Upload'}
            busy={busy === 'report'}
            error={errors.report}
            onFiles={(files) =>
              readFiles('report', files.slice(0, 1), parseMt5Dashboard, (added) => {
                setReport(added);
                setChosenSymbols({});
              })
            }
          >
            {report && (
              <div className="mt-4 text-xs">
                <p className="text-gray-200">{report.account}{report.accountType && ` (${report.accountType})`}</p>
                <p className="text-[11px] text-gray-500 font-mono break-all">{report.fileName}</p>
                <p className="text-[11px] text-gray-500 mt-1">{report.symbols.map((s) => `${s.trades} ${s.symbol}`).join(', ')} trades</p>
              </div>
            )}
          </UploadBox>
        </div>
        {notSaved && (
          <p className="text-xs text-[#f3a910] mt-4">This browser couldn&apos;t save the files, so you will need to upload them again next time.</p>
        )}
      </div>

      {portfolio && (
        <div className={CARD}>
          <h3 className="text-xs font-bold tracking-wider text-white uppercase mb-3">Portfolio</h3>
          <Overview entries={entries} selectedId={selected.id} onSelect={setSelectedId} />
          <div className="text-xs mt-4 space-y-1 text-gray-400">
            {!hasPortfolioBaseline && <p>To rank the whole account, add a portfolio baseline: a JSON whose metadata scope is &quot;portfolio&quot;.</p>}
            {portfolio.uncovered.length > 0 && <p>No strategy baseline for {portfolio.uncovered.join(', ')}.</p>}
            {shared.length > 0 && (
              <p className="text-[#f3a910]">
                {shared.map((e) => e.title).join(' and ')} use the same symbol. MT5&apos;s report can&apos;t tell their trades apart, so each is compared with all of them.
              </p>
            )}
            {entries.filter((e) => e.baseline?.symbol && e.symbol && !e.symbol.toUpperCase().startsWith(e.baseline.symbol.toUpperCase())).map((e) => (
              <p key={e.id} className="text-[#f3a910]">
                The {e.title} baseline was simulated from {e.baseline.symbol} trades, so its percentiles don&apos;t describe {e.symbol}.
              </p>
            ))}
          </div>
        </div>
      )}

      {selected?.result && <Details entry={selected} report={report} />}
    </div>
  );
};

export default TradeMonitor;
