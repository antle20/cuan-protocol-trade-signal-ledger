import test from 'node:test';
import assert from 'node:assert/strict';
import { handleWorkerMessage } from '../src/propFirmWorker.js';
import { createPropFirmRunner, CancelledError } from '../src/propFirmWorkerClient.js';
import { DEFAULT_PROP_FIRM_RULES } from '../src/propFirmCore.js';

function makeSampleInput() {
  const day1 = {
    dateKey: '2026-01-01',
    trades: [{ r: 1.5, profit: 1500, mae: null }],
    tradeCount: 1,
    netProfitUsd: 1500,
    netR: 1.5,
    isTradingDay: true,
  };
  const day2 = {
    dateKey: '2026-01-02',
    trades: [{ r: -0.5, profit: -500, mae: null }],
    tradeCount: 1,
    netProfitUsd: -500,
    netR: -0.5,
    isTradingDay: true,
  };
  return {
    hasTimestamps: true,
    hasMae: false,
    calendarDayBlocks: [day1, day2],
    flatTrades: [...day1.trades, ...day2.trades],
  };
}

function createMockWorker() {
  return {
    onmessage: null,
    onerror: null,
    terminated: false,
    terminateCalls: 0,
    postedMessages: [],
    postMessage(msg) {
      this.postedMessages.push(msg);
    },
    terminate() {
      this.terminated = true;
      this.terminateCalls += 1;
    },
    emitMessage(data) {
      if (this.onmessage) {
        this.onmessage({ data });
      }
    },
    emitError(message) {
      if (this.onerror) {
        this.onerror({ message });
      }
    },
  };
}

test('handleWorkerMessage dispatches run job, emits progress and final result with matching jobId', () => {
  const posted = [];
  const input = makeSampleInput();
  handleWorkerMessage(
    {
      jobId: 42,
      type: 'run',
      payload: {
        ...input,
        rules: { ...DEFAULT_PROP_FIRM_RULES, steps: 1, minTradingDays: 1, maxTradingDays: 30 },
        config: { iterations: 300, riskPct: 1, seed: 101 },
      },
    },
    (msg) => posted.push(msg)
  );

  const progressMsgs = posted.filter((m) => m.type === 'progress');
  const resultMsgs = posted.filter((m) => m.type === 'result');
  const errorMsgs = posted.filter((m) => m.type === 'error');

  assert.equal(errorMsgs.length, 0);
  assert.ok(progressMsgs.length >= 2, 'expected periodic progress messages (250 and 300)');
  for (const pm of progressMsgs) {
    assert.equal(pm.jobId, 42);
    assert.equal(typeof pm.completed, 'number');
    assert.equal(pm.total, 300);
    assert.equal(typeof pm.stage, 'string');
  }

  assert.equal(resultMsgs.length, 1);
  assert.equal(resultMsgs[0].jobId, 42);
  assert.ok(resultMsgs[0].data?.summary);
  assert.equal(resultMsgs[0].data.summary.iterations, 300);
  assert.ok(resultMsgs[0].data?.stages?.phase1);
});

test('handleWorkerMessage dispatches sweep job, emits progress and final result array', () => {
  const posted = [];
  const input = makeSampleInput();
  handleWorkerMessage(
    {
      jobId: 77,
      type: 'sweep',
      payload: {
        input,
        rules: { ...DEFAULT_PROP_FIRM_RULES, steps: 1, minTradingDays: 1, maxTradingDays: 30 },
        config: { iterations: 300, riskSweepLevels: [0.5, 1.0], seed: 202 },
      },
    },
    (msg) => posted.push(msg)
  );

  const progressMsgs = posted.filter((m) => m.type === 'progress');
  const resultMsgs = posted.filter((m) => m.type === 'result');
  assert.ok(progressMsgs.length >= 2);
  for (const pm of progressMsgs) {
    assert.equal(pm.jobId, 77);
    assert.equal(pm.total, 600);
  }
  assert.equal(resultMsgs.length, 1);
  assert.equal(resultMsgs[0].jobId, 77);
  assert.ok(Array.isArray(resultMsgs[0].data));
  assert.equal(resultMsgs[0].data.length, 2);
  assert.equal(resultMsgs[0].data[0].riskPct, 0.5);
  assert.equal(resultMsgs[0].data[1].riskPct, 1.0);
});

