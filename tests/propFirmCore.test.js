import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTradesFromRows } from '../src/tradeFileParser.js';
import {
  DEFAULT_PROP_FIRM_RULES,
  computeOverallFloor,
  runPropFirmSimulation,
  runPropFirmRiskSweep,
} from '../src/propFirmCore.js';

function makeTrade(r, profit = r * 1000, mae = null) {
  return { r, profit, mae };
}

function makeDayBlock(dateKey, trades) {
  const netProfitUsd = trades.reduce((sum, t) => sum + (t.profit || 0), 0);
  const netR = trades.reduce((sum, t) => sum + (t.r || 0), 0);
  return {
    dateKey,
    trades,
    tradeCount: trades.length,
    netProfitUsd,
    netR,
    isTradingDay: trades.length > 0,
  };
}

test('DEFAULT_PROP_FIRM_RULES exposes expected default values', () => {
  assert.equal(DEFAULT_PROP_FIRM_RULES.accountSize, 100000);
  assert.equal(DEFAULT_PROP_FIRM_RULES.steps, 2);
  assert.equal(DEFAULT_PROP_FIRM_RULES.phase1TargetPct, 8);
  assert.equal(DEFAULT_PROP_FIRM_RULES.phase2TargetPct, 5);
  assert.equal(DEFAULT_PROP_FIRM_RULES.overallDdPct, 10);
  assert.equal(DEFAULT_PROP_FIRM_RULES.overallDdMode, 'static');
  assert.equal(DEFAULT_PROP_FIRM_RULES.trailStopAtInitial, false);
  assert.equal(DEFAULT_PROP_FIRM_RULES.dailyDdPct, 5);
  assert.equal(DEFAULT_PROP_FIRM_RULES.dailyDdBasis, 'prev_day_balance');
  assert.equal(DEFAULT_PROP_FIRM_RULES.minTradingDays, 4);
  assert.equal(DEFAULT_PROP_FIRM_RULES.maxTradingDays, 30);
  assert.equal(DEFAULT_PROP_FIRM_RULES.consistencyPct, 0);
  assert.equal(DEFAULT_PROP_FIRM_RULES.challengeFee, 549);
  assert.equal(DEFAULT_PROP_FIRM_RULES.refundFeeOnPass, true);
  assert.equal(DEFAULT_PROP_FIRM_RULES.firstPayoutTargetPct, 4);
  assert.equal(DEFAULT_PROP_FIRM_RULES.profitSplitPct, 80);
});

test('computeOverallFloor handles static, eod_trailing, intraday_trailing, and trailStopAtInitial', () => {
  assert.equal(computeOverallFloor(105000, 100000, 10, 'static', false), 90000);
  assert.equal(computeOverallFloor(112000, 100000, 10, 'static', true), 90000);

  assert.equal(computeOverallFloor(105000, 100000, 10, 'eod_trailing', false), 95000);
  assert.equal(computeOverallFloor(105000, 100000, 10, 'intraday_trailing', false), 95000);

  assert.equal(computeOverallFloor(112000, 100000, 10, 'eod_trailing', false), 102000);
  assert.equal(computeOverallFloor(112000, 100000, 10, 'eod_trailing', true), 100000);
  assert.equal(computeOverallFloor(112000, 100000, 10, 'intraday_trailing', true), 100000);
});

