// propFirmCore.js — Pure ES module Prop Firm Challenge Monte Carlo Simulation Engine
import { sortedCopy, pctSorted, mean } from './monteCarloCore.js';

/**
 * Full-period sfc32 PRNG (avoids the 32-step cycle bug in legacy makeRng).
 */
function createRng(seed = Date.now()) {
  let a = (seed >>> 0) ^ 0xdeadbeef;
  let b = 0x9e3779b9;
  let c = 0x243f6a88;
  let d = 0xb7e15162;

  function sfc32() {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  }

  for (let i = 0; i < 24; i++) sfc32();
  return sfc32;
}

const SAFETY_MAX_DAYS = 1000;
const MAX_SAMPLE_PATHS = 40;
const MAX_BAND_RUNS = 2000;
const EPS = 1e-7;

export const DEFAULT_PROP_FIRM_RULES = {
  name: 'Custom Prop Firm',
  accountSize: 100000,
  steps: 2,
  phase1TargetPct: 8,
  phase2TargetPct: 5,
  overallDdPct: 10,
  overallDdMode: 'static',
  trailStopAtInitial: false,
  dailyDdPct: 5,
  dailyDdBasis: 'prev_day_balance',
  minTradingDays: 4,
  maxTradingDays: 30,
  consistencyPct: 0,
  challengeFee: 549,
  refundFeeOnPass: true,
  firstPayoutTargetPct: 4,
  profitSplitPct: 80,
};

const DEFAULT_CONFIG = {
  iterations: 5000,
  sizingMode: 'risk_pct',
  riskPct: 1.0,
  compoundRisk: false,
  lotMultiplier: 1.0,
  avgTradesPerDayFallback: 2,
  forceManualTradesPerDay: false,
  useMaeStress: false,
  syntheticMaeR: 0,
  seed: 20261201,
  riskSweepLevels: [0.25, 0.5, 0.75, 1.0, 1.5, 2.0],
};

/**
 * Computes the overall drawdown floor balance for static, EOD trailing, or intraday trailing rules.
 */
export function computeOverallFloor(
  hwm,
  accountSize,
  overallDdPct,
  overallDdMode = 'static',
  trailStopAtInitial = false
) {
  const ddUsd = accountSize * (overallDdPct / 100);
  if (overallDdMode === 'static') {
    return accountSize - ddUsd;
  }
  if (overallDdMode === 'eod_trailing' || overallDdMode === 'intraday_trailing') {
    const rawFloor = hwm - ddUsd;
    return trailStopAtInitial ? Math.min(accountSize, rawFloor) : rawFloor;
  }
  throw new Error(`Unsupported overallDdMode: ${overallDdMode}`);
}

/**
 * Samples a Poisson(lambda) trade count clamped >= 1 for timestamp-less day synthesis.
 */
function samplePoissonCount(lambda, rng) {
  const safeLambda = Math.max(0.1, Number(lambda) || 2);
  if (safeLambda < 30) {
    const limit = Math.exp(-safeLambda);
    let k = 0;
    let p = 1;
    do {
      k += 1;
      p *= rng();
    } while (p > limit);
    return Math.max(1, k - 1);
  }
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(1, Math.round(safeLambda + Math.sqrt(safeLambda) * z));
}

function resolveFallbackOneRUsd(input, flatTrades) {
  if (
    input?.detectedRisk?.mode === 'USD' &&
    Number.isFinite(input.detectedRisk.value) &&
    input.detectedRisk.value > 0
  ) {
    return input.detectedRisk.value;
  }

  const ratios = [];
  const losses = [];
  for (let i = 0; i < flatTrades.length; i++) {
    const t = flatTrades[i];
    if (!t) continue;
    if (
      Number.isFinite(t.r) &&
      Math.abs(t.r) > 1e-6 &&
      Number.isFinite(t.profit) &&
      Math.abs(t.profit) > 1e-6
    ) {
      ratios.push(Math.abs(t.profit / t.r));
    }
    if (Number.isFinite(t.profit) && t.profit < 0) {
      losses.push(Math.abs(t.profit));
    }
  }

  if (ratios.length > 0) {
    ratios.sort((a, b) => a - b);
    return ratios[Math.floor(ratios.length / 2)];
  }
  if (losses.length > 0) {
    losses.sort((a, b) => a - b);
    return Math.max(0.01, losses[Math.floor(losses.length / 2)]);
  }
  return 100;
}