test('handleWorkerMessage emits error message on invalid input or unknown job type', () => {
  const postedInvalid = [];
  handleWorkerMessage(
    {
      jobId: 9,
      type: 'run',
      payload: {
        calendarDayBlocks: [],
        flatTrades: [],
        hasTimestamps: false,
      },
    },
    (msg) => postedInvalid.push(msg)
  );

  assert.equal(postedInvalid.length, 1);
  assert.equal(postedInvalid[0].jobId, 9);
  assert.equal(postedInvalid[0].type, 'error');
  assert.match(postedInvalid[0].message, /No trades/i);

  const postedUnknown = [];
  handleWorkerMessage(
    {
      jobId: 10,
      type: 'unknown_op',
      payload: makeSampleInput(),
    },
    (msg) => postedUnknown.push(msg)
  );
  assert.equal(postedUnknown.length, 1);
  assert.equal(postedUnknown[0].jobId, 10);
  assert.equal(postedUnknown[0].type, 'error');
  assert.match(postedUnknown[0].message, /Unsupported/i);
});

test('createPropFirmRunner forwards progress, ignores stale jobIds, and resolves result', async () => {
  const worker = createMockWorker();
  const runner = createPropFirmRunner(() => worker);
  const progressCalls = [];

  const promise = runner.run({
    type: 'run',
    payload: { flatTrades: [] },
    onProgress: (completed, total, stage) => progressCalls.push({ completed, total, stage }),
  });

  assert.equal(worker.postedMessages.length, 1);
  const { jobId } = worker.postedMessages[0];

  // Stale jobId messages must be ignored
  worker.emitMessage({ jobId: jobId + 99, type: 'progress', completed: 999, total: 999, stage: 'Stale' });
  worker.emitMessage({ jobId: jobId + 99, type: 'result', data: { stale: true } });

  // Matching jobId messages
  worker.emitMessage({ jobId, type: 'progress', completed: 250, total: 500, stage: 'Simulating' });
  worker.emitMessage({ jobId, type: 'result', data: { ok: true, iterations: 500 } });

  const res = await promise;
  assert.deepEqual(res, { ok: true, iterations: 500 });
  assert.deepEqual(progressCalls, [{ completed: 250, total: 500, stage: 'Simulating' }]);
  assert.equal(worker.terminated, false);

  runner.dispose();
  assert.equal(worker.terminated, true);
});

test('createPropFirmRunner terminates worker 1 on rapid re-run, rejects job 1 as cancelled, and resolves job 2', async () => {
  const workers = [];
  const runner = createPropFirmRunner(() => {
    const w = createMockWorker();
    workers.push(w);
    return w;
  });

  const job1Progress = [];
  const job2Progress = [];

  const job1Promise = runner.run({
    type: 'run',
    payload: { id: 1 },
    onProgress: (c, t, s) => job1Progress.push({ c, t, s }),
  });

  assert.equal(workers.length, 1);
  const worker1 = workers[0];
  const job1Id = worker1.postedMessages[0].jobId;

  // Immediately start job 2 while job 1 is still pending
  const job2Promise = runner.run({
    type: 'sweep',
    payload: { id: 2 },
    onProgress: (c, t, s) => job2Progress.push({ c, t, s }),
  });

  // Worker 1 must be terminated immediately and job 1 promise must reject with cancellation
  assert.equal(worker1.terminated, true);
  assert.equal(worker1.terminateCalls, 1);

  await assert.rejects(
    job1Promise,
    (err) => err instanceof CancelledError && err.cancelled === true
  );

  assert.equal(workers.length, 2);
  const worker2 = workers[1];
  const job2Id = worker2.postedMessages[0].jobId;
  assert.notEqual(job2Id, job1Id);

  // Late messages from worker 1 or with job1Id on worker 2 must be ignored
  worker1.emitMessage({ jobId: job1Id, type: 'result', data: { stale: 1 } });
  worker2.emitMessage({ jobId: job1Id, type: 'progress', completed: 100, total: 100, stage: 'Old' });
  worker2.emitMessage({ jobId: job1Id, type: 'result', data: { stale: 2 } });

  // Job 2 emits progress and resolves cleanly
  worker2.emitMessage({ jobId: job2Id, type: 'progress', completed: 50, total: 100, stage: 'Risk 1%' });
  worker2.emitMessage({ jobId: job2Id, type: 'result', data: [{ riskPct: 1 }] });

  const job2Result = await job2Promise;
  assert.deepEqual(job2Result, [{ riskPct: 1 }]);
  assert.deepEqual(job1Progress, []);
  assert.deepEqual(job2Progress, [{ c: 50, t: 100, s: 'Risk 1%' }]);
  assert.equal(worker2.terminated, false);
});