test('dailyDdBasis initial_balance vs prev_day_balance reset at 00:00 UTC+0', () => {
  // Day block A: +$4,000 (+4R), Day block B: -$5,100 (-5.1R)
  const dayPlus4k = makeDayBlock('2026-01-01', [makeTrade(4, 4000)]);
  const dayMinus5100 = makeDayBlock('2026-01-02', [makeTrade(-5.1, -5100)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [dayPlus4k, dayMinus5100],
    flatTrades: [dayPlus4k.trades[0], dayMinus5100.trades[0]],
  };

  const baseRules = {
    ...DEFAULT_PROP_FIRM_RULES,
    steps: 1,
    phase1TargetPct: 20,
    overallDdPct: 50,
    overallDdMode: 'static',
    dailyDdPct: 5,
    minTradingDays: 0,
    maxTradingDays: 2,
    consistencyPct: 0,
  };

  const simConfig = {
    iterations: 200,
    sizingMode: 'risk_pct',
    riskPct: 1,
    seed: 12345,
  };

  const initialRes = runPropFirmSimulation(
    input,
    { ...baseRules, dailyDdBasis: 'initial_balance' },
    simConfig
  );
  const prevDayRes = runPropFirmSimulation(
    input,
    { ...baseRules, dailyDdBasis: 'prev_day_balance' },
    simConfig
  );

  // Under initial_balance: [dayPlus4k, dayMinus5100] breaches daily_dd on Day 2 (104000 - 5100 = 98900 <= 99000).
  // Under prev_day_balance: [dayPlus4k, dayMinus5100] survives Day 2 (98900 > 98800).
  assert.ok(
    initialRes.summary.breachBreakdown.evaluation.daily_dd.pct >
      prevDayRes.summary.breachBreakdown.evaluation.daily_dd.pct + 15
  );

  // Confirm in prev_day_balance samplePaths that [100000, 104000, 98900] survives as time_expired
  const survivedPath = prevDayRes.stages.phase1.samplePaths.find(
    (p) => p.values[1] === 104000 && p.values[2] === 98900
  );
  assert.ok(survivedPath, 'Expected a prev_day_balance sample path [100000, 104000, 98900]');
  assert.equal(survivedPath.outcome, 'time_expired');

  // Confirm in initial_balance samplePaths that [100000, 104000, 98900] breaches daily_dd
  const breachedPath = initialRes.stages.phase1.samplePaths.find(
    (p) => p.values[1] === 104000 && p.values[2] === 98900
  );
  assert.ok(breachedPath, 'Expected an initial_balance sample path [100000, 104000, 98900]');
  assert.equal(breachedPath.outcome, 'daily_dd');
});

test('minTradingDays and consistencyPct delay pass and allow subsequent daily_dd breach', () => {
  const dayPlus10k = makeDayBlock('2026-01-01', [makeTrade(10, 10000)]);
  const dayMinus6k = makeDayBlock('2026-01-02', [makeTrade(-6, -6000)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [dayPlus10k, dayMinus6k],
    flatTrades: [dayPlus10k.trades[0], dayMinus6k.trades[0]],
  };

  // Part A: minTradingDays = 4 delays Day-1 +10% pass; Day-2 -6% causes daily_dd breach
  const minDaysRes = runPropFirmSimulation(
    input,
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 8,
      overallDdPct: 20,
      dailyDdPct: 5,
      minTradingDays: 4,
      maxTradingDays: 10,
      consistencyPct: 0,
    },
    { iterations: 300, sizingMode: 'risk_pct', riskPct: 1, seed: 7 }
  );

  assert.ok(minDaysRes.summary.consistencyDelayedCount > 0);
  const minDaysBreachedAfterHit = minDaysRes.stages.phase1.samplePaths.find(
    (p) => p.values[1] === 110000 && p.outcome === 'daily_dd'
  );
  assert.ok(minDaysBreachedAfterHit, 'Run hitting +10% on Day 1 must not pass and can breach daily_dd later');
  if (minDaysRes.summary.daysToPass.p10 !== null) {
    assert.ok(minDaysRes.summary.daysToPass.p10 >= 4);
  }

  // Part B: consistencyPct = 35 delays Day-1 +10% pass (100% > 35%); Day-2 -6% causes daily_dd breach
  const consistencyRes = runPropFirmSimulation(
    input,
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 8,
      overallDdPct: 20,
      dailyDdPct: 5,
      minTradingDays: 1,
      maxTradingDays: 10,
      consistencyPct: 35,
    },
    { iterations: 300, sizingMode: 'risk_pct', riskPct: 1, seed: 11 }
  );

  assert.ok(consistencyRes.summary.consistencyDelayedCount > 0);
  const consistencyBreachedAfterHit = consistencyRes.stages.phase1.samplePaths.find(
    (p) => p.values[1] === 110000 && p.outcome === 'daily_dd'
  );
  assert.ok(consistencyBreachedAfterHit, 'Run violating consistencyPct on Day 1 must continue and can breach later');
});

