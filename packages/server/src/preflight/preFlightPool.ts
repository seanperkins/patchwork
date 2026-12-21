import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import esbuild from 'esbuild';
import { CAPS, type ShellSimState, type World } from '@patchwork/shared';
import {
  PREFLIGHT_PHASE_BASELINE,
  PREFLIGHT_PHASE_STACKED_SYNTHETIC,
  PREFLIGHT_SAB_ACTIVE_IDX,
  PREFLIGHT_SAB_PHASE,
  type PreFlightActiveLayer,
  type PreFlightBatchRequest,
  type PreFlightBatchResponse,
  type PreFlightCandidateResult,
  type PreFlightWorkerData,
  type PreFlightWorkerReplyMsg,
  type PreFlightWorkerRequestMsg,
} from './preFlightWorker.js';

interface QueuedJob {
  jobId: number;
  req: PreFlightBatchRequest;
  results: Array<PreFlightCandidateResult | undefined>;
  acceptedBaseline: { world: World; shellState: ShellSimState };
  hasAcceptedBaseline: boolean;
  acceptedLayers: PreFlightActiveLayer[];
  droppedActiveLayerIds: string[];
  pendingBaselineProbe: {
    culpritLayerId: string;
    reason: string;
    includeSynthetic: boolean;
  } | null;
  nextIndex: number;
  runningIndex: number;
  resolve: (res: PreFlightBatchResponse) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  activeSab: Int32Array;
  sabIndexToLayerId: string[];
  currentJob: QueuedJob | null;
  timeoutHandle: NodeJS.Timeout | null;
}

const CANDIDATE_WALL_TIMEOUT_MS = 3000;

let cachedWorkerCode: string | null = null;

