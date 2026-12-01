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
 * @param {Function} [workerFactory] - Optional factory returning a Worker-like instance (for testing)
 */
export function createPropFirmRunner(workerFactory = defaultWorkerFactory) {
  let activeWorker = null;
  let activeJobId = 0;
  let nextJobSeq = 0;
  let activeReject = null;
  let disposed = false;

  function detachWorker(worker, terminateWorker) {
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    if (terminateWorker && typeof worker.terminate === 'function') {
      worker.terminate();
    }
  }

  function clearActiveState(terminateWorker) {
    const worker = activeWorker;
    activeWorker = null;
    activeJobId = 0;
    activeReject = null;
    detachWorker(worker, terminateWorker);
  }

  function settleActiveJob(worker) {
    activeJobId = 0;
    activeReject = null;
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
      let worker;
      try {
        worker = workerFactory();
      } catch (err) {
        reject(err);
        return;
      }

      activeWorker = worker;
      activeJobId = jobId;
      activeReject = reject;

      worker.onmessage = (event) => {
        const msg = event?.data;
        if (!msg || worker !== activeWorker || msg.jobId !== activeJobId) {
          return;
        }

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
          settleActiveJob(worker);
          resolve(msg.data);
          return;
        }

        if (msg.type === 'error') {
          settleActiveJob(worker);
          reject(new Error(msg.message || 'Prop firm simulation worker error.'));
        }
      };

      worker.onerror = (errEvent) => {
        if (worker !== activeWorker || jobId !== activeJobId) {
          return;
        }
        settleActiveJob(worker);
        const message =
          errEvent?.message || errEvent?.error?.message || 'Prop firm worker execution failed.';
        reject(new Error(message));
      };

      try {
        worker.postMessage({ jobId, type, payload });
      } catch (err) {
        if (worker === activeWorker && jobId === activeJobId) {
          clearActiveState(true);
        }
        reject(err);
      }
    });
  }

  return { run, cancel, dispose };
}