function computeTradeMaeOffset(trade, ctx, riskDollars) {
  if (!ctx.useMaeStress) return 0;

  if (ctx.hasMae) {
    if (trade.mae === null || trade.mae === undefined || !Number.isFinite(trade.mae)) {
      return 0;
    }
    const rawMaeUsd = -Math.abs(trade.mae);
    if (ctx.sizingMode === 'report_usd') {
      return rawMaeUsd * ctx.lotMultiplier;
    }
    const tradeOneR =
      Number.isFinite(trade.r) &&
      Math.abs(trade.r) > 1e-6 &&
      Number.isFinite(trade.profit) &&
      Math.abs(trade.profit) > 1e-6
        ? Math.abs(trade.profit / trade.r)
        : ctx.fallbackOneRUsd;
    return (rawMaeUsd / tradeOneR) * riskDollars;
  }

  const synR = Number(ctx.syntheticMaeR) || 0;
  if (synR <= 0) return 0;
  if (ctx.sizingMode === 'risk_pct') {
    return -Math.abs(synR) * riskDollars;
  }
  return -Math.abs(synR) * ctx.fallbackOneRUsd * ctx.lotMultiplier;
}

function drawDayTrades(rng, ctx) {
  if (ctx.useDayBlocks) {
    const block = ctx.calendarDayBlocks[Math.floor(rng() * ctx.calendarDayBlocks.length)];
    return Array.isArray(block?.trades) ? block.trades : [];
  }
  const count = samplePoissonCount(ctx.avgTradesPerDayFallback, rng);
  const trades = new Array(count);
  const poolLen = ctx.flatTrades.length;
  for (let i = 0; i < count; i++) {
    trades[i] = ctx.flatTrades[Math.floor(rng() * poolLen)];
  }
  return trades;
}

function makeStageResult(
  passed,
  reason,
  calendarDays,
  activeTradingDays,
  finalBalance,
  trajectory,
  delayedByConsistencyOrMinDays
) {
  return {
    passed,
    reason,
    calendarDays,
    activeTradingDays,
    finalBalance,
    trajectory,
    delayedByConsistencyOrMinDays,
  };
}

/**
 * Simulates a single stage (Phase 1, Phase 2, or Funded to First Payout).
 */
