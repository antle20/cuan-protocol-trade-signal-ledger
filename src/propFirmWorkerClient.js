// propFirmWorkerClient.js — Cancellation-safe client runner for propFirmWorker.js

/**
 * Error thrown/rejected when an in-flight Prop Firm worker job is superseded or cancelled.
 */
export class CancelledError extends Error {
  constructor(message = 'Prop firm simulation cancelled') {
    super(message);
    this.name = 'CancelledError';
    this.cancelled = true;
  }
}

const defaultWorkerFactory = () =>
  new Worker(new URL('./propFirmWorker.js', import.meta.url), { type: 'module' });

/**
 * Creates a single-flight Prop Firm worker runner that terminates stale workers on cancel or re-run.
 * Supports an optional `fallbackExecute(msg, postFn)` when Web Worker startup/loading fails in restricted browsers.
 * @param {Function} [workerFactory] - Optional factory returning a Worker-like instance (for testing)
 * @param {Object} [options] - Optional configuration `{ fallbackExecute }`
 */
export function createPropFirmRunner(workerFactory = defaultWorkerFactory, options = {}) {
  const fallbackExecute = typeof options?.fallbackExecute === 'function' ? options.fallbackExecute : null;
  let activeWorker = null;
  let activeJobId = 0;
  let nextJobSeq = 0;
  let activeReject = null;
  let activeFallbackTimer = null;
  let disposed = false;

  function detachWorker(worker, terminateWorker) {
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    if (terminateWorker && typeof worker.terminate === 'function') {
      worker.terminate();
    }
  }

  function clearFallbackTimer() {
    if (activeFallbackTimer !== null) {
      clearTimeout(activeFallbackTimer);
      activeFallbackTimer = null;
    }
  }

  function clearActiveState(terminateWorker) {
    const worker = activeWorker;
    activeWorker = null;
    activeJobId = 0;
    activeReject = null;
    clearFallbackTimer();
    detachWorker(worker, terminateWorker);
  }

  function settleActiveJob(worker) {
    activeJobId = 0;
    activeReject = null;
    clearFallbackTimer();
    detachWorker(worker, false);
  }

  function cancel() {
    const reject = activeReject;
    clearActiveState(true);
    if (reject) {
      reject(new CancelledError());
    }
  }

  function dispose() {
    disposed = true;
    cancel();
  }

  function run({ type = 'run', payload = {}, onProgress } = {}) {
    if (disposed) {
      return Promise.reject(new Error('Prop firm worker runner has been disposed.'));
    }

    // Terminate any previous worker and reject any pending job before starting the new one.
    cancel();

    nextJobSeq += 1;
    const jobId = nextJobSeq;

    return new Promise((resolve, reject) => {
      activeJobId = jobId;
      activeReject = reject;

      let hasWorkerResponded = false;
      let worker = null;

      const handleMessage = (msg, sourceWorker) => {
        if (!msg || msg.jobId !== activeJobId) {
          return;
        }
        if (sourceWorker && sourceWorker !== activeWorker) {
          return;
        }

        hasWorkerResponded = true;

        if (msg.type === 'progress') {
          if (typeof onProgress === 'function') {
            try {
              onProgress(msg.completed, msg.total, msg.stage);
            } catch (err) {
              clearActiveState(true);
              reject(err);
            }
          }
          return;
        }

        if (msg.type === 'result') {
          settleActiveJob(sourceWorker);
          resolve(msg.data);
          return;
        }

        if (msg.type === 'error') {
          settleActiveJob(sourceWorker);
          reject(new Error(msg.message || 'Prop firm simulation worker error.'));
        }
      };

      const scheduleFallback = (reasonErr) => {
        if (!fallbackExecute || jobId !== activeJobId) {
          return false;
        }
        if (worker) {
          detachWorker(worker, true);
          if (activeWorker === worker) {
            activeWorker = null;
          }
          worker = null;
        }
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[PropFirmRunner] Web Worker unavailable, falling back to async execution:', reasonErr);
        }
        activeFallbackTimer = setTimeout(() => {
          activeFallbackTimer = null;
          if (jobId !== activeJobId) return;
          try {
            fallbackExecute({ jobId, type, payload }, (msg) => handleMessage(msg, null));
          } catch (err) {
            if (jobId === activeJobId) {
              clearActiveState(false);
              reject(err);
            }
          }
        }, 0);
        return true;
      };

      try {
        worker = workerFactory();
      } catch (err) {
        if (!scheduleFallback(err)) {
          clearActiveState(false);
          reject(err);
        }
        return;
      }

      activeWorker = worker;

      worker.onmessage = (event) => {
        handleMessage(event?.data, worker);
      };

      worker.onerror = (errEvent) => {
        if (worker !== activeWorker || jobId !== activeJobId) {
          return;
        }
        const message =
          errEvent?.message || errEvent?.error?.message || 'Prop firm worker execution failed.';
        const err = new Error(message);
        if (!hasWorkerResponded && scheduleFallback(err)) {
          return;
        }
        settleActiveJob(worker);
        reject(err);
      };

      try {
        worker.postMessage({ jobId, type, payload });
      } catch (err) {
        if (!scheduleFallback(err)) {
          if (worker === activeWorker && jobId === activeJobId) {
            clearActiveState(true);
          }
          reject(err);
        }
      }
    });
  }

  return { run, cancel, dispose };
}
