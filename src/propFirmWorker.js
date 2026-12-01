// propFirmWorker.js — Module Web Worker wrapper for Prop Firm Challenge simulation
import { runPropFirmSimulation, runPropFirmRiskSweep } from './propFirmCore.js';

/**
 * Processes an incoming worker job message and posts progress, result, or error messages.
 * Exported directly so unit tests can exercise worker dispatch in Node.js without a Worker runtime.
 * @param {Object} msg - Worker request `{ jobId, type: 'run' | 'sweep', payload }`
 * @param {Function} postFn - Message emitter function `(message) => void`
 */
export function handleWorkerMessage(msg, postFn) {
  if (typeof postFn !== 'function') {
    throw new TypeError('postFn must be a function.');
  }

  const jobId = msg?.jobId ?? null;
  const type = msg?.type;
  const rawPayload = msg?.payload && typeof msg.payload === 'object' ? msg.payload : {};
  const input = rawPayload.input !== undefined ? rawPayload.input : rawPayload;
  const rules = rawPayload.rules;
  const config = rawPayload.config;

  const emitProgress = (completed, total, stage) => {
    postFn({ jobId, type: 'progress', completed, total, stage });
  };

  try {
    if (!msg || typeof msg !== 'object') {
      throw new Error('Invalid worker message.');
    }

    let data;
    if (type === 'run') {
      data = runPropFirmSimulation(input, rules, config, emitProgress);
    } else if (type === 'sweep') {
      data = runPropFirmRiskSweep(input, rules, config, emitProgress);
    } else {
      throw new Error(`Unsupported worker job type: ${String(type)}`);
    }

    postFn({ jobId, type: 'result', data });
  } catch (err) {
    postFn({
      jobId,
      type: 'error',
      message: err instanceof Error ? err.message : String(err || 'Unknown worker error'),
    });
  }
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (event) => {
    handleWorkerMessage(event?.data, (message) => self.postMessage(message));
  };
}