function simulateStage(rng, rules, stageSpec, ctx, recordTrajectory) {
  const {
    accountSize,
    overallDdPct,
    overallDdMode,
    trailStopAtInitial,
    dailyDdPct,
    dailyDdBasis,
    minTradingDays,
    maxTradingDays,
    consistencyPct,
  } = rules;
  const { stageTargetPct, enforceTimeLimit, enforceMinDays, enforceConsistency } = stageSpec;

  let balance = accountSize;
  let hwm = accountSize;
  let overallFloor = computeOverallFloor(
    hwm,
    accountSize,
    overallDdPct,
    overallDdMode,
    trailStopAtInitial
  );
  let calendarDays = 0;
  let activeTradingDays = 0;
  let maxBestDayProfit = 0;
  let delayedByConsistencyOrMinDays = false;
  const trajectory = recordTrajectory ? [balance] : null;
  const stageTargetUsd = accountSize * (stageTargetPct / 100);

  while (calendarDays < SAFETY_MAX_DAYS) {
    const dayTrades = drawDayTrades(rng, ctx);
    const dayStartBalance = balance;
    const dailyFloor =
      dailyDdBasis === 'initial_balance'
        ? dayStartBalance - accountSize * (dailyDdPct / 100)
        : dayStartBalance * (1 - dailyDdPct / 100);

    for (let i = 0; i < dayTrades.length; i++) {
      const trade = dayTrades[i];
      const riskBase = ctx.compoundRisk ? balance : accountSize;
      const riskDollars = riskBase * (ctx.riskPct / 100);
      const pnlUsd =
        ctx.sizingMode === 'report_usd'
          ? (Number(trade?.profit) || 0) * ctx.lotMultiplier
          : (Number(trade?.r) || 0) * riskDollars;

      if (ctx.useMaeStress) {
        const maeOffset = computeTradeMaeOffset(trade, ctx, riskDollars);
        if (maeOffset < 0) {
          const equityAtMae = balance + maeOffset;
          const maeBreach =
            equityAtMae <= dailyFloor + EPS
              ? 'daily_dd'
              : equityAtMae <= overallFloor + EPS
                ? 'overall_dd'
                : null;
          if (maeBreach) {
            if (trajectory) trajectory.push(equityAtMae);
            return makeStageResult(
              false,
              maeBreach,
              calendarDays + 1,
              activeTradingDays + 1,
              equityAtMae,
              trajectory,
              delayedByConsistencyOrMinDays
            );
          }
        }
      }

      balance += pnlUsd;

      if (overallDdMode === 'intraday_trailing' && balance > hwm) {
        hwm = balance;
        overallFloor = computeOverallFloor(
          hwm,
          accountSize,
          overallDdPct,
          overallDdMode,
          trailStopAtInitial
        );
      }

      const exitBreach =
        balance <= dailyFloor + EPS
          ? 'daily_dd'
          : balance <= overallFloor + EPS
            ? 'overall_dd'
            : null;
      if (exitBreach) {
        if (trajectory) trajectory.push(balance);
        return makeStageResult(
          false,
          exitBreach,
          calendarDays + 1,
          activeTradingDays + 1,
          balance,
          trajectory,
          delayedByConsistencyOrMinDays
        );
      }
    }

    calendarDays += 1;
    if (dayTrades.length > 0) {
      activeTradingDays += 1;
    }

    const dayProfit = balance - dayStartBalance;
    if (dayProfit > maxBestDayProfit) {
      maxBestDayProfit = dayProfit;
    }

    if (overallDdMode === 'eod_trailing') {
      if (balance > hwm) {
        hwm = balance;
        overallFloor = computeOverallFloor(
          hwm,
          accountSize,
          overallDdPct,
          overallDdMode,
          trailStopAtInitial
        );
      }
      if (balance <= overallFloor + EPS) {
        if (trajectory) trajectory.push(balance);
        return makeStageResult(
          false,
          'overall_dd',
          calendarDays,
          activeTradingDays,
          balance,
          trajectory,
          delayedByConsistencyOrMinDays
        );
      }
    }

    if (trajectory) trajectory.push(balance);

    const totalProfit = balance - accountSize;
    const targetReached = totalProfit + EPS >= stageTargetUsd;
    const minDaysMet = !enforceMinDays || activeTradingDays >= minTradingDays;
    const consistencyMet =
      !enforceConsistency ||
      consistencyPct <= 0 ||
      (totalProfit > 0 && maxBestDayProfit / totalProfit <= consistencyPct / 100 + 1e-9);

    if (targetReached && minDaysMet && consistencyMet) {
      return makeStageResult(
        true,
        'passed',
        calendarDays,
        activeTradingDays,
        balance,
        trajectory,
        delayedByConsistencyOrMinDays
      );
    }

    if (targetReached && !(minDaysMet && consistencyMet)) {
      delayedByConsistencyOrMinDays = true;
    }

    if (enforceTimeLimit && maxTradingDays > 0 && calendarDays >= maxTradingDays) {
      return makeStageResult(
        false,
        'time_expired',
        calendarDays,
        activeTradingDays,
        balance,
        trajectory,
        delayedByConsistencyOrMinDays
      );
    }
  }

  return makeStageResult(
    false,
    'time_expired',
    calendarDays,
    activeTradingDays,
    balance,
    trajectory,
    delayedByConsistencyOrMinDays
  );
}

function createStageCollector(accountSize, stageTargetPct, overallDdPct) {
  return {
    runCount: 0,
    bandTrajectories: [],
    rawSamples: [],
    targetBalance: accountSize * (1 + stageTargetPct / 100),
    initialOverallFloor: accountSize * (1 - overallDdPct / 100),
  };
}

function recordStageOutcome(collector, stageResult) {
  collector.runCount += 1;
  if (!stageResult.trajectory) return;
  if (collector.bandTrajectories.length < MAX_BAND_RUNS) {
    collector.bandTrajectories.push(stageResult.trajectory);
  }
  if (collector.rawSamples.length < MAX_SAMPLE_PATHS) {
    collector.rawSamples.push({
      outcome: stageResult.reason,
      rawValues: stageResult.trajectory,
    });
  }
}