test('createPropFirmRunner cancel() and error messages reject cleanly', async () => {
  const workers = [];
  const runner = createPropFirmRunner(() => {
    const w = createMockWorker();
    workers.push(w);
    return w;
  });

  const p1 = runner.run({ type: 'run', payload: {} });
  runner.cancel();
  assert.equal(workers[0].terminated, true);
  await assert.rejects(p1, (err) => err instanceof CancelledError && err.cancelled === true);

  const p2 = runner.run({ type: 'run', payload: {} });
  const job2Id = workers[1].postedMessages[0].jobId;
  workers[1].emitMessage({ jobId: job2Id, type: 'error', message: 'No trades available' });
  await assert.rejects(p2, /No trades available/);

  const p3 = runner.run({ type: 'run', payload: {} });
  workers[2].emitError('Worker crashed');
  await assert.rejects(p3, /Worker crashed/);

  runner.dispose();
  await assert.rejects(runner.run({ type: 'run', payload: {} }), /disposed/i);
});

test('createPropFirmRunner rejects and terminates worker if onProgress throws', async () => {
  const workers = [];
  const runner = createPropFirmRunner(() => {
    const w = createMockWorker();
    workers.push(w);
    return w;
  });

  const p1 = runner.run({
    type: 'run',
    payload: {},
    onProgress: () => {
      throw new Error('UI progress boom');
    },
  });

  const job1Id = workers[0].postedMessages[0].jobId;
  workers[0].emitMessage({ jobId: job1Id, type: 'progress', completed: 100, total: 500, stage: 'Simulating' });

  await assert.rejects(p1, /UI progress boom/);
  assert.equal(workers[0].terminated, true);

  // Subsequent runs remain healthy
  const p2 = runner.run({ type: 'run', payload: {} });
  const job2Id = workers[1].postedMessages[0].jobId;
  workers[1].emitMessage({ jobId: job2Id, type: 'result', data: { recovered: true } });
  const res2 = await p2;
  assert.deepEqual(res2, { recovered: true });
});

test('createPropFirmRunner falls back to fallbackExecute when worker fails to load or workerFactory throws', async () => {
  const input = makeSampleInput();
  const payload = {
    input,
    rules: { ...DEFAULT_PROP_FIRM_RULES, steps: 1, minTradingDays: 1, maxTradingDays: 30 },
    config: { iterations: 20, riskPct: 1, seed: 303 },
  };

  // Case 1: workerFactory throws (e.g. Worker blocked by CSP)
  const runner1 = createPropFirmRunner(
    () => {
      throw new Error('SecurityError: Worker blocked');
    },
    { fallbackExecute: handleWorkerMessage }
  );
  const progress1 = [];
  const res1 = await runner1.run({
    type: 'run',
    payload,
    onProgress: (c, t, s) => progress1.push({ c, t, s }),
  });
  assert.equal(res1.summary.iterations, 20);
  assert.ok(progress1.length >= 1);

  // Case 2: worker.onerror fires (e.g. failed script fetch / empty ErrorEvent)
  const badWorker = createMockWorker();
  const runner2 = createPropFirmRunner(() => badWorker, {
    fallbackExecute: handleWorkerMessage,
  });
  const p2 = runner2.run({ type: 'run', payload });
  badWorker.emitError('');
  const res2 = await p2;
  assert.equal(res2.summary.iterations, 20);
  assert.equal(badWorker.terminated, true);

  // Case 3: cancelling before fallback timer fires rejects with CancelledError
  const badWorker2 = createMockWorker();
  const runner3 = createPropFirmRunner(() => badWorker2, {
    fallbackExecute: handleWorkerMessage,
  });
  const p3 = runner3.run({ type: 'run', payload });
  badWorker2.emitError('');
  runner3.cancel();
  await assert.rejects(p3, (err) => err instanceof CancelledError && err.cancelled === true);
});