test('intraday_trailing breaches overall_dd on intrabar reversal while eod_trailing survives', () => {
  // Single day block: Trade 1 (+4R = +$4,000), Trade 2 (-6R = -$6,000), EOD balance = $98,000
  const reversalDay = makeDayBlock('2026-01-01', [makeTrade(4, 4000), makeTrade(-6, -6000)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [reversalDay],
    flatTrades: reversalDay.trades,
  };

  const baseRules = {
    ...DEFAULT_PROP_FIRM_RULES,
    steps: 1,
    phase1TargetPct: 10,
    overallDdPct: 5,
    dailyDdPct: 20,
    minTradingDays: 1,
    maxTradingDays: 1,
  };

  const intradayRes = runPropFirmSimulation(
    input,
    { ...baseRules, overallDdMode: 'intraday_trailing' },
    { iterations: 20, sizingMode: 'risk_pct', riskPct: 1, seed: 1 }
  );
  const eodRes = runPropFirmSimulation(
    input,
    { ...baseRules, overallDdMode: 'eod_trailing' },
    { iterations: 20, sizingMode: 'risk_pct', riskPct: 1, seed: 1 }
  );

  // Intraday HWM reaches 104,000 -> floor 99,000 -> Trade 2 ends at 98,000 <= 99,000 -> overall_dd
  assert.equal(intradayRes.summary.breachBreakdown.evaluation.overall_dd.pct, 100);
  // EOD checks HWM at end of day -> floor stays 95,000 -> 98,000 > 95,000 -> expires at maxTradingDays = 1
  assert.equal(eodRes.summary.breachBreakdown.evaluation.overall_dd.pct, 0);
  assert.equal(eodRes.summary.breachBreakdown.evaluation.time_expired.pct, 100);
});

test('calendar days (maxTradingDays) vs active days (minTradingDays) causes time_expired', () => {
  const activeDay = makeDayBlock('2026-01-01', [makeTrade(0.5, 500)]);
  const emptyDays = Array.from({ length: 9 }, (_, i) =>
    makeDayBlock(`2026-01-0${i + 2}`, [])
  );

  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [activeDay, ...emptyDays],
    flatTrades: activeDay.trades,
  };

  const res = runPropFirmSimulation(
    input,
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 8,
      minTradingDays: 6,
      maxTradingDays: 5,
    },
    { iterations: 100, sizingMode: 'risk_pct', riskPct: 1, seed: 99 }
  );

  assert.equal(res.summary.phase1PassRate, 0);
  assert.equal(res.summary.fundedPassRate, 0);
  assert.equal(res.summary.breachBreakdown.evaluation.time_expired.count, 100);
  assert.equal(res.summary.breachBreakdown.evaluation.time_expired.pct, 100);
});

test('timestamp-less fallback (hasTimestamps: false) with avgTradesPerDayFallback is deterministic', () => {
  const flatTrades = [
    makeTrade(2.0, 200),
    makeTrade(-1.0, -100),
    makeTrade(1.5, 150),
    makeTrade(-1.0, -100),
    makeTrade(2.5, 250),
  ];

  const input = {
    hasTimestamps: false,
    hasMae: false,
    calendarDayBlocks: [],
    flatTrades,
  };

  const config = {
    iterations: 200,
    sizingMode: 'risk_pct',
    riskPct: 1,
    avgTradesPerDayFallback: 3,
    seed: 20261201,
  };

  const resA = runPropFirmSimulation(input, DEFAULT_PROP_FIRM_RULES, config);
  const resB = runPropFirmSimulation(input, DEFAULT_PROP_FIRM_RULES, config);

  assert.deepEqual(resA.summary, resB.summary);
  assert.ok(Number.isFinite(resA.summary.fundedPassRate));
  assert.ok(Number.isFinite(resA.summary.firstPayoutRate));
  assert.ok(Number.isFinite(resA.summary.expectedValueUsd));
  assert.ok(resA.summary.phase1PassRate > 0);
});