function finalizeStageData(collector) {
  const { runCount, bandTrajectories, rawSamples, targetBalance, initialOverallFloor } = collector;
  if (runCount === 0 || bandTrajectories.length === 0) {
    return {
      runCount,
      maxDay: 0,
      days: [],
      p10: [],
      p50: [],
      p90: [],
      samplePaths: [],
      targetBalance,
      initialOverallFloor,
    };
  }

  let maxDay = 0;
  for (let i = 0; i < bandTrajectories.length; i++) {
    const len = bandTrajectories[i].length - 1;
    if (len > maxDay) maxDay = len;
  }

  const days = new Array(maxDay + 1);
  const p10 = new Array(maxDay + 1);
  const p50 = new Array(maxDay + 1);
  const p90 = new Array(maxDay + 1);
  const col = new Float64Array(bandTrajectories.length);

  for (let d = 0; d <= maxDay; d++) {
    days[d] = d;
    for (let i = 0; i < bandTrajectories.length; i++) {
      const traj = bandTrajectories[i];
      col[i] = d < traj.length ? traj[d] : traj[traj.length - 1];
    }
    col.sort();
    p10[d] = pctSorted(col, 10);
    p50[d] = pctSorted(col, 50);
    p90[d] = pctSorted(col, 90);
  }

  const samplePaths = rawSamples.map((sp) => {
    const lastVal = sp.rawValues[sp.rawValues.length - 1];
    const values = new Array(maxDay + 1);
    for (let d = 0; d <= maxDay; d++) {
      values[d] = d < sp.rawValues.length ? sp.rawValues[d] : lastVal;
    }
    return {
      outcome: sp.outcome,
      values,
    };
  });

  return {
    runCount,
    maxDay,
    days,
    p10,
    p50,
    p90,
    samplePaths,
    targetBalance,
    initialOverallFloor,
  };
}

function summarizeDays(arr) {
  if (!arr || arr.length === 0) {
    return { p10: null, p50: null, p90: null, mean: null };
  }
  const sorted = sortedCopy(arr);
  return {
    p10: pctSorted(sorted, 10),
    p50: pctSorted(sorted, 50),
    p90: pctSorted(sorted, 90),
    mean: mean(arr),
  };
}

function toFiniteRuleNumber(value, fallback, min = 0) {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    String(value).trim() === ''
  ) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, num);
}

function resolveSeed(rawSeed, fallbackFn) {
  if (
    rawSeed !== null &&
    rawSeed !== undefined &&
    typeof rawSeed !== 'boolean' &&
    String(rawSeed).trim() !== '' &&
    Number.isFinite(Number(rawSeed))
  ) {
    return Number(rawSeed);
  }
  return fallbackFn();
}

function normalizeRules(rules) {
  const r = { ...DEFAULT_PROP_FIRM_RULES, ...(rules || {}) };
  return {
    ...r,
    accountSize: toFiniteRuleNumber(r.accountSize, DEFAULT_PROP_FIRM_RULES.accountSize, 100),
    steps: typeof r.steps !== 'boolean' && Number(r.steps) === 1 ? 1 : 2,
    phase1TargetPct: toFiniteRuleNumber(r.phase1TargetPct, DEFAULT_PROP_FIRM_RULES.phase1TargetPct, 0.1),
    phase2TargetPct: toFiniteRuleNumber(r.phase2TargetPct, DEFAULT_PROP_FIRM_RULES.phase2TargetPct, 0.1),
    overallDdPct: toFiniteRuleNumber(r.overallDdPct, DEFAULT_PROP_FIRM_RULES.overallDdPct, 0.1),
    dailyDdPct: toFiniteRuleNumber(r.dailyDdPct, DEFAULT_PROP_FIRM_RULES.dailyDdPct, 0.1),
    minTradingDays: Math.floor(
      toFiniteRuleNumber(r.minTradingDays, DEFAULT_PROP_FIRM_RULES.minTradingDays, 0)
    ),
    maxTradingDays: Math.floor(
      toFiniteRuleNumber(r.maxTradingDays, DEFAULT_PROP_FIRM_RULES.maxTradingDays, 0)
    ),
    consistencyPct: Math.min(
      100,
      toFiniteRuleNumber(r.consistencyPct, DEFAULT_PROP_FIRM_RULES.consistencyPct, 0)
    ),
    challengeFee: toFiniteRuleNumber(r.challengeFee, DEFAULT_PROP_FIRM_RULES.challengeFee, 0),
    refundFeeOnPass: Boolean(r.refundFeeOnPass),
    firstPayoutTargetPct: toFiniteRuleNumber(
      r.firstPayoutTargetPct,
      DEFAULT_PROP_FIRM_RULES.firstPayoutTargetPct,
      0.1
    ),
    profitSplitPct: Math.min(
      100,
      toFiniteRuleNumber(r.profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct, 0)
    ),
  };
}