function spawnPreFlightWorker(workerData: PreFlightWorkerData): Worker {
  const baseOptions = {
    env: {},
    resourceLimits: {
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    },
    workerData,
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

  private armCandidateTimer(slot: WorkerSlot, job: QueuedJob): void {
    if (slot.timeoutHandle) {
      clearTimeout(slot.timeoutHandle);
    }
    slot.timeoutHandle = setTimeout(() => {
      if (slot.currentJob === job) {
        this.handleWorkerFault(
          slot,
          `Pre-flight candidate timed out after ${CANDIDATE_WALL_TIMEOUT_MS}ms`,
        );
      }
    }, CANDIDATE_WALL_TIMEOUT_MS);
  }

  private dropActiveLayer(job: QueuedJob, layerId: string): boolean {
    const dropIdx = job.acceptedLayers.findIndex((l) => l.layerId === layerId);
    if (dropIdx < 0) return false;
    job.acceptedLayers.splice(dropIdx, 1);
    if (!job.droppedActiveLayerIds.includes(layerId)) {
      job.droppedActiveLayerIds.push(layerId);
    }
    return true;
  }

  private failCurrentCandidate(job: QueuedJob, reason: string): void {
    const failedIdx = Math.min(
      Math.max(job.nextIndex, job.runningIndex),
      job.req.candidates.length - 1,
    );
    const failedCand = job.req.candidates[failedIdx];
    if (failedCand && !job.results[failedIdx]) {
      job.results[failedIdx] = {
        layerId: failedCand.layerId,
        ok: false,
        error: reason,
      };
    }
    job.nextIndex = failedIdx + 1;
    job.runningIndex = job.nextIndex;

    if (job.nextIndex < job.req.candidates.length) {
      this.queue.unshift(job);
    } else {
      this.finishJob(job);
    }
  }

  private createSlot(): WorkerSlot {
    const activeSabBuf = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
    const activeSab = new Int32Array(activeSabBuf);
    Atomics.store(activeSab, PREFLIGHT_SAB_ACTIVE_IDX, -1);
    Atomics.store(activeSab, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
    const worker = spawnPreFlightWorker({ activeSab: activeSabBuf });
    const slot: WorkerSlot = {
      worker,
      activeSab,
      sabIndexToLayerId: [],
      currentJob: null,
      timeoutHandle: null,
    };

    worker.on('message', (msg: PreFlightWorkerReplyMsg) => {
      const job = slot.currentJob;
      if (!job || msg.jobId !== job.jobId) return;

      switch (msg.type) {
        case 'candidate_start': {
          job.runningIndex = msg.index;
          this.armCandidateTimer(slot, job);
          break;
        }
        case 'active_layer_dropped': {
          this.dropActiveLayer(job, msg.layerId);
          this.armCandidateTimer(slot, job);
          break;
        }
        case 'probe_baseline_result': {
          if (slot.timeoutHandle) {
            clearTimeout(slot.timeoutHandle);
            slot.timeoutHandle = null;
          }
          slot.currentJob = null;
          const probe = job.pendingBaselineProbe;
          job.pendingBaselineProbe = null;
          if (!msg.ok && msg.faultedActiveLayerId && this.dropActiveLayer(job, msg.faultedActiveLayerId)) {
            this.queue.unshift(job);
          } else if (probe) {
            this.failCurrentCandidate(
              job,
              `Breaks active layer ${probe.culpritLayerId}: ${probe.reason}`,
            );
          } else {
            this.queue.unshift(job);
          }
          this.drainQueue();
          break;
        }
        case 'candidate_result': {
          job.results[msg.index] = msg.result;
          job.nextIndex = Math.max(job.nextIndex, msg.index + 1);
          if (msg.result.ok && msg.nextBaseline) {
            const cand = job.req.candidates[msg.index];
            job.acceptedBaseline = msg.nextBaseline;
            job.hasAcceptedBaseline = true;
            if (cand) {
              job.acceptedLayers.push({
                layerId: cand.layerId,
                serverCode: cand.compiled.serverCode,
                enabled: true,
              });
              slot.sabIndexToLayerId.push(cand.layerId);
            }
          }
          this.armCandidateTimer(slot, job);
          break;
        }
        case 'job_done': {
          if (slot.timeoutHandle) {
            clearTimeout(slot.timeoutHandle);
            slot.timeoutHandle = null;
          }
          slot.currentJob = null;
          this.finishJob(job);
          this.drainQueue();
          break;
        }
        case 'worker_fatal': {
          job.runningIndex = msg.index;
          this.handleWorkerFault(
            slot,
            msg.error || 'Pre-flight worker fatal error',
            msg.faultedActiveLayerId,
            msg.faultedPhase,
          );
          break;
        }
      }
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

  private finishJob(job: QueuedJob): void {
    const finalResults: PreFlightCandidateResult[] = job.req.candidates.map(
      (c, i) =>
        job.results[i] ?? {
          layerId: c.layerId,
          ok: false,
          error: 'Pre-flight candidate did not complete',
        },
    );
    job.resolve({
      results: finalResults,
      droppedActiveLayerIds: [...job.droppedActiveLayerIds],
    });
  }

  private handleWorkerFault(
    slot: WorkerSlot,
    reason: string,
    explicitActiveLayerId?: string,
    explicitPhase?: number,
  ): void {
    if (slot.timeoutHandle) {
      clearTimeout(slot.timeoutHandle);
      slot.timeoutHandle = null;
    }
    const job = slot.currentJob;
    slot.currentJob = null;

    const activeCulpritIdx = Atomics.load(slot.activeSab, PREFLIGHT_SAB_ACTIVE_IDX);
    const phase = explicitPhase ?? Atomics.load(slot.activeSab, PREFLIGHT_SAB_PHASE);
    const culpritLayerId =
      explicitActiveLayerId ??
      (activeCulpritIdx >= 0 ? slot.sabIndexToLayerId[activeCulpritIdx] : undefined);
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);

    void slot.worker.terminate();

    if (job && !this.terminated) {
      if (job.pendingBaselineProbe) {
        const probe = job.pendingBaselineProbe;
        job.pendingBaselineProbe = null;
        const dropId = culpritLayerId ?? probe.culpritLayerId;
        if (this.dropActiveLayer(job, dropId)) {
          this.queue.unshift(job);
        } else {
          this.failCurrentCandidate(
            job,
            `Breaks active layer ${probe.culpritLayerId}: ${probe.reason}`,
          );
        }
      } else if (culpritLayerId && job.acceptedLayers.some((l) => l.layerId === culpritLayerId)) {
        if (phase === PREFLIGHT_PHASE_BASELINE) {
          this.dropActiveLayer(job, culpritLayerId);
          this.queue.unshift(job);
        } else {
          job.pendingBaselineProbe = {
            culpritLayerId,
            reason,
            includeSynthetic: phase === PREFLIGHT_PHASE_STACKED_SYNTHETIC,
          };
          this.queue.unshift(job);
        }
      } else {
        this.failCurrentCandidate(job, reason);
      }
    }

    if (!this.terminated) {
      this.drainQueue();
    }
  }

  private dispatchToSlot(slot: WorkerSlot, job: QueuedJob): void {
    Atomics.store(slot.activeSab, PREFLIGHT_SAB_ACTIVE_IDX, -1);
    Atomics.store(slot.activeSab, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
    slot.sabIndexToLayerId = job.acceptedLayers.map((l) => l.layerId);
    slot.currentJob = job;
    job.runningIndex = job.nextIndex;
    this.armCandidateTimer(slot, job);

    const remainingCandidates = job.pendingBaselineProbe
      ? []
      : job.req.candidates.slice(job.nextIndex);
    const msg: PreFlightWorkerRequestMsg = {
      jobId: job.jobId,
      startIndex: job.nextIndex,
      alreadyNormalized: job.hasAcceptedBaseline,
      probeBaselineOnly: job.pendingBaselineProbe
        ? { includeSynthetic: job.pendingBaselineProbe.includeSynthetic }
        : undefined,
      req: {
        baseWorld: job.acceptedBaseline.world,
        baseShellState: job.acceptedBaseline.shellState,
        activeLayers: job.acceptedLayers,
        candidates: remainingCandidates,
      },
    };
    slot.worker.postMessage(msg);
  }

  private drainQueue(): void {
    if (this.terminated || this.queue.length === 0) return;

    let freeSlot = this.slots.find((s) => s.currentJob === null);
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
      return Promise.resolve({ results: [], droppedActiveLayerIds: [] });
    }

    return new Promise<PreFlightBatchResponse>((resolve, reject) => {
      const job: QueuedJob = {
        jobId: this.nextJobId++,
        req,
        results: new Array<PreFlightCandidateResult | undefined>(req.candidates.length),
        acceptedBaseline: {
          world: req.baseWorld,
          shellState: req.baseShellState,
        },
        hasAcceptedBaseline: false,
        acceptedLayers: req.activeLayers.filter((l) => l.enabled).map((l) => ({ ...l })),
        droppedActiveLayerIds: [],
        pendingBaselineProbe: null,
        nextIndex: 0,
        runningIndex: 0,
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