test('2-Step + Funded Stage EV, per-stage bands/samplePaths, and runPropFirmRiskSweep', () => {
  const winningDay = makeDayBlock('2026-01-01', [makeTrade(2.0, 2000)]);
  const smallLossDay = makeDayBlock('2026-01-02', [makeTrade(-0.5, -500)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [winningDay, winningDay, smallLossDay],
    flatTrades: [...winningDay.trades, ...winningDay.trades, ...smallLossDay.trades],
  };

  const rules = {
    ...DEFAULT_PROP_FIRM_RULES,
    accountSize: 100000,
    steps: 2,
    phase1TargetPct: 8,
    phase2TargetPct: 5,
    overallDdPct: 10,
    dailyDdPct: 5,
    minTradingDays: 2,
    maxTradingDays: 30,
    challengeFee: 500,
    refundFeeOnPass: true,
    firstPayoutTargetPct: 4,
    profitSplitPct: 80,
  };

  let progressCalls = 0;
  const res = runPropFirmSimulation(
    input,
    rules,
    { iterations: 300, sizingMode: 'risk_pct', riskPct: 1.0, seed: 555 },
    (completed, total, stageLabel) => {
      progressCalls += 1;
      assert.ok(completed <= total);
      assert.equal(typeof stageLabel, 'string');
    }
  );

  assert.ok(progressCalls >= 1);
  assert.ok(res.summary.firstPayoutRate <= res.summary.fundedPassRate);
  assert.ok(res.summary.fundedPassRate <= res.summary.phase1PassRate);
  assert.ok(res.summary.firstPayoutRate > 0);
  assert.ok(res.summary.expectedValueUsd > 0);
  assert.ok(
    Math.abs(res.summary.evRoiPct - (res.summary.expectedValueUsd / rules.challengeFee) * 100) < 1e-9
  );
  assert.ok(res.summary.daysToPass.p50 >= 2);

  for (const stageKey of ['phase1', 'phase2', 'funded']) {
    const stage = res.stages[stageKey];
    assert.ok(stage, `Expected stages.${stageKey} to exist`);
    assert.ok(Array.isArray(stage.days) && stage.days.length >= 2);
    assert.equal(stage.p10.length, stage.days.length);
    assert.equal(stage.p50.length, stage.days.length);
    assert.equal(stage.p90.length, stage.days.length);
    assert.ok(stage.samplePaths.length > 0 && stage.samplePaths.length <= 40);
    assert.equal(stage.samplePaths[0].values.length, stage.days.length);
  }

  const sweepLevels = [0.5, 1.0, 2.0];
  let sweepProgressCalls = 0;
  const sweep = runPropFirmRiskSweep(
    input,
    rules,
    { iterations: 150, riskSweepLevels: sweepLevels, seed: 555 },
    () => {
      sweepProgressCalls += 1;
    }
  );

  assert.ok(sweepProgressCalls >= sweepLevels.length);
  assert.equal(sweep.length, sweepLevels.length);
  sweep.forEach((row, idx) => {
    assert.equal(row.riskPct, sweepLevels[idx]);
    assert.ok(Number.isFinite(row.fundedPassRate));
    assert.ok(Number.isFinite(row.firstPayoutRate));
    assert.ok(Number.isFinite(row.phase1PassRate));
    assert.ok(Number.isFinite(row.dailyDdRate));
    assert.ok(Number.isFinite(row.overallDdRate));
    assert.ok(Number.isFinite(row.expectedValueUsd));
  });
});

test('MAE stress (real and synthetic) and report_usd sizing plus empty input validation', () => {
  // Real MAE stress: trade closes at +$2,000 (+2R), but had intrabar MAE of -$6,000 (-6R)
  const realMaeDay = makeDayBlock('2026-01-01', [{ r: 2, profit: 2000, mae: -6000 }]);
  const realMaeRes = runPropFirmSimulation(
    {
      hasTimestamps: true,
      hasMae: true,
      calendarDayBlocks: [realMaeDay],
      flatTrades: realMaeDay.trades,
    },
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 8,
      dailyDdPct: 5,
      overallDdPct: 10,
      minTradingDays: 1,
      maxTradingDays: 10,
    },
    {
      iterations: 20,
      sizingMode: 'report_usd',
      lotMultiplier: 1,
      useMaeStress: true,
      seed: 1,
    }
  );
  assert.equal(realMaeRes.summary.breachBreakdown.evaluation.daily_dd.pct, 100);

  // Synthetic MAE stress when hasMae is false: trade closes +1R, balance starts near floor via -4.8R loss first
  const synthDay = makeDayBlock('2026-01-01', [makeTrade(-4.8, -480), makeTrade(1.0, 100)]);
  const synthRes = runPropFirmSimulation(
    {
      hasTimestamps: true,
      hasMae: false,
      calendarDayBlocks: [synthDay],
      flatTrades: synthDay.trades,
    },
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 8,
      dailyDdPct: 5,
      overallDdPct: 10,
      minTradingDays: 1,
      maxTradingDays: 5,
    },
    {
      iterations: 20,
      sizingMode: 'risk_pct',
      riskPct: 1,
      useMaeStress: true,
      syntheticMaeR: 0.5,
      seed: 1,
    }
  );
  // After Trade 1 (-4.8%), balance = 95,200; Trade 2 synthetic MAE (-0.5%) hits 94,700 <= 95,000 -> daily_dd!
  assert.equal(synthRes.summary.breachBreakdown.evaluation.daily_dd.pct, 100);

  // Empty input throws
  assert.throws(() => runPropFirmSimulation(null, DEFAULT_PROP_FIRM_RULES, {}), /No trades/i);
  assert.throws(
    () => runPropFirmSimulation({ hasTimestamps: false, calendarDayBlocks: [], flatTrades: [] }),
    /No trades/i
  );
});