/**
 * Runs a full Monte Carlo Prop Firm Challenge simulation (Phase 1 -> Phase 2 -> Funded First Payout).
 * @param {Object} input - Parsed dataset or worker payload ({ calendarDayBlocks, flatTrades/trades, hasTimestamps, hasMae, detectedRisk })
 * @param {Object} rules - Custom prop firm rules
 * @param {Object} config - Simulation configuration
 * @param {Function} [onProgress] - Optional callback (completed, total, stageLabel)
 */
export function runPropFirmSimulation(input, rules = DEFAULT_PROP_FIRM_RULES, config = {}, onProgress = null) {
  const calendarDayBlocks = Array.isArray(input?.calendarDayBlocks) ? input.calendarDayBlocks : [];
  const rawFlat = Array.isArray(input?.flatTrades)
    ? input.flatTrades
    : Array.isArray(input?.trades)
      ? input.trades
      : [];
  const flatTrades =
    rawFlat.length > 0
      ? rawFlat
      : calendarDayBlocks.flatMap((d) => (Array.isArray(d?.trades) ? d.trades : []));

  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const useDayBlocks =
    input?.hasTimestamps !== false && !cfg.forceManualTradesPerDay && calendarDayBlocks.length > 0;

  if (!input || (!useDayBlocks && flatTrades.length === 0) || (useDayBlocks && calendarDayBlocks.length === 0)) {
    throw new Error('No trades or calendar day blocks available for prop firm simulation.');
  }

  const r = normalizeRules(rules);
  const iterations = Math.max(1, Math.floor(Number(cfg.iterations) || DEFAULT_CONFIG.iterations));
  const seed = resolveSeed(cfg.seed, () => Date.now());
  const rng = createRng(seed);

  const ctx = {
    useDayBlocks,
    calendarDayBlocks,
    flatTrades,
    avgTradesPerDayFallback: Math.max(0.1, Number(cfg.avgTradesPerDayFallback) || 2),
    sizingMode: cfg.sizingMode === 'report_usd' ? 'report_usd' : 'risk_pct',
    riskPct: Math.max(0.01, Number(cfg.riskPct) || 1.0),
    compoundRisk: Boolean(cfg.compoundRisk),
    lotMultiplier: Math.max(0.01, Number(cfg.lotMultiplier) || 1.0),
    hasMae: Boolean(input?.hasMae),
    useMaeStress: Boolean(cfg.useMaeStress),
    syntheticMaeR: Math.max(0, Number(cfg.syntheticMaeR) || 0),
    fallbackOneRUsd: resolveFallbackOneRUsd(input, flatTrades),
  };

  let phase1Passes = 0;
  let phase2Passes = 0;
  let evalPasses = 0;
  let firstPayoutPasses = 0;

  let evalDailyDd = 0;
  let evalOverallDd = 0;
  let evalTimeExpired = 0;
  let fundedDailyDd = 0;
  let fundedOverallDd = 0;
  let fundedTimeExpired = 0;
  let consistencyDelayedCount = 0;

  const evalPassDays = [];
  const p1PassDays = [];
  const p2PassDays = [];
  const fundedPayoutDays = [];
  const cashflows = new Float64Array(iterations);

  const p1Collector = createStageCollector(r.accountSize, r.phase1TargetPct, r.overallDdPct);
  const p2Collector =
    r.steps === 2 ? createStageCollector(r.accountSize, r.phase2TargetPct, r.overallDdPct) : null;
  const fundedCollector = createStageCollector(r.accountSize, r.firstPayoutTargetPct, r.overallDdPct);

  const p1Spec = {
    stageTargetPct: r.phase1TargetPct,
    enforceTimeLimit: true,
    enforceMinDays: true,
    enforceConsistency: true,
  };
  const p2Spec = {
    stageTargetPct: r.phase2TargetPct,
    enforceTimeLimit: true,
    enforceMinDays: true,
    enforceConsistency: true,
  };
  const fundedSpec = {
    stageTargetPct: r.firstPayoutTargetPct,
    enforceTimeLimit: false,
    enforceMinDays: false,
    enforceConsistency: true,
  };

  for (let i = 0; i < iterations; i++) {
    let runDelayed = false;

    const p1Res = simulateStage(rng, r, p1Spec, ctx, p1Collector.bandTrajectories.length < MAX_BAND_RUNS);
    recordStageOutcome(p1Collector, p1Res);
    if (p1Res.delayedByConsistencyOrMinDays) runDelayed = true;

    if (!p1Res.passed) {
      if (p1Res.reason === 'daily_dd') evalDailyDd += 1;
      else if (p1Res.reason === 'overall_dd') evalOverallDd += 1;
      else evalTimeExpired += 1;
      cashflows[i] = -r.challengeFee;
      if (runDelayed) consistencyDelayedCount += 1;
    } else {
      phase1Passes += 1;
      p1PassDays.push(p1Res.calendarDays);

      let evalOk = true;
      let totalEvalDays = p1Res.calendarDays;

      if (r.steps === 2) {
        const p2Res = simulateStage(
          rng,
          r,
          p2Spec,
          ctx,
          p2Collector.bandTrajectories.length < MAX_BAND_RUNS
        );
        recordStageOutcome(p2Collector, p2Res);
        if (p2Res.delayedByConsistencyOrMinDays) runDelayed = true;

        if (!p2Res.passed) {
          evalOk = false;
          if (p2Res.reason === 'daily_dd') evalDailyDd += 1;
          else if (p2Res.reason === 'overall_dd') evalOverallDd += 1;
          else evalTimeExpired += 1;
          cashflows[i] = -r.challengeFee;
          if (runDelayed) consistencyDelayedCount += 1;
        } else {
          phase2Passes += 1;
          p2PassDays.push(p2Res.calendarDays);
          totalEvalDays += p2Res.calendarDays;
        }
      }

      if (evalOk) {
        evalPasses += 1;
        evalPassDays.push(totalEvalDays);

        const fundedRes = simulateStage(
          rng,
          r,
          fundedSpec,
          ctx,
          fundedCollector.bandTrajectories.length < MAX_BAND_RUNS
        );
        recordStageOutcome(fundedCollector, fundedRes);
        if (fundedRes.delayedByConsistencyOrMinDays) runDelayed = true;
        if (runDelayed) consistencyDelayedCount += 1;

        if (!fundedRes.passed) {
          if (fundedRes.reason === 'daily_dd') fundedDailyDd += 1;
          else if (fundedRes.reason === 'overall_dd') fundedOverallDd += 1;
          else fundedTimeExpired += 1;
          cashflows[i] = -r.challengeFee;
        } else {
          firstPayoutPasses += 1;
          fundedPayoutDays.push(fundedRes.calendarDays);
          const fundedProfit = fundedRes.finalBalance - r.accountSize;
          const refund = r.refundFeeOnPass ? r.challengeFee : 0;
          cashflows[i] = -r.challengeFee + refund + fundedProfit * (r.profitSplitPct / 100);
        }
      }
    }

    if (onProgress && ((i + 1) % 250 === 0 || i + 1 === iterations)) {
      onProgress(i + 1, iterations, 'Simulating');
    }
  }

  const evalBreaches = evalDailyDd + evalOverallDd + evalTimeExpired;
  const fundedBreaches = fundedDailyDd + fundedOverallDd + fundedTimeExpired;
  const expectedValueUsd = mean(cashflows);
  const evRoiPct = r.challengeFee > 0 ? (expectedValueUsd / r.challengeFee) * 100 : 0;

  const evalDaysStats = summarizeDays(evalPassDays);

  return {
    rules: r,
    config: {
      iterations,
      sizingMode: ctx.sizingMode,
      riskPct: ctx.riskPct,
      compoundRisk: ctx.compoundRisk,
      lotMultiplier: ctx.lotMultiplier,
      avgTradesPerDayFallback: ctx.avgTradesPerDayFallback,
      useDayBlocks: ctx.useDayBlocks,
      useMaeStress: ctx.useMaeStress,
      syntheticMaeR: ctx.syntheticMaeR,
      seed,
    },
    summary: {
      iterations,
      phase1PassRate: (phase1Passes / iterations) * 100,
      phase2PassRate: r.steps === 2 ? (phase1Passes > 0 ? (phase2Passes / phase1Passes) * 100 : 0) : null,
      fundedPassRate: (evalPasses / iterations) * 100,
      firstPayoutRate: (firstPayoutPasses / iterations) * 100,
      fundedToPayoutRate: evalPasses > 0 ? (firstPayoutPasses / evalPasses) * 100 : 0,
      breachBreakdown: {
        evaluation: {
          total: evalBreaches,
          daily_dd: { count: evalDailyDd, pct: (evalDailyDd / iterations) * 100 },
          overall_dd: { count: evalOverallDd, pct: (evalOverallDd / iterations) * 100 },
          time_expired: { count: evalTimeExpired, pct: (evalTimeExpired / iterations) * 100 },
        },
        funded: {
          total: fundedBreaches,
          daily_dd: { count: fundedDailyDd, pct: (fundedDailyDd / iterations) * 100 },
          overall_dd: { count: fundedOverallDd, pct: (fundedOverallDd / iterations) * 100 },
          time_expired: { count: fundedTimeExpired, pct: (fundedTimeExpired / iterations) * 100 },
        },
        overall: {
          daily_dd: {
            count: evalDailyDd + fundedDailyDd,
            pct: ((evalDailyDd + fundedDailyDd) / iterations) * 100,
          },
          overall_dd: {
            count: evalOverallDd + fundedOverallDd,
            pct: ((evalOverallDd + fundedOverallDd) / iterations) * 100,
          },
          time_expired: {
            count: evalTimeExpired + fundedTimeExpired,
            pct: ((evalTimeExpired + fundedTimeExpired) / iterations) * 100,
          },
        },
      },
      daysToPass: {
        ...evalDaysStats,
        phase1P50: p1PassDays.length > 0 ? pctSorted(sortedCopy(p1PassDays), 50) : null,
        phase2P50:
          r.steps === 2 && p2PassDays.length > 0 ? pctSorted(sortedCopy(p2PassDays), 50) : null,
        fundedP50: fundedPayoutDays.length > 0 ? pctSorted(sortedCopy(fundedPayoutDays), 50) : null,
      },
      consistencyDelayedCount,
      expectedValueUsd,
      evRoiPct,
    },
    stages: {
      phase1: finalizeStageData(p1Collector),
      phase2: p2Collector ? finalizeStageData(p2Collector) : null,
      funded: finalizeStageData(fundedCollector),
    },
  };
}

