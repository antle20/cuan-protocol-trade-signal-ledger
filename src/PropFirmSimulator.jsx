import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  parseTradeFile,
  buildDatasetFromSupabase,
  buildTradeDataset,
  recomputeDatasetWith1R,
} from './tradeFileParser.js';
import { DEFAULT_PROP_FIRM_RULES } from './propFirmCore.js';
import PropFirmInlineWorker from './propFirmWorker.js?worker&inline';
import { handleWorkerMessage } from './propFirmWorker.js';
import { createPropFirmRunner } from './propFirmWorkerClient.js';
import {
  loadPropFirmPresets,
  savePropFirmPreset,
  deletePropFirmPreset,
  loadActiveRules,
  saveActiveRules,
  normalizePropFirmRules,
} from './propFirmPresets.js';

const DEMO_R_SEQUENCE = [
  1.8, -1.0, 2.2, -1.0, -1.0, 3.1, 1.4, -1.0, 2.5, -1.0,
  1.9, -1.0, 2.8, 1.1, -1.0, -1.0, 3.4, -1.0, 1.6, 2.0,
  -1.0, 2.7, -1.0, -1.0, 1.5, 3.0, -1.0, 2.1, -1.0, 1.3,
  -1.0, 2.4, -1.0, 3.6, -1.0, 1.2, -1.0, 2.3, 1.7, -1.0,
  -1.0, 2.9, -1.0, 1.8, -1.0, 2.6, 1.1, -1.0, 2.0, -1.0,
];

function createDemoDataset() {
  const startUtcMs = Date.UTC(2025, 0, 2, 8, 0, 0);
  const trades = DEMO_R_SEQUENCE.map((r, idx) => {
    // Spread across active days (2-3 trades per trading day, skipping weekends)
    const tradingDayIndex = Math.floor(idx / 2.2);
    const weekOffset = Math.floor(tradingDayIndex / 5) * 2;
    const dayOffset = tradingDayIndex + weekOffset;
    const hourOffset = (idx % 3) * 3;
    const date = new Date(startUtcMs + dayOffset * 86400000 + hourOffset * 3600000);
    const profit = Math.round(r * 500 * 100) / 100;
    return {
      index: idx + 1,
      date,
      openDate: date,
      closeDate: date,
      hasTime: true,
      symbol: idx % 2 === 0 ? 'XAUUSD' : 'EURUSD',
      side: idx % 3 === 0 ? 'sell' : 'buy',
      volume: 1.0,
      profit,
      r,
      mae: r < 0 ? -500 : -Math.round((0.25 + (idx % 4) * 0.12) * 500),
    };
  });

  return buildTradeDataset(trades, 'Demo MT5 Strategy (50 Trades)', 'ALL', {
    accountMeta: {
      name: 'Demo Quant EA (UTC+0)',
      currency: 'USD',
      initialDeposit: 100000,
    },
    detectedRisk: {
      mode: 'USD',
      value: 500,
      label: '$500',
    },
  });
}

function fmtMoney(v, showSign = false) {
  const num = Number(v);
  if (!Number.isFinite(num)) return '—';
  const sign = num < 0 ? '−' : showSign && num > 0 ? '+' : '';
  return `${sign}$${Math.round(Math.abs(num)).toLocaleString('en-US')}`;
}