test('integrates directly with tradeFileParser dataset and supports 1-step + forceManualTradesPerDay', () => {
  const rows = [
    ['Positions'],
    ['Time', 'Position', 'Symbol', 'Type', 'Volume', 'Price', 'S / L', 'T / P', 'Time', 'Price', 'Commission', 'Swap', 'Profit'],
    ['2026.01.05 10:00:00', '1', 'XAUUSD', 'buy', '1.00', '2650', '2640', '2670', '2026.01.05 12:00:00', '2670', '0', '0', '2000'],
    ['2026.01.06 10:00:00', '2', 'XAUUSD', 'buy', '1.00', '2650', '2640', '2670', '2026.01.06 12:00:00', '2640', '0', '0', '-1000'],
    ['2026.01.08 10:00:00', '3', 'XAUUSD', 'buy', '1.00', '2650', '2640', '2670', '2026.01.08 12:00:00', '2670', '0', '0', '2000'],
  ];
  const ds = extractTradesFromRows(rows, 'mt5-positions.html');
  assert.equal(ds.hasTimestamps, true);
  assert.equal(ds.calendarDayBlocks.length, 4); // Jan 5, 6 (active), 7 (empty), 8 (active)

  const res1Step = runPropFirmSimulation(
    ds,
    { ...DEFAULT_PROP_FIRM_RULES, steps: 1, minTradingDays: 2, maxTradingDays: 30 },
    { iterations: 100, sizingMode: 'risk_pct', riskPct: 1, forceManualTradesPerDay: true, avgTradesPerDayFallback: 2, seed: 42 }
  );

  assert.equal(res1Step.summary.phase2PassRate, null);
  assert.equal(res1Step.stages.phase2, null);
  assert.equal(res1Step.config.useDayBlocks, false);
  assert.ok(res1Step.summary.fundedPassRate === res1Step.summary.phase1PassRate);
});