/**
 * Runs Prop Firm simulations across multiple riskPct levels using common random numbers.
 * @param {Object} input - Parsed dataset or worker payload
 * @param {Object} rules - Custom prop firm rules
 * @param {Object} config - Simulation configuration including riskSweepLevels
 * @param {Function} [onProgress] - Optional callback (completed, total, stageLabel)
 */
export function runPropFirmRiskSweep(
  input,
  rules = DEFAULT_PROP_FIRM_RULES,
  config = {},
  onProgress = null
) {
  const levels =
    Array.isArray(config?.riskSweepLevels) && config.riskSweepLevels.length > 0
      ? config.riskSweepLevels
      : DEFAULT_CONFIG.riskSweepLevels;

  const iterations = Math.max(1, Math.floor(Number(config?.iterations) || DEFAULT_CONFIG.iterations));
  const sharedSeed = resolveSeed(config?.seed, () => Date.now());
  const totalWork = levels.length * iterations;
  const rows = [];

  for (let idx = 0; idx < levels.length; idx++) {
    const riskPct = Number(levels[idx]);
    const sim = runPropFirmSimulation(
      input,
      rules,
      {
        ...config,
        iterations,
        sizingMode: 'risk_pct',
        riskPct,
        seed: sharedSeed,
      },
      onProgress
        ? (completed) => {
            onProgress(idx * iterations + completed, totalWork, `Risk ${riskPct}%`);
          }
        : null
    );

    rows.push({
      riskPct: sim.config.riskPct,
      fundedPassRate: sim.summary.fundedPassRate,
      firstPayoutRate: sim.summary.firstPayoutRate,
      phase1PassRate: sim.summary.phase1PassRate,
      dailyDdRate: sim.summary.breachBreakdown.overall.daily_dd.pct,
      overallDdRate: sim.summary.breachBreakdown.overall.overall_dd.pct,
      timeExpiredRate: sim.summary.breachBreakdown.overall.time_expired.pct,
      medianDays: sim.summary.daysToPass.p50,
      expectedValueUsd: sim.summary.expectedValueUsd,
      evRoiPct: sim.summary.evRoiPct,
    });
  }

  return rows;
}