function fmtMoneyDecimals(v, showSign = false) {
  const num = Number(v);
  if (!Number.isFinite(num)) return '—';
  const sign = num < 0 ? '−' : showSign && num > 0 ? '+' : '';
  return `${sign}$${Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtK(v) {
  const num = Number(v);
  if (!Number.isFinite(num)) return '—';
  const abs = Math.abs(num);
  const sign = num < 0 ? '−$' : '$';
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return `${sign}${Math.round(abs)}`;
}

function fmtPct(v, decimals = 1) {
  const num = Number(v);
  if (!Number.isFinite(num)) return '—';
  return `${num.toFixed(decimals)}%`;
}

function fmtUtcTimestamp(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function parseSweepLevels(text) {
  const parts = String(text || '')
    .split(/[,\s]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= 25);
  const unique = Array.from(new Set(parts)).sort((a, b) => a - b);
  return unique.length > 0 ? unique : [0.25, 0.5, 0.75, 1.0, 1.5, 2.0];
}

function inferDefaultOneRUsd(ds) {
  if (!ds) return 500;
  if (ds.detectedRisk?.mode === 'USD' && Number.isFinite(ds.detectedRisk.value) && ds.detectedRisk.value > 0) {
    return ds.detectedRisk.value;
  }
  const trades = ds.trades || [];
  if (ds.detectedRisk?.mode === 'PIPS') {
    const ratios = trades
      .filter(
        (t) =>
          Number.isFinite(t?.r) &&
          Math.abs(t.r) > 1e-6 &&
          Number.isFinite(t?.profit) &&
          Math.abs(t.profit) > 1e-6
      )
      .map((t) => Math.abs(t.profit / t.r))
      .sort((a, b) => a - b);
    if (ratios.length > 0) {
      return Math.max(0.01, Math.round(ratios[Math.floor(ratios.length / 2)] * 100) / 100);
    }
  }
  const losses = trades
    .filter((t) => Number.isFinite(t?.profit) && t.profit < 0)
    .map((t) => Math.abs(t.profit))
    .sort((a, b) => a - b);
  if (losses.length > 0) {
    return Math.max(0.01, Math.round(losses[Math.floor(losses.length / 2)] * 100) / 100);
  }
  return 100;
}

function buildWorkerInput(ds) {
  const sanitizeTrade = (t) => ({
    index: t.index,
    date: t.date,
    hasTime: t.hasTime,
    profit: t.profit,
    r: t.r,
    mae: t.mae ?? null,
    symbol: t.symbol,
  });

  const flatTrades = (ds.trades || []).map(sanitizeTrade);
  const calendarDayBlocks = (ds.calendarDayBlocks || []).map((block) => ({
    dateKey: block.dateKey,
    tradeCount: block.tradeCount,
    netProfitUsd: block.netProfitUsd,
    netR: block.netR,
    isTradingDay: block.isTradingDay,
    trades: (block.trades || []).map(sanitizeTrade),
  }));

  return {
    calendarDayBlocks,
    flatTrades,
    hasTimestamps: Boolean(ds.hasTimestamps),
    hasMae: Boolean(ds.hasMae),
    detectedRisk: ds.detectedRisk ?? null,
  };
}

const INPUT_CLASS =
  'w-full bg-[#0d0f12] border border-[#23262e] rounded px-3 py-2 text-xs text-white focus:outline-none focus:border-[#f3a910] transition-colors font-mono';
const LABEL_CLASS = 'block text-[10px] font-semibold text-gray-400 uppercase tracking-wider mb-1';

const PropFirmSimulator = ({ supabaseTrades = [] }) => {
  const [dataset, setDataset] = useState(null);
  const [oneRInput, setOneRInput] = useState('500');
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Data inspector collapsible state
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState('trades'); // 'trades' | 'blocks'
  const [inspectorPage, setInspectorPage] = useState(0);

  // Rules & Presets state
  const [presets, setPresets] = useState(() => loadPropFirmPresets());
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [rules, setRules] = useState(() => loadActiveRules());
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsName, setSaveAsName] = useState('');
  const [presetNotice, setPresetNotice] = useState('');

  // Simulation Config state
  const [simConfig, setSimConfig] = useState({
    iterations: 5000,
    sizingMode: 'risk_pct',
    riskPct: 1.0,
    compoundRisk: false,
    lotMultiplier: 1.0,
    avgTradesPerDayFallback: 2,
    forceManualTradesPerDay: false,
    useMaeStress: false,
    syntheticMaeR: 0.35,
    seed: 20261201,
    sweepLevelsText: '0.25, 0.5, 0.75, 1.0, 1.5, 2.0',
  });

  // Runner & Results state
  const runnerRef = useRef(null);
  const fileInputRef = useRef(null);
  const noticeTimerRef = useRef(null);
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState({ completed: 0, total: 0, stage: '' });
  const [simResult, setSimResult] = useState(null);
  const [sweepResult, setSweepResult] = useState(null);
  const [chartStage, setChartStage] = useState('phase1'); // 'phase1' | 'phase2' | 'funded'

  useEffect(() => {
    const runner = createPropFirmRunner(() => new PropFirmInlineWorker(), {
      fallbackExecute: handleWorkerMessage,
    });
    runnerRef.current = runner;
    return () => {
      runner.dispose();
      runnerRef.current = null;
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, []);

  // Persist active draft rules to localStorage
  useEffect(() => {
    saveActiveRules(undefined, rules);
  }, [rules]);

  // Keep chartStage valid if user switches between 1-step and 2-step
  useEffect(() => {
    if (chartStage === 'phase2' && !simResult?.stages?.phase2) {
      setChartStage('phase1');
    }
  }, [chartStage, simResult]);

  const applyNewDataset = (ds) => {
    setDataset(ds);
    setOneRInput(String(inferDefaultOneRUsd(ds)));
    setInspectorPage(0);
    setSimResult(null);
    setSweepResult(null);
    setErrorMsg('');
    if (ds?.reportSummary?.avgTradesPerActiveDay > 0) {
      setSimConfig((prev) => ({
        ...prev,
        avgTradesPerDayFallback: ds.reportSummary.avgTradesPerActiveDay,
      }));
    }
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    setErrorMsg('');
    setIsParsing(true);
    try {
      const parsed = await parseTradeFile(file);
      applyNewDataset(parsed);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to parse trade report.');
    } finally {
      setIsParsing(false);
    }
  };

  const handleLoadDemo = () => {
    try {
      const demo = createDemoDataset();
      applyNewDataset(demo);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load demo dataset.');
    }
  };

  const handleLoadSupabase = () => {
    setErrorMsg('');
    try {
      if (!supabaseTrades || supabaseTrades.length === 0) {
        throw new Error('No trades found in current active ledger.');
      }
      const parsed = buildDatasetFromSupabase(supabaseTrades);
      applyNewDataset(parsed);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to load trades from Supabase ledger.');
    }
  };

  const handleApplyOneR = () => {
    if (!dataset) return;
    const val = Number(oneRInput);
    if (!Number.isFinite(val) || val <= 0) {
      setErrorMsg('1R Reference ($) must be a positive number.');
      return;
    }
    setErrorMsg('');
    try {
      const updated = recomputeDatasetWith1R(dataset, val);
      setDataset(updated);
      setSimResult(null);
      setSweepResult(null);
    } catch (err) {
      setErrorMsg(err?.message || 'Could not recompute 1R reference.');
    }
  };

  // Rules & Preset handlers
  const updateRule = (field, value) => {
    setRules((prev) => ({ ...prev, [field]: value }));
  };

  const showNotice = (msg) => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
    }
    setPresetNotice(msg);
    noticeTimerRef.current = setTimeout(() => {
      setPresetNotice('');
      noticeTimerRef.current = null;
    }, 2500);
  };

  const handleLoadPreset = (presetId = selectedPresetId) => {
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    setSelectedPresetId(found.id);
    setRules(normalizePropFirmRules(found.rules));
    showNotice(`Loaded "${found.name}"`);
  };

  const handleSavePreset = () => {
    if (!selectedPresetId) {
      setSaveAsName(rules.name || 'Custom Preset');
      setSaveAsOpen(true);
      return;
    }
    const targetName = rules.name?.trim() || 'Custom Preset';
    const next = savePropFirmPreset(undefined, targetName, rules, selectedPresetId);
    setPresets(next);
    showNotice(`Saved "${targetName}"`);
  };

  const handleConfirmSaveAs = (e) => {
    e.preventDefault();
    const targetName = saveAsName.trim() || rules.name?.trim() || 'Custom Preset';
    const next = savePropFirmPreset(undefined, targetName, { ...rules, name: targetName });
    setPresets(next);
    const created = next[next.length - 1];
    if (created) {
      setSelectedPresetId(created.id);
      setRules(normalizePropFirmRules(created.rules));
    }
    setSaveAsOpen(false);
    setSaveAsName('');
    showNotice(`Saved as "${targetName}"`);
  };

  const handleDeletePreset = () => {
    if (!selectedPresetId) return;
    const target = presets.find((p) => p.id === selectedPresetId);
    const next = deletePropFirmPreset(undefined, selectedPresetId);
    setPresets(next);
    setSelectedPresetId('');
    showNotice(target ? `Deleted "${target.name}"` : 'Preset deleted');
  };

  const handleResetDefaultRules = () => {
    setRules({ ...DEFAULT_PROP_FIRM_RULES });
    setSelectedPresetId('');
    showNotice('Reset to default rules');
  };

  // Simulation execution
  const buildRunConfig = () => ({
    iterations: Math.max(100, Math.min(100000, Math.floor(Number(simConfig.iterations) || 5000))),
    sizingMode: simConfig.sizingMode,
    riskPct: Math.max(0.05, Number(simConfig.riskPct) || 1.0),
    compoundRisk: Boolean(simConfig.compoundRisk),
    lotMultiplier: Math.max(0.01, Number(simConfig.lotMultiplier) || 1.0),
    avgTradesPerDayFallback: Math.max(0.1, Number(simConfig.avgTradesPerDayFallback) || 2),
    forceManualTradesPerDay: Boolean(simConfig.forceManualTradesPerDay),
    useMaeStress: Boolean(simConfig.useMaeStress),
    syntheticMaeR: Math.max(0, Number(simConfig.syntheticMaeR) || 0),
    seed:
      simConfig.seed !== null &&
      simConfig.seed !== undefined &&
      typeof simConfig.seed !== 'boolean' &&
      String(simConfig.seed).trim() !== '' &&
      Number.isFinite(Number(simConfig.seed))
        ? Number(simConfig.seed)
        : 20261201,
    riskSweepLevels: parseSweepLevels(simConfig.sweepLevelsText),
  });

  const handleRunSimulation = async () => {
    if (!dataset || !runnerRef.current) return;
    setErrorMsg('');
    setIsRunning(true);
    const normalizedRules = normalizePropFirmRules(rules);
    const cfg = buildRunConfig();
    setProgress({ completed: 0, total: cfg.iterations, stage: 'Starting simulation...' });

    try {
      const result = await runnerRef.current.run({
        type: 'run',
        payload: {
          input: buildWorkerInput(dataset),
          rules: normalizedRules,
          config: cfg,
        },
        onProgress: (completed, total, stage) => {
          setProgress({ completed, total, stage: stage || 'Simulating' });
        },
      });
      setSimResult(result);
      if (chartStage === 'phase2' && !result?.stages?.phase2) {
        setChartStage('phase1');
      }
    } catch (err) {
      if (err?.cancelled) return;
      setErrorMsg(err?.message || 'Prop firm simulation failed.');
    } finally {
      setIsRunning(false);
    }
  };

  const handleRunRiskSweep = async () => {
    if (!dataset || !runnerRef.current) return;
    setErrorMsg('');
    setIsRunning(true);
    const normalizedRules = normalizePropFirmRules(rules);
    const cfg = buildRunConfig();
    const total = cfg.iterations * cfg.riskSweepLevels.length;
    setProgress({ completed: 0, total, stage: 'Starting Risk-% Sweep...' });

    try {
      const rows = await runnerRef.current.run({
        type: 'sweep',
        payload: {
          input: buildWorkerInput(dataset),
          rules: normalizedRules,
          config: cfg,
        },
        onProgress: (completed, totalWork, stage) => {
          setProgress({ completed, total: totalWork, stage: stage || 'Sweeping' });
        },
      });
      setSweepResult(rows);
    } catch (err) {
      if (err?.cancelled) return;
      setErrorMsg(err?.message || 'Risk-% sweep failed.');
    } finally {
      setIsRunning(false);
    }
  };

  const handleCancelRun = () => {
    if (runnerRef.current) {
      runnerRef.current.cancel();
    }
    setIsRunning(false);
    setProgress({ completed: 0, total: 0, stage: '' });
  };

  // Sweep highlight computation
  const sweepHighlights = useMemo(() => {
    if (!Array.isArray(sweepResult) || sweepResult.length === 0) {
      return { bestPayoutRisk: null, bestEvRisk: null };
    }
    let bestPayoutRow = sweepResult[0];
    let bestEvRow = sweepResult[0];
    for (const row of sweepResult) {
      if (row.firstPayoutRate > bestPayoutRow.firstPayoutRate) bestPayoutRow = row;
      if (row.expectedValueUsd > bestEvRow.expectedValueUsd) bestEvRow = row;
    }
    const hasPositivePayout = bestPayoutRow.firstPayoutRate > 0;
    const allEvTie = sweepResult.every(
      (row) => Math.abs(row.expectedValueUsd - bestEvRow.expectedValueUsd) < 1e-9
    );
    return {
      bestPayoutRisk: hasPositivePayout ? bestPayoutRow.riskPct : null,
      bestEvRisk: !hasPositivePayout && allEvTie ? null : bestEvRow.riskPct,
    };
  }, [sweepResult]);

  // Inspector pagination
  const PAGE_SIZE = 15;
  const inspectorRows =
    inspectorTab === 'blocks' ? dataset?.calendarDayBlocks || [] : dataset?.trades || [];
  const totalPages = Math.max(1, Math.ceil(inspectorRows.length / PAGE_SIZE));
  const safePage = Math.min(inspectorPage, totalPages - 1);
  const pagedRows = inspectorRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  // SVG Equity Curve Renderer for Phase 1 / Phase 2 / Funded
  const renderStageEquityChart = () => {
    if (!simResult?.stages) return null;
    const stageData = simResult.stages[chartStage];
    const startBal = simResult.rules?.accountSize || rules.accountSize || 100000;

    if (!stageData || !stageData.days || stageData.days.length === 0) {
      return (
        <div className="bg-[#0d0f12] border border-[#23262e] rounded-lg p-8 text-center text-xs text-gray-500">
          No simulated paths reached this stage ({chartStage === 'phase2' ? 'Phase 2' : 'Funded'}). Try adjusting your drawdown limits or risk size.
        </div>
      );
    }

    const { days, p10, p50, p90, samplePaths, targetBalance, initialOverallFloor, maxDay } = stageData;
    const width = 860;
    const height = 330;
    const padL = 70;
    const padR = 24;
    const padT = 26;
    const padB = 34;
    const chartW = width - padL - padR;
    const chartH = height - padT - padB;

    let minY = Math.min(startBal, initialOverallFloor, ...p10);
    let maxY = Math.max(startBal, targetBalance, ...p90);
    for (const sp of samplePaths) {
      for (const v of sp.values) {
        if (v < minY) minY = v;
        if (v > maxY) maxY = v;
      }
    }
    const padRange = Math.max(100, (maxY - minY) * 0.08);
    minY = Math.max(0, minY - padRange);
    maxY = maxY + padRange;
    const rangeY = Math.max(1, maxY - minY);

    const safeMaxDay = Math.max(1, maxDay);
    const getX = (dayIdx) => padL + (dayIdx / safeMaxDay) * chartW;
    const getY = (val) => {
      const clamped = Math.max(minY, Math.min(maxY, Number.isFinite(val) ? val : startBal));
      return padT + chartH - ((clamped - minY) / rangeY) * chartH;
    };

    const buildLinePath = (arr) =>
      arr
        .map((v, idx) => `${idx === 0 ? 'M' : 'L'} ${getX(days[idx]).toFixed(1)} ${getY(v).toFixed(1)}`)
        .join(' ');

    const bandPath =
      p90.map((v, idx) => `${idx === 0 ? 'M' : 'L'} ${getX(days[idx]).toFixed(1)} ${getY(v).toFixed(1)}`).join(' ') +
      ' ' +
      [...p10]
        .reverse()
        .map((v, rIdx) => {
          const idx = p10.length - 1 - rIdx;
          return `L ${getX(days[idx]).toFixed(1)} ${getY(v).toFixed(1)}`;
        })
        .join(' ') +
      ' Z';

    const p50Path = buildLinePath(p50);
    const yTicks = [0, 0.25, 0.5, 0.75, 1];
    const xTickStep = Math.max(1, Math.ceil(safeMaxDay / 6));
    const xTicks = [];
    for (let d = 0; d <= safeMaxDay; d += xTickStep) xTicks.push(d);
    if (xTicks[xTicks.length - 1] !== safeMaxDay) xTicks.push(safeMaxDay);

    const outcomeStroke = (outcome) => {
      if (outcome === 'passed') return '#10b981';
      if (outcome === 'daily_dd' || outcome === 'overall_dd') return '#f43f5e';
      return '#64748b';
    };

    return (
      <div className="space-y-3">
        <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-auto bg-[#0d0f12] rounded-lg border border-[#23262e]">
          {/* Horizontal grid + Y labels */}
          {yTicks.map((t, idx) => {
            const val = minY + (1 - t) * rangeY;
            const y = padT + t * chartH;
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#1d2028" strokeDasharray="3 3" />
                <text x={padL - 8} y={y + 3} textAnchor="end" fill="#6b7280" fontSize="10" fontFamily="monospace">
                  {fmtK(val)}
                </text>
              </g>
            );
          })}

          {/* P10 - P90 Band */}
          <path d={bandPath} fill="#f3a910" fillOpacity="0.14" />

          {/* Sample Paths (up to 40) */}
          {samplePaths.slice(0, 40).map((sp, idx) => (
            <path
              key={idx}
              d={buildLinePath(sp.values)}
              fill="none"
              stroke={outcomeStroke(sp.outcome)}
              strokeWidth="1"
              strokeOpacity="0.28"
            />
          ))}

          {/* Target Balance Line */}
          <line
            x1={padL}
            y1={getY(targetBalance)}
            x2={width - padR}
            y2={getY(targetBalance)}
            stroke="#10b981"
            strokeWidth="1.5"
            strokeDasharray="5 3"
          />
          <text
            x={width - padR - 4}
            y={getY(targetBalance) - 5}
            textAnchor="end"
            fill="#10b981"
            fontSize="10"
            fontFamily="monospace"
          >
            Target {fmtK(targetBalance)}
          </text>

          {/* Initial Balance Baseline */}
          <line
            x1={padL}
            y1={getY(startBal)}
            x2={width - padR}
            y2={getY(startBal)}
            stroke="#6b7280"
            strokeWidth="1"
            strokeDasharray="2 3"
            strokeOpacity="0.6"
          />

          {/* DD Limit Line */}
          <line
            x1={padL}
            y1={getY(initialOverallFloor)}
            x2={width - padR}
            y2={getY(initialOverallFloor)}
            stroke="#f43f5e"
            strokeWidth="1.5"
            strokeDasharray="5 3"
          />
          <text
            x={width - padR - 4}
            y={getY(initialOverallFloor) + 12}
            textAnchor="end"
            fill="#f43f5e"
            fontSize="10"
            fontFamily="monospace"
          >
            Max DD {fmtK(initialOverallFloor)}
          </text>

          {/* P50 Median Line */}
          <path d={p50Path} fill="none" stroke="#f3a910" strokeWidth="2.5" />

          {/* X-axis ticks */}
          {xTicks.map((d) => (
            <text
              key={d}
              x={getX(d)}
              y={height - 10}
              textAnchor="middle"
              fill="#6b7280"
              fontSize="10"
              fontFamily="monospace"
            >
              D{d}
            </text>
          ))}
        </svg>

        <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] text-gray-400 px-1">
          <div className="flex flex-wrap items-center gap-4">
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#f3a910] inline-block" /> P50 Median
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-2.5 bg-[#f3a910]/25 border border-[#f3a910]/40 inline-block rounded-xs" /> P10–P90 Band
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-emerald-500 inline-block" /> Target ({fmtMoney(targetBalance)})
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-rose-500 inline-block" /> Initial DD Floor ({fmtMoney(initialOverallFloor)})
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-emerald-400/50 inline-block" /> Pass Path
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-rose-400/50 inline-block" /> Breach Path
            </span>
          </div>
          <span className="font-mono text-gray-500">
            Stage Runs: {stageData.runCount.toLocaleString('en-US')} • Horizon: {stageData.maxDay} calendar days
          </span>
        </div>
      </div>
    );
  };

  const progressPct =
    progress.total > 0 ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : 0;

  return (
    <div className="space-y-6 text-gray-200">
      <input
        type="file"
        ref={fileInputRef}
        accept=".html,.htm,.xlsx,.xls,.csv"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          await handleFileUpload(f);
          if (e.target) e.target.value = '';
        }}
        className="hidden"
      />

      {/* ===================================================================== */}
      {/* 1. UPLOAD DROPZONE (When no report is loaded yet)                     */}
      {/* ===================================================================== */}
      {!dataset && (
        <div className="bg-[#14161a] border border-[#23262e] rounded-xl p-8 sm:p-12 shadow-2xl text-center">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setIsDragging(false);
            }}
            onDrop={async (e) => {
              e.preventDefault();
              setIsDragging(false);
              const file = e.dataTransfer.files?.[0];
              await handleFileUpload(file);
            }}
            className={`border-2 border-dashed rounded-xl p-8 sm:p-14 transition-all duration-200 flex flex-col items-center justify-center ${
              isDragging
                ? 'border-[#f3a910] bg-[#f3a910]/5 scale-[0.99]'
                : 'border-[#2a2d36] hover:border-[#3d4250] bg-[#0d0f12]/50'
            }`}
          >
            <div className="w-14 h-14 rounded-full bg-[#1c1e24] border border-[#2a2d36] flex items-center justify-center text-2xl mb-4 shadow-inner">
              🏆
            </div>
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide">
              PROP FIRM CHALLENGE SIMULATOR
            </h2>
            <p className="text-xs text-gray-400 mt-2 max-w-lg leading-relaxed">
              Upload your MetaTrader 5 / MetaTrader 4 Strategy Tester report (
              <span className="text-gray-200 font-mono">.html, .htm, .xlsx, .xls, .csv</span>) to
              simulate Phase 1, Phase 2, and Funded First-Payout probabilities under custom prop firm
              drawdown, consistency, and UTC+0 daily-block rules.
            </p>

            {errorMsg && (
              <div className="mt-4 p-3 rounded bg-red-900/20 border border-red-500/40 text-red-400 text-xs max-w-lg">
                {errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-3 mt-6">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isParsing}
                className="bg-[#f3a910] hover:bg-[#d9930b] text-black px-5 py-2.5 rounded-lg text-xs font-bold tracking-wider uppercase transition-all shadow-lg"
              >
                {isParsing ? 'Parsing Report...' : 'Upload MT5 / Trade Report'}
              </button>

              <button
                type="button"
                onClick={handleLoadDemo}
                disabled={isParsing}
                className="bg-[#1c1e24] hover:bg-[#252830] text-[#f3a910] border border-[#f3a910]/40 px-4 py-2.5 rounded-lg text-xs font-semibold tracking-wide transition-all"
              >
                Load Demo Sample (50 Trades)
              </button>

              {supabaseTrades && supabaseTrades.length > 0 && (
                <button
                  type="button"
                  onClick={handleLoadSupabase}
                  disabled={isParsing}
                  className="bg-[#1c1e24] hover:bg-[#252830] text-gray-200 border border-[#2a2d36] px-4 py-2.5 rounded-lg text-xs font-semibold tracking-wide transition-all"
                >
                  Load Supabase Ledger ({supabaseTrades.length})
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* 2. ACTIVE REPORT INSPECTOR & PROP FIRM WORKSPACE                      */}
      {/* ===================================================================== */}
      {dataset && (
        <div className="space-y-6">
          {/* Report Header & Inspector Card */}
          <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#23262e]">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold text-white">{dataset.sourceName}</span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded font-semibold uppercase tracking-wider border ${
                      dataset.hasTimestamps
                        ? 'bg-emerald-900/20 text-emerald-300 border-emerald-500/30'
                        : 'bg-amber-900/20 text-amber-300 border-amber-500/30'
                    }`}
                  >
                    {dataset.hasTimestamps ? 'UTC+0 Day Blocks' : 'No Timestamps (Synthetic Days)'}
                  </span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded font-semibold uppercase tracking-wider border ${
                      dataset.hasMae
                        ? 'bg-sky-900/20 text-sky-300 border-sky-500/30'
                        : 'bg-[#1c1e24] text-gray-400 border-[#2a2d36]'
                    }`}
                  >
                    {dataset.hasMae ? 'Real MAE Present' : 'Synthetic MAE Mode'}
                  </span>
                </div>
                {dataset.accountMeta && (
                  <div className="flex flex-wrap items-center gap-4 text-xs text-gray-400">
                    {dataset.accountMeta.name && (
                      <span>
                        Account/EA: <strong className="text-gray-200">{dataset.accountMeta.name}</strong>
                      </span>
                    )}
                    {dataset.accountMeta.currency && (
                      <span>
                        Currency: <strong className="text-gray-200 font-mono">{dataset.accountMeta.currency}</strong>
                      </span>
                    )}
                    {dataset.accountMeta.initialDeposit !== null &&
                      dataset.accountMeta.initialDeposit !== undefined && (
                        <span>
                          Initial Deposit:{' '}
                          <strong className="text-gray-200 font-mono">
                            {fmtMoney(dataset.accountMeta.initialDeposit)}
                          </strong>
                        </span>
                      )}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isRunning || isParsing}
                  className="text-xs px-3 py-1.5 rounded bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-gray-200 font-semibold transition-colors"
                >
                  Upload New File
                </button>
                <button
                  type="button"
                  onClick={handleLoadDemo}
                  disabled={isRunning || isParsing}
                  className="text-xs px-3 py-1.5 rounded bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-[#f3a910] font-semibold transition-colors"
                >
                  Demo Sample
                </button>
                {supabaseTrades && supabaseTrades.length > 0 && (
                  <button
                    type="button"
                    onClick={handleLoadSupabase}
                    disabled={isRunning || isParsing}
                    className="text-xs px-3 py-1.5 rounded bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-gray-300 font-semibold transition-colors"
                  >
                    Supabase ({supabaseTrades.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInspectorOpen((v) => !v)}
                  className="text-xs px-3 py-1.5 rounded bg-[#0d0f12] hover:bg-[#1c1e24] border border-[#23262e] text-gray-300 font-semibold transition-colors"
                >
                  {inspectorOpen ? 'Hide Data Preview' : 'Inspect Trades & Days'}
                </button>
              </div>
            </div>

            {errorMsg && (
              <div className="p-3 rounded bg-red-900/20 border border-red-500/40 text-red-400 text-xs">
                {errorMsg}
              </div>
            )}

            {/* Report Summary KPI Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Total Trades</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {dataset.reportSummary?.totalTrades ?? dataset.N}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Calendar Span</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {dataset.hasTimestamps ? `${dataset.reportSummary?.calendarDaysSpan ?? 0}d` : '—'}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Active UTC Days</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {dataset.hasTimestamps ? dataset.reportSummary?.activeDays ?? 0 : '—'}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Avg Trades / Day</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {dataset.hasTimestamps
                    ? (dataset.reportSummary?.avgTradesPerActiveDay ?? 0).toFixed(2)
                    : `${simConfig.avgTradesPerDayFallback} (manual)`}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Win Rate</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {fmtPct(dataset.reportSummary?.winRate ?? 0)}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Profit Factor</div>
                <div className="text-sm font-bold text-[#f3a910] font-mono mt-0.5">
                  {Number(dataset.reportSummary?.profitFactor ?? 0).toFixed(2)}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Net PnL</div>
                <div
                  className={`text-sm font-bold font-mono mt-0.5 ${
                    (dataset.reportSummary?.netProfitUsd ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {fmtMoney(dataset.reportSummary?.netProfitUsd ?? 0, true)}
                </div>
              </div>
              <div className="bg-[#0d0f12] border border-[#23262e] rounded p-2.5">
                <div className="text-[10px] text-gray-500 uppercase">Total / Avg R</div>
                <div className="text-sm font-bold text-white font-mono mt-0.5">
                  {(dataset.reportSummary?.totalR ?? 0).toFixed(1)}R{' '}
                  <span className="text-[10px] text-gray-400">
                    ({(dataset.reportSummary?.avgR ?? 0).toFixed(2)}R)
                  </span>
                </div>
              </div>
            </div>

            {/* 1R Reference Override + Trades/Day Fallback Bar */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              <div className="bg-[#0d0f12] border border-[#23262e] rounded-lg p-3 flex flex-wrap items-end justify-between gap-3">
                <div className="flex-1 min-w-[160px]">
                  <label className={LABEL_CLASS}>
                    1R Reference ($) Override{' '}
                    {dataset.detectedRisk?.label && (
                      <span className="text-[#f3a910] normal-case font-normal">
                        (Detected: {dataset.detectedRisk.label})
                      </span>
                    )}
                  </label>
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    value={oneRInput}
                    onChange={(e) => setOneRInput(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <button
                  type="button"
                  onClick={handleApplyOneR}
                  className="bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-[#f3a910] px-3.5 py-2 rounded text-xs font-bold uppercase tracking-wider transition-colors"
                >
                  Apply 1R
                </button>
              </div>

              <div
                className={`rounded-lg p-3 border flex flex-wrap items-center justify-between gap-3 ${
                  !dataset.hasTimestamps
                    ? 'bg-amber-950/20 border-amber-500/50'
                    : 'bg-[#0d0f12] border-[#23262e]'
                }`}
              >
                <div className="flex-1 min-w-[160px]">
                  <label className={LABEL_CLASS}>
                    Avg Trades / Day Fallback{' '}
                    {!dataset.hasTimestamps && (
                      <span className="text-amber-400 normal-case font-semibold">
                        (Required: no timestamps)
                      </span>
                    )}
                  </label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={simConfig.avgTradesPerDayFallback}
                    onChange={(e) =>
                      setSimConfig((prev) => ({
                        ...prev,
                        avgTradesPerDayFallback: e.target.value,
                      }))
                    }
                    className={`${INPUT_CLASS} ${!dataset.hasTimestamps ? 'border-amber-500/60' : ''}`}
                  />
                </div>
                {dataset.hasTimestamps && (
                  <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer pt-4">
                    <input
                      type="checkbox"
                      checked={simConfig.forceManualTradesPerDay}
                      onChange={(e) =>
                        setSimConfig((prev) => ({
                          ...prev,
                          forceManualTradesPerDay: e.target.checked,
                        }))
                      }
                      className="accent-[#f3a910]"
                    />
                    <span>Override Day Blocks</span>
                  </label>
                )}
              </div>
            </div>

            {/* Collapsible Paginated Preview Table */}
            {inspectorOpen && (
              <div className="bg-[#0d0f12] border border-[#23262e] rounded-lg p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setInspectorTab('trades');
                        setInspectorPage(0);
                      }}
                      className={`text-xs px-3 py-1 rounded font-semibold ${
                        inspectorTab === 'trades'
                          ? 'bg-[#f3a910] text-black'
                          : 'bg-[#14161a] text-gray-400 hover:text-white border border-[#23262e]'
                      }`}
                    >
                      Parsed Trades ({dataset.trades?.length || 0})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setInspectorTab('blocks');
                        setInspectorPage(0);
                      }}
                      className={`text-xs px-3 py-1 rounded font-semibold ${
                        inspectorTab === 'blocks'
                          ? 'bg-[#f3a910] text-black'
                          : 'bg-[#14161a] text-gray-400 hover:text-white border border-[#23262e]'
                      }`}
                    >
                      UTC+0 Daily Blocks ({dataset.calendarDayBlocks?.length || 0})
                    </button>
                  </div>

                  <div className="flex items-center gap-2 text-xs text-gray-400">
                    <button
                      type="button"
                      disabled={safePage <= 0}
                      onClick={() => setInspectorPage((p) => Math.max(0, p - 1))}
                      className="px-2.5 py-1 rounded bg-[#14161a] border border-[#23262e] disabled:opacity-40 hover:text-white"
                    >
                      Prev
                    </button>
                    <span className="font-mono">
                      Page {safePage + 1} / {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={safePage >= totalPages - 1}
                      onClick={() => setInspectorPage((p) => Math.min(totalPages - 1, p + 1))}
                      className="px-2.5 py-1 rounded bg-[#14161a] border border-[#23262e] disabled:opacity-40 hover:text-white"
                    >
                      Next
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  {inspectorTab === 'trades' ? (
                    <table className="w-full text-left text-xs font-mono">
                      <thead className="text-[10px] text-gray-500 uppercase border-b border-[#23262e]">
                        <tr>
                          <th className="py-2 pr-3">#</th>
                          <th className="py-2 pr-3">UTC Timestamp</th>
                          <th className="py-2 pr-3">Symbol</th>
                          <th className="py-2 pr-3">Side</th>
                          <th className="py-2 pr-3 text-right">Volume</th>
                          <th className="py-2 pr-3 text-right">Profit ($)</th>
                          <th className="py-2 pr-3 text-right">R</th>
                          <th className="py-2 text-right">MAE ($)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1a1d24]">
                        {pagedRows.map((t, idx) => (
                          <tr key={t.index ?? idx} className="hover:bg-[#14161a]">
                            <td className="py-1.5 pr-3 text-gray-500">{t.index ?? safePage * PAGE_SIZE + idx + 1}</td>
                            <td className="py-1.5 pr-3 text-gray-300">
                              {t.hasTime === false ? 'No timestamp' : fmtUtcTimestamp(t.date)}
                            </td>
                            <td className="py-1.5 pr-3 text-white">{t.symbol || '—'}</td>
                            <td className="py-1.5 pr-3 uppercase text-gray-400">{t.side || '—'}</td>
                            <td className="py-1.5 pr-3 text-right text-gray-300">
                              {Number.isFinite(t.volume) ? t.volume.toFixed(2) : '—'}
                            </td>
                            <td
                              className={`py-1.5 pr-3 text-right font-semibold ${
                                t.profit >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {fmtMoneyDecimals(t.profit, true)}
                            </td>
                            <td
                              className={`py-1.5 pr-3 text-right ${
                                t.r >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {Number.isFinite(t.r) ? `${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R` : '—'}
                            </td>
                            <td className="py-1.5 text-right text-gray-400">
                              {t.mae !== null && t.mae !== undefined && Number.isFinite(t.mae)
                                ? fmtMoneyDecimals(t.mae)
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <table className="w-full text-left text-xs font-mono">
                      <thead className="text-[10px] text-gray-500 uppercase border-b border-[#23262e]">
                        <tr>
                          <th className="py-2 pr-3">UTC+0 Date</th>
                          <th className="py-2 pr-3 text-right">Trades</th>
                          <th className="py-2 pr-3 text-right">Net PnL ($)</th>
                          <th className="py-2 pr-3 text-right">Net R</th>
                          <th className="py-2 text-right">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1a1d24]">
                        {pagedRows.length === 0 ? (
                          <tr>
                            <td colSpan="5" className="py-4 text-center text-gray-500">
                              No UTC+0 day blocks available (report has no timestamps).
                            </td>
                          </tr>
                        ) : (
                          pagedRows.map((b) => (
                            <tr key={b.dateKey} className="hover:bg-[#14161a]">
                              <td className="py-1.5 pr-3 text-gray-200">{b.dateKey}</td>
                              <td className="py-1.5 pr-3 text-right text-gray-300">{b.tradeCount}</td>
                              <td
                                className={`py-1.5 pr-3 text-right font-semibold ${
                                  b.netProfitUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {fmtMoneyDecimals(b.netProfitUsd, true)}
                              </td>
                              <td
                                className={`py-1.5 pr-3 text-right ${
                                  b.netR >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                {`${b.netR >= 0 ? '+' : ''}${Number(b.netR || 0).toFixed(2)}R`}
                              </td>
                              <td className="py-1.5 text-right">
                                <span
                                  className={`text-[10px] px-2 py-0.5 rounded ${
                                    b.isTradingDay
                                      ? 'bg-emerald-900/20 text-emerald-300'
                                      : 'bg-[#1c1e24] text-gray-500'
                                  }`}
                                >
                                  {b.isTradingDay ? 'Active' : 'Flat Day'}
                                </span>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* ================================================================= */}
          {/* 3. RULES BUILDER + SIMULATION CONTROLS                            */}
          {/* ================================================================= */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Custom Prop Firm Rules Builder + Presets (7 cols) */}
            <div className="lg:col-span-7 bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#23262e]">
                <div>
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    Custom Prop Firm Rules
                  </h3>
                  <p className="text-[11px] text-gray-500">
                    Configure evaluation &amp; funded rules, or manage saved local presets
                  </p>
                </div>
                {presetNotice && (
                  <span className="text-[11px] px-2.5 py-1 rounded bg-emerald-900/30 border border-emerald-500/30 text-emerald-300">
                    {presetNotice}
                  </span>
                )}
              </div>

              {/* Preset Manager Bar */}
              <div className="bg-[#0d0f12] border border-[#23262e] rounded-lg p-3 space-y-3">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex-1 min-w-[180px]">
                    <label className={LABEL_CLASS}>Saved Rule Presets</label>
                    <select
                      value={selectedPresetId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSelectedPresetId(val);
                        if (val) handleLoadPreset(val);
                      }}
                      className={INPUT_CLASS}
                    >
                      <option value="">-- Select a saved preset ({presets.length}) --</option>
                      {presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} (${Number(p.rules.accountSize).toLocaleString('en-US')} • {p.rules.steps}-Step)
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={!selectedPresetId}
                    onClick={() => handleLoadPreset(selectedPresetId)}
                    className="px-3 py-2 rounded text-xs font-semibold bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-gray-200 disabled:opacity-40"
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    onClick={handleSavePreset}
                    className="px-3 py-2 rounded text-xs font-semibold bg-[#f3a910]/15 hover:bg-[#f3a910]/25 border border-[#f3a910]/40 text-[#f3a910]"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSaveAsName(rules.name || 'Custom Prop Firm');
                      setSaveAsOpen((v) => !v);
                    }}
                    className="px-3 py-2 rounded text-xs font-semibold bg-[#1c1e24] hover:bg-[#252830] border border-[#2a2d36] text-gray-200"
                  >
                    Save As
                  </button>
                  <button
                    type="button"
                    disabled={!selectedPresetId}
                    onClick={handleDeletePreset}
                    className="px-3 py-2 rounded text-xs font-semibold bg-rose-900/20 hover:bg-rose-900/40 border border-rose-500/30 text-rose-300 disabled:opacity-40"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={handleResetDefaultRules}
                    className="px-2.5 py-2 rounded text-[11px] font-semibold text-gray-400 hover:text-white"
                  >
                    Reset
                  </button>
                </div>

                {saveAsOpen && (
                  <form onSubmit={handleConfirmSaveAs} className="flex flex-wrap items-center gap-2 pt-1">
                    <input
                      type="text"
                      value={saveAsName}
                      onChange={(e) => setSaveAsName(e.target.value)}
                      placeholder="Preset name (e.g. FTMO 100k Swing)"
                      className={`${INPUT_CLASS} flex-1 min-w-[200px]`}
                      required
                    />
                    <button
                      type="submit"
                      className="px-3 py-2 rounded text-xs font-bold bg-[#f3a910] text-black hover:bg-[#d9930b]"
                    >
                      Confirm Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setSaveAsOpen(false)}
                      className="px-3 py-2 rounded text-xs text-gray-400 hover:text-white"
                    >
                      Cancel
                    </button>
                  </form>
                )}
              </div>

              {/* Rule Parameters Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                <div className="sm:col-span-2">
                  <label className={LABEL_CLASS}>Profile / Firm Name</label>
                  <input
                    type="text"
                    value={rules.name}
                    onChange={(e) => updateRule('name', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Challenge Steps</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0d0f12] p-1 rounded border border-[#23262e]">
                    {[1, 2].map((stepCount) => (
                      <button
                        key={stepCount}
                        type="button"
                        onClick={() => updateRule('steps', stepCount)}
                        className={`py-1.5 text-xs font-semibold rounded transition-colors ${
                          Number(rules.steps) === stepCount
                            ? 'bg-[#f3a910] text-black'
                            : 'text-gray-400 hover:text-white'
                        }`}
                      >
                        {stepCount}-Step
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className={LABEL_CLASS}>Account Size ($)</label>
                  <input
                    type="number"
                    min="100"
                    step="1000"
                    value={rules.accountSize}
                    onChange={(e) => updateRule('accountSize', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Phase 1 Target (%)</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    value={rules.phase1TargetPct}
                    onChange={(e) => updateRule('phase1TargetPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>
                    Phase 2 Target (%) {Number(rules.steps) === 1 && '(Disabled)'}
                  </label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    disabled={Number(rules.steps) === 1}
                    value={rules.phase2TargetPct}
                    onChange={(e) => updateRule('phase2TargetPct', e.target.value)}
                    className={`${INPUT_CLASS} disabled:opacity-40`}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Overall Max DD (%)</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    value={rules.overallDdPct}
                    onChange={(e) => updateRule('overallDdPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className={LABEL_CLASS}>Overall DD Mode</label>
                  <select
                    value={rules.overallDdMode}
                    onChange={(e) => updateRule('overallDdMode', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="static">Static (Initial Balance − Max DD)</option>
                    <option value="eod_trailing">EOD Trailing (00:00 UTC+0 High-Water Mark)</option>
                    <option value="intraday_trailing">Intraday Trailing (Trade-by-Trade HWM)</option>
                  </select>
                </div>

                <div>
                  <label className={LABEL_CLASS}>Daily Max DD (%)</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    value={rules.dailyDdPct}
                    onChange={(e) => updateRule('dailyDdPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className={LABEL_CLASS}>Daily DD Basis</label>
                  <select
                    value={rules.dailyDdBasis}
                    onChange={(e) => updateRule('dailyDdBasis', e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="prev_day_balance">Prev Day Balance (00:00 UTC+0 Reset)</option>
                    <option value="initial_balance">Initial Account Balance (% of Start)</option>
                  </select>
                </div>

                <div>
                  <label className={LABEL_CLASS}>Min Active Trading Days</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={rules.minTradingDays}
                    onChange={(e) => updateRule('minTradingDays', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Max Calendar Days (0 = ∞)</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={rules.maxTradingDays}
                    onChange={(e) => updateRule('maxTradingDays', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Consistency Cap % (0 = Off)</label>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="5"
                    value={rules.consistencyPct}
                    onChange={(e) => updateRule('consistencyPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>First Payout Target (%)</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    value={rules.firstPayoutTargetPct}
                    onChange={(e) => updateRule('firstPayoutTargetPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Profit Split (%)</label>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="5"
                    value={rules.profitSplitPct}
                    onChange={(e) => updateRule('profitSplitPct', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label className={LABEL_CLASS}>Challenge Fee ($)</label>
                  <input
                    type="number"
                    min="0"
                    step="10"
                    value={rules.challengeFee}
                    onChange={(e) => updateRule('challengeFee', e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              {/* Rule Toggles */}
              <div className="flex flex-wrap items-center gap-6 pt-1 text-xs text-gray-300">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(rules.refundFeeOnPass)}
                    onChange={(e) => updateRule('refundFeeOnPass', e.target.checked)}
                    className="accent-[#f3a910]"
                  />
                  <span>Refund Challenge Fee on First Payout</span>
                </label>

                {rules.overallDdMode !== 'static' && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(rules.trailStopAtInitial)}
                      onChange={(e) => updateRule('trailStopAtInitial', e.target.checked)}
                      className="accent-[#f3a910]"
                    />
                    <span>Lock Trailing Floor at Initial Balance</span>
                  </label>
                )}
              </div>
            </div>

            {/* Simulation Controls & Execution Panel (5 cols) */}
            <div className="lg:col-span-5 bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl flex flex-col justify-between space-y-5">
              <div className="space-y-4">
                <div className="pb-3 border-b border-[#23262e]">
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    Simulation Engine Controls
                  </h3>
                  <p className="text-[11px] text-gray-500">
                    Web Worker Monte Carlo execution with UTC+0 daily block resampling
                  </p>
                </div>

                {/* Iterations */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className={LABEL_CLASS}>Iterations</label>
                    <div className="flex gap-1">
                      {[1000, 5000, 10000, 20000].map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setSimConfig((prev) => ({ ...prev, iterations: n }))}
                          className={`text-[10px] px-1.5 py-0.5 rounded font-mono border ${
                            Number(simConfig.iterations) === n
                              ? 'bg-[#f3a910] text-black border-[#f3a910] font-bold'
                              : 'bg-[#0d0f12] text-gray-400 border-[#23262e] hover:text-white'
                          }`}
                        >
                          {(n / 1000).toFixed(0)}k
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    type="number"
                    min="100"
                    max="100000"
                    step="500"
                    value={simConfig.iterations}
                    onChange={(e) => setSimConfig((prev) => ({ ...prev, iterations: e.target.value }))}
                    className={INPUT_CLASS}
                  />
                </div>

                {/* Position Sizing Mode */}
                <div>
                  <label className={LABEL_CLASS}>Position Sizing Mode</label>
                  <div className="grid grid-cols-2 gap-1 bg-[#0d0f12] p-1 rounded border border-[#23262e]">
                    <button
                      type="button"
                      onClick={() => setSimConfig((prev) => ({ ...prev, sizingMode: 'risk_pct' }))}
                      className={`py-1.5 text-xs font-semibold rounded transition-colors ${
                        simConfig.sizingMode === 'risk_pct'
                          ? 'bg-[#f3a910] text-black'
                          : 'text-gray-400 hover:text-white'
                      }`}
                    >
                      Fixed Risk % (1R)
                    </button>
                    <button
                      type="button"
                      onClick={() => setSimConfig((prev) => ({ ...prev, sizingMode: 'report_usd' }))}
                      className={`py-1.5 text-xs font-semibold rounded transition-colors ${
                        simConfig.sizingMode === 'report_usd'
                          ? 'bg-[#f3a910] text-black'
                          : 'text-gray-400 hover:text-white'
                      }`}
                    >
                      Report USD ($)
                    </button>
                  </div>
                </div>

                {simConfig.sizingMode === 'risk_pct' ? (
                  <div className="grid grid-cols-2 gap-3 items-center">
                    <div>
                      <label className={LABEL_CLASS}>Risk per 1R (%)</label>
                      <input
                        type="number"
                        min="0.05"
                        max="25"
                        step="0.1"
                        value={simConfig.riskPct}
                        onChange={(e) => setSimConfig((prev) => ({ ...prev, riskPct: e.target.value }))}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer pt-4">
                      <input
                        type="checkbox"
                        checked={simConfig.compoundRisk}
                        onChange={(e) =>
                          setSimConfig((prev) => ({ ...prev, compoundRisk: e.target.checked }))
                        }
                        className="accent-[#f3a910]"
                      />
                      <span>Compound Risk</span>
                    </label>
                  </div>
                ) : (
                  <div>
                    <label className={LABEL_CLASS}>Report Lot Multiplier (x)</label>
                    <input
                      type="number"
                      min="0.01"
                      step="0.1"
                      value={simConfig.lotMultiplier}
                      onChange={(e) =>
                        setSimConfig((prev) => ({ ...prev, lotMultiplier: e.target.value }))
                      }
                      className={INPUT_CLASS}
                    />
                  </div>
                )}

                {/* MAE Intraday Drawdown Stress */}
                <div className="bg-[#0d0f12] border border-[#23262e] rounded p-3 space-y-2">
                  <label className="flex items-center justify-between text-xs text-gray-200 cursor-pointer">
                    <span className="font-semibold">Intraday MAE Stress Check</span>
                    <input
                      type="checkbox"
                      checked={simConfig.useMaeStress}
                      onChange={(e) =>
                        setSimConfig((prev) => ({ ...prev, useMaeStress: e.target.checked }))
                      }
                      className="accent-[#f3a910]"
                    />
                  </label>
                  {simConfig.useMaeStress && (
                    <div className="pt-1">
                      {dataset.hasMae ? (
                        <p className="text-[11px] text-sky-300">
                          Using per-trade Real MAE values from your uploaded report.
                        </p>
                      ) : (
                        <div>
                          <label className={LABEL_CLASS}>
                            Synthetic Intra-Trade Excursion (R)
                          </label>
                          <input
                            type="number"
                            min="0"
                            step="0.05"
                            value={simConfig.syntheticMaeR}
                            onChange={(e) =>
                              setSimConfig((prev) => ({ ...prev, syntheticMaeR: e.target.value }))
                            }
                            className={INPUT_CLASS}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Seed & Sweep Levels */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className={LABEL_CLASS}>PRNG Seed</label>
                    <div className="flex gap-1.5">
                      <input
                        type="number"
                        value={simConfig.seed}
                        onChange={(e) => setSimConfig((prev) => ({ ...prev, seed: e.target.value }))}
                        className={INPUT_CLASS}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setSimConfig((prev) => ({
                            ...prev,
                            seed: Math.floor(100000 + Math.random() * 9000000),
                          }))
                        }
                        className="px-2.5 py-2 rounded bg-[#0d0f12] border border-[#23262e] text-xs text-gray-400 hover:text-white"
                        title="Randomize seed"
                      >
                        🎲
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className={LABEL_CLASS}>Risk Sweep Levels (%)</label>
                    <input
                      type="text"
                      value={simConfig.sweepLevelsText}
                      onChange={(e) =>
                        setSimConfig((prev) => ({ ...prev, sweepLevelsText: e.target.value }))
                      }
                      placeholder="0.25, 0.5, 0.75, 1.0, 1.5, 2.0"
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              </div>

              {/* Action Buttons & Progress Bar */}
              <div className="space-y-3 pt-2 border-t border-[#23262e]">
                {isRunning && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-mono text-gray-300">
                      <span>{progress.stage || 'Running...'}</span>
                      <span>
                        {progress.completed.toLocaleString('en-US')} /{' '}
                        {progress.total.toLocaleString('en-US')} ({progressPct}%)
                      </span>
                    </div>
                    <div className="w-full h-2 bg-[#0d0f12] rounded-full overflow-hidden border border-[#23262e]">
                      <div
                        className="h-full bg-[#f3a910] transition-all duration-150"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={handleRunSimulation}
                    className="flex-1 bg-[#f3a910] hover:bg-[#d9930b] disabled:opacity-50 text-black py-2.5 px-4 rounded-lg text-xs font-bold uppercase tracking-wider transition-all shadow-lg"
                  >
                    {isRunning ? 'Simulating...' : 'Run Simulation'}
                  </button>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={handleRunRiskSweep}
                    className="flex-1 bg-[#1c1e24] hover:bg-[#252830] disabled:opacity-50 text-[#f3a910] border border-[#f3a910]/40 py-2.5 px-4 rounded-lg text-xs font-bold uppercase tracking-wider transition-all"
                  >
                    Run Risk Sweep
                  </button>
                  {isRunning && (
                    <button
                      type="button"
                      onClick={handleCancelRun}
                      className="bg-rose-900/30 hover:bg-rose-900/50 border border-rose-500/40 text-rose-300 py-2.5 px-4 rounded-lg text-xs font-bold uppercase tracking-wider transition-all"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* ================================================================= */}
          {/* 4. SIMULATION RESULTS DASHBOARD                                   */}
          {/* ================================================================= */}
          {simResult && (
            <div className="space-y-6">
              {/* KPI Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-4 shadow-xl">
                  <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                    Evaluation Pass Rate
                  </div>
                  <div className="text-2xl font-bold text-[#f3a910] font-mono mt-1">
                    {fmtPct(simResult.summary.fundedPassRate)}
                  </div>
                  <div className="text-[11px] text-gray-400 mt-1.5 flex flex-wrap gap-x-3">
                    <span>P1: {fmtPct(simResult.summary.phase1PassRate)}</span>
                    {simResult.rules.steps === 2 && (
                      <span>P2 (cond.): {fmtPct(simResult.summary.phase2PassRate)}</span>
                    )}
                  </div>
                </div>

                <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-4 shadow-xl">
                  <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                    First Payout Rate
                  </div>
                  <div className="text-2xl font-bold text-emerald-400 font-mono mt-1">
                    {fmtPct(simResult.summary.firstPayoutRate)}
                  </div>
                  <div className="text-[11px] text-gray-400 mt-1.5">
                    Funded → Payout: {fmtPct(simResult.summary.fundedToPayoutRate)}
                  </div>
                </div>

                <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-4 shadow-xl">
                  <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                    Median Total Days to Pass
                  </div>
                  <div className="text-2xl font-bold text-white font-mono mt-1">
                    {simResult.summary.daysToPass.p50 !== null
                      ? `${Math.round(simResult.summary.daysToPass.p50)} days`
                      : '—'}
                  </div>
                  <div className="text-[11px] text-gray-400 mt-1.5">
                    P10–P90:{' '}
                    {simResult.summary.daysToPass.p10 !== null
                      ? `${Math.round(simResult.summary.daysToPass.p10)}–${Math.round(
                          simResult.summary.daysToPass.p90
                        )}d`
                      : '—'}
                    {simResult.summary.daysToPass.fundedP50 !== null &&
                      ` • Payout +${Math.round(simResult.summary.daysToPass.fundedP50)}d`}
                  </div>
                </div>

                <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-4 shadow-xl">
                  <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                    Challenge Net EV &amp; ROI
                  </div>
                  <div
                    className={`text-2xl font-bold font-mono mt-1 ${
                      simResult.summary.expectedValueUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {fmtMoney(simResult.summary.expectedValueUsd, true)}
                  </div>
                  <div className="text-[11px] text-gray-400 mt-1.5 flex items-center justify-between">
                    <span>
                      ROI:{' '}
                      <strong
                        className={
                          simResult.summary.evRoiPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                        }
                      >
                        {simResult.summary.evRoiPct >= 0 ? '+' : ''}
                        {fmtPct(simResult.summary.evRoiPct)}
                      </strong>
                    </span>
                    {simResult.summary.consistencyDelayedCount > 0 && (
                      <span className="text-amber-400" title="Runs delayed by consistency or min trading days">
                        {simResult.summary.consistencyDelayedCount} delayed
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Equity Curve Fan Chart & Breach Breakdown */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
                {/* Equity Curve Chart (8 cols) */}
                <div className="xl:col-span-8 bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                        Simulated Equity Paths &amp; Percentile Bands
                      </h3>
                      <p className="text-[11px] text-gray-500">
                        {simResult.summary.iterations.toLocaleString('en-US')} runs • Seed{' '}
                        {simResult.config.seed} •{' '}
                        {simResult.config.sizingMode === 'risk_pct'
                          ? `${simResult.config.riskPct}% Risk/1R`
                          : `${simResult.config.lotMultiplier}x Report USD`}
                      </p>
                    </div>

                    <div className="flex items-center bg-[#0d0f12] p-1 rounded-lg border border-[#23262e]">
                      {[
                        { key: 'phase1', label: 'Phase 1' },
                        ...(simResult.rules.steps === 2 ? [{ key: 'phase2', label: 'Phase 2' }] : []),
                        { key: 'funded', label: 'Funded' },
                      ].map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setChartStage(tab.key)}
                          className={`text-xs px-3 py-1 rounded-md font-semibold transition-colors ${
                            chartStage === tab.key
                              ? 'bg-[#f3a910] text-black'
                              : 'text-gray-400 hover:text-white'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {renderStageEquityChart()}
                </div>

                {/* Breach Breakdown Panel (4 cols) */}
                <div className="xl:col-span-4 bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl space-y-4">
                  <div>
                    <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                      Breach &amp; Failure Breakdown
                    </h3>
                    <p className="text-[11px] text-gray-500">
                      Share of {simResult.summary.iterations.toLocaleString('en-US')} total attempts
                    </p>
                  </div>

                  {/* Overall Visual Bars */}
                  <div className="space-y-3">
                    {[
                      {
                        label: 'Daily DD Breach',
                        data: simResult.summary.breachBreakdown.overall.daily_dd,
                        color: 'bg-rose-500',
                      },
                      {
                        label: 'Overall DD Breach',
                        data: simResult.summary.breachBreakdown.overall.overall_dd,
                        color: 'bg-red-600',
                      },
                      {
                        label: 'Time Limit Expired',
                        data: simResult.summary.breachBreakdown.overall.time_expired,
                        color: 'bg-amber-500',
                      },
                    ].map((item) => (
                      <div key={item.label} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-gray-300">{item.label}</span>
                          <span className="font-mono text-gray-200">
                            {fmtPct(item.data.pct)}{' '}
                            <span className="text-gray-500">({item.data.count})</span>
                          </span>
                        </div>
                        <div className="w-full h-2 bg-[#0d0f12] rounded-full overflow-hidden border border-[#23262e]">
                          <div
                            className={`h-full ${item.color}`}
                            style={{ width: `${Math.min(100, item.data.pct)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Evaluation vs Funded Table */}
                  <div className="pt-2 border-t border-[#23262e] overflow-x-auto">
                    <table className="w-full text-xs font-mono">
                      <thead className="text-[10px] text-gray-500 uppercase border-b border-[#23262e]">
                        <tr>
                          <th className="py-2 text-left">Reason</th>
                          <th className="py-2 text-right">Evaluation</th>
                          <th className="py-2 text-right">Funded</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1a1d24]">
                        <tr>
                          <td className="py-2 text-gray-300 font-sans">Daily DD</td>
                          <td className="py-2 text-right text-rose-300">
                            {fmtPct(simResult.summary.breachBreakdown.evaluation.daily_dd.pct)}
                          </td>
                          <td className="py-2 text-right text-rose-300">
                            {fmtPct(simResult.summary.breachBreakdown.funded.daily_dd.pct)}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2 text-gray-300 font-sans">Overall DD</td>
                          <td className="py-2 text-right text-red-400">
                            {fmtPct(simResult.summary.breachBreakdown.evaluation.overall_dd.pct)}
                          </td>
                          <td className="py-2 text-right text-red-400">
                            {fmtPct(simResult.summary.breachBreakdown.funded.overall_dd.pct)}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2 text-gray-300 font-sans">Time Expired</td>
                          <td className="py-2 text-right text-amber-300">
                            {fmtPct(simResult.summary.breachBreakdown.evaluation.time_expired.pct)}
                          </td>
                          <td className="py-2 text-right text-gray-500">
                            {fmtPct(simResult.summary.breachBreakdown.funded.time_expired.pct)}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* 5. RISK-% SWEEP COMPARISON TABLE                                  */}
          {/* ================================================================= */}
          {sweepResult && sweepResult.length > 0 && (
            <div className="bg-[#14161a] border border-[#23262e] rounded-lg p-5 shadow-xl space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                    Risk-% Sweep Comparison
                  </h3>
                  <p className="text-[11px] text-gray-500">
                    Common-random-numbers comparison across risk levels ({simConfig.iterations} iterations per level)
                  </p>
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  {sweepHighlights.bestPayoutRisk !== null ? (
                    <span className="px-2 py-0.5 rounded bg-emerald-900/30 border border-emerald-500/40 text-emerald-300">
                      Best Payout: {sweepHighlights.bestPayoutRisk}%
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded bg-[#0d0f12] border border-[#23262e] text-gray-400">
                      Best Payout: None (0.0%)
                    </span>
                  )}
                  {sweepHighlights.bestEvRisk !== null && (
                    <span className="px-2 py-0.5 rounded bg-[#f3a910]/15 border border-[#f3a910]/40 text-[#f3a910]">
                      Best Net EV: {sweepHighlights.bestEvRisk}%
                    </span>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono">
                  <thead className="text-[10px] text-gray-500 uppercase border-b border-[#23262e]">
                    <tr>
                      <th className="py-2.5 pr-3">Risk %</th>
                      <th className="py-2.5 pr-3 text-right">Phase 1</th>
                      <th className="py-2.5 pr-3 text-right">Eval Pass</th>
                      <th className="py-2.5 pr-3 text-right">First Payout</th>
                      <th className="py-2.5 pr-3 text-right">Daily DD</th>
                      <th className="py-2.5 pr-3 text-right">Overall DD</th>
                      <th className="py-2.5 pr-3 text-right">Time Exp.</th>
                      <th className="py-2.5 pr-3 text-right">Median Days</th>
                      <th className="py-2.5 pr-3 text-right">Net EV ($)</th>
                      <th className="py-2.5 text-right">EV ROI %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1a1d24]">
                    {sweepResult.map((row) => {
                      const isBestPayout = row.riskPct === sweepHighlights.bestPayoutRisk;
                      const isBestEv = row.riskPct === sweepHighlights.bestEvRisk;
                      const rowHighlight =
                        isBestPayout && isBestEv
                          ? 'bg-emerald-950/25'
                          : isBestPayout
                            ? 'bg-emerald-950/15'
                            : isBestEv
                              ? 'bg-[#f3a910]/10'
                              : 'hover:bg-[#0d0f12]';

                      return (
                        <tr key={row.riskPct} className={rowHighlight}>
                          <td className="py-2.5 pr-3 font-bold text-white whitespace-nowrap">
                            <span>{row.riskPct}%</span>
                            {isBestPayout && (
                              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded bg-emerald-900/50 border border-emerald-500/40 text-emerald-300 uppercase">
                                Top Payout
                              </span>
                            )}
                            {isBestEv && (
                              <span className="ml-1.5 text-[9px] px-1.5 py-0.5 rounded bg-[#f3a910]/20 border border-[#f3a910]/40 text-[#f3a910] uppercase">
                                Top EV
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-gray-300">
                            {fmtPct(row.phase1PassRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-gray-200">
                            {fmtPct(row.fundedPassRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right font-semibold text-emerald-400">
                            {fmtPct(row.firstPayoutRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-rose-300">
                            {fmtPct(row.dailyDdRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-red-400">
                            {fmtPct(row.overallDdRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-amber-300">
                            {fmtPct(row.timeExpiredRate)}
                          </td>
                          <td className="py-2.5 pr-3 text-right text-gray-300">
                            {row.medianDays !== null ? `${Math.round(row.medianDays)}d` : '—'}
                          </td>
                          <td
                            className={`py-2.5 pr-3 text-right font-semibold ${
                              row.expectedValueUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {fmtMoney(row.expectedValueUsd, true)}
                          </td>
                          <td
                            className={`py-2.5 text-right ${
                              row.evRoiPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                            }`}
                          >
                            {row.evRoiPct >= 0 ? '+' : ''}
                            {fmtPct(row.evRoiPct)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default PropFirmSimulator;
