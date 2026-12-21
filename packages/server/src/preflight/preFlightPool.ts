import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import esbuild from 'esbuild';
import { CAPS } from '@patchwork/shared';
import type {
  PreFlightBatchRequest,
  PreFlightBatchResponse,
} from './preFlightWorker.js';

interface QueuedJob {
  jobId: number;
  req: PreFlightBatchRequest;
  resolve: (res: PreFlightBatchResponse) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJob: QueuedJob | null;
  timeoutHandle: NodeJS.Timeout | null;
}

interface WorkerReplyMsg {
  jobId: number;
  ok: boolean;
  res?: PreFlightBatchResponse;
  error?: string;
}

const JOB_WALL_TIMEOUT_PER_CANDIDATE_MS = 3000;
const MIN_JOB_WALL_TIMEOUT_MS = 3000;

let cachedWorkerCode: string | null = null;

function spawnPreFlightWorker(): Worker {
  const baseOptions = {
    env: {},
    resourceLimits: {
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    },
  };

  if (import.meta.url.endsWith('.js')) {
    return new Worker(new URL('./preFlightWorker.js', import.meta.url), baseOptions);
  }

  if (!cachedWorkerCode) {
    const entryPath = fileURLToPath(new URL('./preFlightWorker.ts', import.meta.url));
    const sharedSrc = path.resolve(path.dirname(entryPath), '../../../shared/src/index.ts');
    const built = esbuild.buildSync({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      external: ['quickjs-emscripten', 'esbuild', 'acorn', 'acorn-walk', 'ws'],
      alias: {
        '@patchwork/shared': sharedSrc,
      },
    });
    cachedWorkerCode = built.outputFiles[0].text;
  }

  return new Worker(cachedWorkerCode, { ...baseOptions, eval: true });
}

export class PreFlightPool {
  private readonly maxWorkers: number;
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedJob[] = [];
  private nextJobId = 1;
  private terminated = false;

  constructor(maxWorkers: number = CAPS.MAX_PREFLIGHT_WORKERS) {
    this.maxWorkers = Math.min(Math.max(1, maxWorkers), CAPS.MAX_PREFLIGHT_WORKERS);
  }

  private createSlot(): WorkerSlot {
    const worker = spawnPreFlightWorker();
    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentJob: null,
      timeoutHandle: null,
    };

    worker.on('message', (msg: WorkerReplyMsg) => {
      const job = slot.currentJob;
      if (!job || msg.jobId !== job.jobId) return;

      if (slot.timeoutHandle) {
        clearTimeout(slot.timeoutHandle);
        slot.timeoutHandle = null;
      }
      slot.currentJob = null;
      slot.busy = false;

      if (msg.ok && msg.res) {
        job.resolve(msg.res);
      } else {
        job.reject(new Error(msg.error ?? 'Pre-flight worker failed'));
      }
      this.drainQueue();
    });

    worker.on('error', (err) => {
      this.handleWorkerFault(slot, err instanceof Error ? err.message : String(err));
    });

    worker.on('exit', (code) => {
      if (this.terminated) return;
      if (slot.currentJob) {
        this.handleWorkerFault(slot, `Pre-flight worker exited unexpectedly (code ${code})`);
      } else {
        const idx = this.slots.indexOf(slot);
        if (idx >= 0) this.slots.splice(idx, 1);
      }
    });

    this.slots.push(slot);
    return slot;
  }

  private handleWorkerFault(slot: WorkerSlot, reason: string): void {
    if (slot.timeoutHandle) {
      clearTimeout(slot.timeoutHandle);
      slot.timeoutHandle = null;
    }
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;

    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);

    void slot.worker.terminate();

    if (job) {
      job.resolve({
        results: job.req.candidates.map((c) => ({
          layerId: c.layerId,
          ok: false,
          error: reason,
        })),
      });
    }

    if (!this.terminated) {
      this.drainQueue();
    }
  }

  private dispatchToSlot(slot: WorkerSlot, job: QueuedJob): void {
    slot.busy = true;
    slot.currentJob = job;

    const wallMs = Math.max(
      MIN_JOB_WALL_TIMEOUT_MS,
      job.req.candidates.length * JOB_WALL_TIMEOUT_PER_CANDIDATE_MS + 500,
    );
    slot.timeoutHandle = setTimeout(() => {
      if (slot.currentJob === job) {
        this.handleWorkerFault(slot, `Pre-flight worker timed out after ${wallMs}ms`);
      }
    }, wallMs);

    slot.worker.postMessage({ jobId: job.jobId, req: job.req });
  }

  private drainQueue(): void {
    if (this.terminated || this.queue.length === 0) return;

    let freeSlot = this.slots.find((s) => !s.busy);
    if (!freeSlot && this.slots.length < this.maxWorkers) {
      freeSlot = this.createSlot();
    }
    if (!freeSlot) return;

    const job = this.queue.shift();
    if (job) {
      this.dispatchToSlot(freeSlot, job);
    }
  }

  validateBatch(req: PreFlightBatchRequest): Promise<PreFlightBatchResponse> {
    if (this.terminated) {
      return Promise.reject(new Error('PreFlightPool has been terminated'));
    }
    if (req.candidates.length === 0) {
      return Promise.resolve({ results: [] });
    }

    return new Promise<PreFlightBatchResponse>((resolve, reject) => {
      const job: QueuedJob = {
        jobId: this.nextJobId++,
        req,
        resolve,
        reject,
      };
      this.queue.push(job);
      this.drainQueue();
    });
  }

  async terminate(): Promise<void> {
    this.terminated = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job?.reject(new Error('PreFlightPool terminated'));
    }
    const terminations = this.slots.map((slot) => {
      if (slot.timeoutHandle) clearTimeout(slot.timeoutHandle);
      slot.timeoutHandle = null;
      if (slot.currentJob) {
        slot.currentJob.reject(new Error('PreFlightPool terminated'));
        slot.currentJob = null;
      }
      return slot.worker.terminate();
    });
    this.slots.length = 0;
    await Promise.allSettled(terminations);
  }
}