test('normalizeRules ignores blank/null/boolean numeric fields, caps consistencyPct at 100, and respects explicit 0', () => {
  const day = makeDayBlock('2026-01-01', [makeTrade(2, 2000), makeTrade(-1, -1000)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [day],
    flatTrades: day.trades,
  };

  const blankRes = runPropFirmSimulation(
    input,
    {
      accountSize: '',
      steps: true,
      phase1TargetPct: null,
      phase2TargetPct: '  ',
      overallDdPct: false,
      dailyDdPct: '',
      minTradingDays: '',
      maxTradingDays: null,
      consistencyPct: 150,
      challengeFee: false,
      firstPayoutTargetPct: '',
      profitSplitPct: '',
    },
    { iterations: 10, seed: 42 }
  );

  assert.equal(blankRes.rules.accountSize, DEFAULT_PROP_FIRM_RULES.accountSize);
  assert.equal(blankRes.rules.steps, DEFAULT_PROP_FIRM_RULES.steps);
  assert.equal(blankRes.rules.phase1TargetPct, DEFAULT_PROP_FIRM_RULES.phase1TargetPct);
  assert.equal(blankRes.rules.phase2TargetPct, DEFAULT_PROP_FIRM_RULES.phase2TargetPct);
  assert.equal(blankRes.rules.overallDdPct, DEFAULT_PROP_FIRM_RULES.overallDdPct);
  assert.equal(blankRes.rules.dailyDdPct, DEFAULT_PROP_FIRM_RULES.dailyDdPct);
  assert.equal(blankRes.rules.minTradingDays, DEFAULT_PROP_FIRM_RULES.minTradingDays);
  assert.equal(blankRes.rules.maxTradingDays, DEFAULT_PROP_FIRM_RULES.maxTradingDays);
  assert.equal(blankRes.rules.consistencyPct, 100);
  assert.equal(blankRes.rules.challengeFee, DEFAULT_PROP_FIRM_RULES.challengeFee);
  assert.equal(blankRes.rules.firstPayoutTargetPct, DEFAULT_PROP_FIRM_RULES.firstPayoutTargetPct);
  assert.equal(blankRes.rules.profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);

  const explicitZeroRes = runPropFirmSimulation(
    input,
    {
      minTradingDays: 0,
      maxTradingDays: 0,
      consistencyPct: 0,
      challengeFee: 0,
      profitSplitPct: 0,
    },
    { iterations: 10, seed: 42 }
  );
  assert.equal(explicitZeroRes.rules.minTradingDays, 0);
  assert.equal(explicitZeroRes.rules.maxTradingDays, 0);
  assert.equal(explicitZeroRes.rules.consistencyPct, 0);
  assert.equal(explicitZeroRes.rules.challengeFee, 0);
  assert.equal(explicitZeroRes.rules.profitSplitPct, 0);
});

test('seed ignores blank/null/boolean values (preserving explicit 0) and runPropFirmRiskSweep records clamped riskPct', () => {
  const day = makeDayBlock('2026-01-01', [makeTrade(2, 2000), makeTrade(-1, -1000)]);
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [day],
    flatTrades: day.trades,
  };

  for (const invalidSeed of ['', '   ', null, false, true]) {
    const res = runPropFirmSimulation(input, DEFAULT_PROP_FIRM_RULES, {
      iterations: 5,
      seed: invalidSeed,
    });
    assert.notEqual(res.config.seed, 0);
    assert.notEqual(res.config.seed, 1);
    assert.ok(Number.isFinite(res.config.seed));
  }

  const zeroSeedRes = runPropFirmSimulation(input, DEFAULT_PROP_FIRM_RULES, {
    iterations: 5,
    seed: 0,
  });
  assert.equal(zeroSeedRes.config.seed, 0);

  const sweep = runPropFirmRiskSweep(
    input,
    { ...DEFAULT_PROP_FIRM_RULES, steps: 1 },
    { iterations: 10, riskSweepLevels: [0.001, 0, 1.5], seed: '' }
  );
  assert.equal(sweep.length, 3);
  assert.equal(sweep[0].riskPct, 0.01);
  assert.equal(sweep[1].riskPct, 1.0);
  assert.equal(sweep[2].riskPct, 1.5);
});

test('PRNG avoids 32-step cycle degeneracy on sparse >32-day calendar block pools', () => {
  // Sparse pool of 120 calendar days: 12 active days (+2R / -1R) and 108 flat days.
  // A period-32 PRNG locks onto a tiny repeating subset (making p10 === p90 and artificial 100% pass).
  const blocks = [];
  for (let i = 0; i < 120; i++) {
    const dateKey = `2025-01-${String((i % 28) + 1).padStart(2, '0')}`;
    if (i % 10 === 0) {
      const r = i % 20 === 0 ? 1.8 : -1.0;
      blocks.push(makeDayBlock(dateKey, [makeTrade(r, r * 1000)]));
    } else {
      blocks.push(makeDayBlock(dateKey, []));
    }
  }
  const input = {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: blocks,
    flatTrades: blocks.flatMap((b) => b.trades),
  };

  const res = runPropFirmSimulation(
    input,
    {
      ...DEFAULT_PROP_FIRM_RULES,
      steps: 1,
      phase1TargetPct: 6,
      overallDdPct: 6,
      dailyDdPct: 4,
      minTradingDays: 2,
      maxTradingDays: 0,
    },
    { iterations: 300, riskPct: 1.5, seed: 20261201 }
  );

  assert.ok(res.summary.phase1PassRate > 0 && res.summary.phase1PassRate < 100, `expected realistic mixed pass rate, got ${res.summary.phase1PassRate}`);
  assert.ok(res.summary.daysToPass.p10 < res.summary.daysToPass.p90, `expected non-degenerate day variance, got p10=${res.summary.daysToPass.p10}, p90=${res.summary.daysToPass.p90}`);
});

