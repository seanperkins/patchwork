import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import esbuild from 'esbuild';
import {
  CAPS,
  type PlayerInput,
  type SeedType,
  type ShellSimState,
  type World,
} from '@patchwork/shared';
import { createDefaultPlayer, createSeedWorld } from '../physics/index.js';
import { purgeLayerFromWorld } from '../sandbox/index.js';
import {
  HOOK_NONE,
  SAB_ACTIVE_HOOK_CODE,
  SAB_ACTIVE_LAYER_IDX,
  SAB_HEARTBEAT_SEQ,
  SAB_STAGED_LAYER_OFFSET,
  SAB_WORKER_READY,
  type HostToWorkerMessage,
  type SimCheckpoint,
  type SimLayerEntry,
  type SimLayerSummary,
  type SimPlayerInfo,
  type SimQuarantineEvent,
  type SimRecoveredEvent,
  type SimTickEvent,
  type SimWorkerData,
  type StageBatchReq,
  type WorkerToHostMessage,
} from './simProtocol.js';

export interface SimHostOptions {
  hookTimeoutMs?: number;
  stallTimeoutMs?: number;
  bootTimeoutMs?: number;
  watchdogPollMs?: number;
  maxRespawns?: number;
  respawnWindowMs?: number;
}

export interface SimSnapshot {
  world: World;
  shellState: ShellSimState;
  stackRevision: number;
  timelineEpoch: number;
  layers: SimLayerSummary[];
}

export type StageBatchResult =
  | {
      ok: true;
      checkpoint: SimCheckpoint;
      effectiveTick: number;
      stackRevision: number;
    }
  | {
      ok: false;
      error: string;
    };

interface PendingRpc {
  resolve: (msg: WorkerToHostMessage) => void;
  reject: (err: Error) => void;
  kind: 'normal' | 'stage_batch' | 'replace_layer';
}

let cachedSimWorkerCode: string | null = null;

function spawnSimWorker(workerData: SimWorkerData): Worker {
  const baseOptions = {
    env: {},
    resourceLimits: {
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    },
    workerData,
  };

  if (import.meta.url.endsWith('.js')) {
    return new Worker(new URL('./simWorker.js', import.meta.url), baseOptions);
  }

  if (!cachedSimWorkerCode) {
    const entryPath = fileURLToPath(new URL('./simWorker.ts', import.meta.url));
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
    cachedSimWorkerCode = built.outputFiles[0].text;
  }

  return new Worker(cachedSimWorkerCode, { ...baseOptions, eval: true });
}

function shufflePlayers(players: SimPlayerInfo[]): SimPlayerInfo[] {
  const arr = players.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function codeKey(layerId: string, version: number): string {
  return `${layerId}@${version}`;
}

export class SimHost {
  private readonly hookTimeoutMs: number;
  private readonly stallTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private readonly watchdogPollMs: number;
  private readonly maxRespawns: number;
  private readonly respawnWindowMs: number;

  private sab: SharedArrayBuffer;
  private sabView: Int32Array;
  private worker: Worker | null = null;
  private readonly intentionalExits = new WeakSet<Worker>();

  private seed: SeedType = 'arena';
  private lastWorld: World | null = null;
  private lastShellState: ShellSimState | null = null;
  private committedLayers: SimLayerEntry[] = [];
  private readonly layerCodeRegistry = new Map<string, string>();
  private stackRevision = 0;
  private timelineEpoch = 0;
  private paused = false;
  private terminated = false;

  private nextReqId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();

  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastHeartbeatSeq = 0;
  private lastProgressMs = 0;
  private recoveringPromise: Promise<void> | null = null;
  private readonly respawnTimestamps: number[] = [];

  private readonly tickListeners = new Set<(ev: SimTickEvent) => void>();
  private readonly quarantineListeners = new Set<(ev: SimQuarantineEvent) => void>();
  private readonly recoveredListeners = new Set<(ev: SimRecoveredEvent) => void>();

  constructor(opts: SimHostOptions = {}) {
    this.hookTimeoutMs = opts.hookTimeoutMs ?? 50;
    this.stallTimeoutMs = opts.stallTimeoutMs ?? 250;
    this.bootTimeoutMs = opts.bootTimeoutMs ?? 3000;
    this.watchdogPollMs = opts.watchdogPollMs ?? 25;
    this.maxRespawns = opts.maxRespawns ?? 3;
    this.respawnWindowMs = opts.respawnWindowMs ?? 30_000;

    this.sab = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
    this.sabView = new Int32Array(this.sab);
    this.resetSab();
  }

  private resetSab(): void {
    Atomics.store(this.sabView, SAB_HEARTBEAT_SEQ, 0);
    Atomics.store(this.sabView, SAB_ACTIVE_LAYER_IDX, -1);
    Atomics.store(this.sabView, SAB_ACTIVE_HOOK_CODE, HOOK_NONE);
    Atomics.store(this.sabView, SAB_WORKER_READY, 0);
  }

  getSabView(): Int32Array {
    return this.sabView;
  }

  onTick(cb: (ev: SimTickEvent) => void): () => void {
    this.tickListeners.add(cb);
    return () => this.tickListeners.delete(cb);
  }

  onLayerQuarantined(cb: (ev: SimQuarantineEvent) => void): () => void {
    this.quarantineListeners.add(cb);
    return () => this.quarantineListeners.delete(cb);
  }

  onRecovered(cb: (ev: SimRecoveredEvent) => void): () => void {
    this.recoveredListeners.add(cb);
    return () => this.recoveredListeners.delete(cb);
  }

  getSnapshot(): SimSnapshot {
    if (!this.lastWorld || !this.lastShellState) {
      throw new Error('SimHost has not been started');
    }
    return {
      world: structuredClone(this.lastWorld),
      shellState: structuredClone(this.lastShellState),
      stackRevision: this.stackRevision,
      timelineEpoch: this.timelineEpoch,
      layers: this.committedLayers.map((l) => ({
        layerId: l.layerId,
        version: l.version,
        enabled: l.enabled,
        status: l.status,
      })),
    };
  }

  private syncSummaries(summaries: SimLayerSummary[]): void {
    const byId = new Map(this.committedLayers.map((l) => [l.layerId, l]));
    this.committedLayers = summaries.map((s) => {
      const existing = byId.get(s.layerId);
      const serverCode =
        existing?.version === s.version
          ? existing.serverCode
          : this.layerCodeRegistry.get(codeKey(s.layerId, s.version)) ?? existing?.serverCode ?? '';
      return {
        layerId: s.layerId,
        version: s.version,
        enabled: s.enabled,
        status: s.status,
        serverCode,
      };
    });
  }

  private async bootWorker(): Promise<void> {
    if (!this.lastWorld || !this.lastShellState) {
      throw new Error('Cannot boot SimWorker without initial world state');
    }

    this.resetSab();
    const w = spawnSimWorker({ sab: this.sab, hookTimeoutMs: this.hookTimeoutMs });
    this.worker = w;

    w.on('message', (msg: WorkerToHostMessage) => {
      if (this.worker !== w) return;
      this.handleWorkerMessage(msg);
    });

    w.on('error', () => {
      if (this.terminated || this.intentionalExits.has(w) || this.worker !== w) return;
      this.recoverFromFault('SimWorker error').catch(() => undefined);
    });

    w.on('exit', () => {
      if (this.terminated || this.intentionalExits.has(w) || this.worker !== w) return;
      this.recoverFromFault('SimWorker exited unexpectedly').catch(() => undefined);
    });

    const reqId = this.nextReqId++;
    const initPromise = new Promise<WorkerToHostMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error(`SimWorker boot timed out after ${this.bootTimeoutMs}ms`));
      }, this.bootTimeoutMs);
      this.pendingRpcs.set(reqId, {
        kind: 'normal',
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

    const initMsg: HostToWorkerMessage = {
      type: 'sim:init',
      reqId,
      world: structuredClone(this.lastWorld),
      shellState: structuredClone(this.lastShellState),
      layers: this.committedLayers.map((l) => ({ ...l })),
      stackRevision: this.stackRevision,
      timelineEpoch: this.timelineEpoch,
      paused: this.paused,
    };
    w.postMessage(initMsg);

    let ready: WorkerToHostMessage;
    try {
      ready = await initPromise;
    } catch (err) {
      this.intentionalExits.add(w);
      if (this.worker === w) this.worker = null;
      await w.terminate().catch(() => undefined);
      throw err;
    }
    if (ready.type === 'sim:ready') {
      this.lastWorld = ready.world;
      this.lastShellState = ready.shellState;
      this.stackRevision = ready.stackRevision;
      this.timelineEpoch = ready.timelineEpoch;
      this.syncSummaries(ready.layers);
    }

    this.lastHeartbeatSeq = Atomics.load(this.sabView, SAB_HEARTBEAT_SEQ);
    this.lastProgressMs = Date.now();
    this.startWatchdog();
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (this.terminated || this.paused || this.recoveringPromise || !this.worker) return;
      const ready = Atomics.load(this.sabView, SAB_WORKER_READY);
      if (ready !== 1) return;

      const seq = Atomics.load(this.sabView, SAB_HEARTBEAT_SEQ);
      const now = Date.now();
      if (seq !== this.lastHeartbeatSeq) {
        this.lastHeartbeatSeq = seq;
        this.lastProgressMs = now;
        return;
      }

      if (now - this.lastProgressMs > this.stallTimeoutMs) {
        this.recoverFromFault(`SimWorker heartbeat stalled > ${this.stallTimeoutMs}ms`).catch(
          () => undefined,
        );
      }
    }, this.watchdogPollMs);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private async killCurrentWorker(): Promise<void> {
    const w = this.worker;
    if (!w) return;
    this.intentionalExits.add(w);
    this.worker = null;
    await w.terminate();
  }

  private recordRespawnAndCheckCap(): boolean {
    const now = Date.now();
    while (
      this.respawnTimestamps.length > 0 &&
      now - this.respawnTimestamps[0] > this.respawnWindowMs
    ) {
      this.respawnTimestamps.shift();
    }
    const exceeded = this.respawnTimestamps.length >= this.maxRespawns;
    this.respawnTimestamps.push(now);
    return exceeded;
  }

  private resetToTurn0Seed(): void {
    const roster: SimPlayerInfo[] = this.lastWorld
      ? Object.values(this.lastWorld.players).map((p) => ({
          id: p.id,
          name: p.name,
          color: p.color,
        }))
      : [];
    const fresh = createSeedWorld(this.seed, shufflePlayers(roster));
    this.lastWorld = fresh.world;
    this.lastShellState = fresh.shellState;
    for (const l of this.committedLayers) {
      l.enabled = false;
      l.status = 'quarantined';
    }
    this.stackRevision += 1;
    this.timelineEpoch += 1;
  }

  private async bootWithRecoveryRetries(
    initialQuarantinedIds: string[],
    initialMsg: string,
    reason: string,
  ): Promise<{ quarantinedIds: string[]; recoveryMsg: string; booted: boolean }> {
    const quarantinedIds = [...initialQuarantinedIds];
    let recoveryMsg = initialMsg;
    let fellBackToSeed = false;

    for (let attempt = 0; attempt <= this.maxRespawns + 2; attempt++) {
      if (this.terminated) return { quarantinedIds, recoveryMsg, booted: false };
      try {
        await this.bootWorker();
        return { quarantinedIds, recoveryMsg, booted: true };
      } catch (bootErr) {
        if (this.terminated) return { quarantinedIds, recoveryMsg, booted: false };
        const bootReason = bootErr instanceof Error ? bootErr.message : String(bootErr);
        const bootCulpritIdx = Atomics.load(this.sabView, SAB_ACTIVE_LAYER_IDX);
        const exceededCap = this.recordRespawnAndCheckCap();

        if (
          !fellBackToSeed &&
          !exceededCap &&
          bootCulpritIdx >= 0 &&
          bootCulpritIdx < this.committedLayers.length &&
          this.committedLayers[bootCulpritIdx].status !== 'quarantined'
        ) {
          const culprit = this.committedLayers[bootCulpritIdx];
          culprit.enabled = false;
          culprit.status = 'quarantined';
          if (this.lastWorld && this.lastShellState) {
            purgeLayerFromWorld(this.lastWorld, this.lastShellState, culprit.layerId);
          }
          this.stackRevision += 1;
          this.timelineEpoch += 1;
          quarantinedIds.push(culprit.layerId);
          recoveryMsg = `Layer ${culprit.layerId} failed during recovery boot and was quarantined (${bootReason}).`;
          continue;
        }

        if (!fellBackToSeed) {
          fellBackToSeed = true;
          this.resetToTurn0Seed();
          recoveryMsg = `Recovery boot failed (${bootReason}; trigger: ${reason}); fell back to Turn 0 seed.`;
          continue;
        }

        return { quarantinedIds, recoveryMsg, booted: false };
      }
    }
    return { quarantinedIds, recoveryMsg, booted: false };
  }

  private async recoverFromFault(reason: string): Promise<void> {
    if (this.terminated) return;
    if (this.recoveringPromise) return this.recoveringPromise;

    this.recoveringPromise = (async () => {
      this.stopWatchdog();
      const culpritIdx = Atomics.load(this.sabView, SAB_ACTIVE_LAYER_IDX);
      await this.killCurrentWorker();

      const exceededMaxRespawns = this.recordRespawnAndCheckCap();

      // Staged setup faults abort without mutating the committed stack (unless respawn cap exceeded)
      if (
        !exceededMaxRespawns &&
        culpritIdx >= SAB_STAGED_LAYER_OFFSET &&
        culpritIdx < SAB_STAGED_LAYER_OFFSET + CAPS.MAX_STORED_LAYERS
      ) {
        const stagedRpcs: Array<{ id: number; rpc: PendingRpc }> = [];
        for (const [id, rpc] of this.pendingRpcs.entries()) {
          this.pendingRpcs.delete(id);
          if (rpc.kind === 'stage_batch' || rpc.kind === 'replace_layer') {
            stagedRpcs.push({ id, rpc });
          } else {
            rpc.reject(new Error(`SimWorker restarted after stalled staged setup: ${reason}`));
          }
        }

        const outcome = await this.bootWithRecoveryRetries([], '', reason);
        for (const { id, rpc } of stagedRpcs) {
          if (rpc.kind === 'stage_batch') {
            rpc.resolve({
              type: 'sim:batch_failed',
              reqId: id,
              error: `Staged batch setup stalled (${reason})`,
            });
          } else {
            rpc.resolve({
              type: 'sim:ack',
              reqId: id,
              ok: false,
              error: `Replacement layer setup stalled (${reason})`,
              stackRevision: this.stackRevision,
              timelineEpoch: this.timelineEpoch,
              world: this.lastWorld!,
              shellState: this.lastShellState!,
              layers: this.committedLayers.map((l) => ({
                layerId: l.layerId,
                version: l.version,
                enabled: l.enabled,
                status: l.status,
              })),
            });
          }
        }
        if (outcome.quarantinedIds.length > 0 || outcome.recoveryMsg.length > 0) {
          this.emitRecoveryEvents(outcome.quarantinedIds, outcome.recoveryMsg, reason);
        }
        return;
      }

      for (const [id, rpc] of this.pendingRpcs.entries()) {
        this.pendingRpcs.delete(id);
        if (rpc.kind === 'stage_batch') {
          rpc.resolve({ type: 'sim:batch_failed', reqId: id, error: reason });
        } else if (rpc.kind === 'replace_layer') {
          rpc.resolve({
            type: 'sim:ack',
            reqId: id,
            ok: false,
            error: reason,
            stackRevision: this.stackRevision,
            timelineEpoch: this.timelineEpoch,
            world: this.lastWorld!,
            shellState: this.lastShellState!,
            layers: this.committedLayers.map((l) => ({
              layerId: l.layerId,
              version: l.version,
              enabled: l.enabled,
              status: l.status,
            })),
          });
        } else {
          rpc.reject(new Error(`SimWorker restarted during request: ${reason}`));
        }
      }

      const initialQuarantined: string[] = [];
      let recoveryMsg: string;

      if (exceededMaxRespawns) {
        this.resetToTurn0Seed();
        recoveryMsg = `Exceeded ${this.maxRespawns} respawns in ${this.respawnWindowMs / 1000}s; fell back to Turn 0 seed.`;
      } else if (culpritIdx >= 0 && culpritIdx < this.committedLayers.length) {
        const culprit = this.committedLayers[culpritIdx];
        culprit.enabled = false;
        culprit.status = 'quarantined';
        initialQuarantined.push(culprit.layerId);
        if (this.lastWorld && this.lastShellState) {
          purgeLayerFromWorld(this.lastWorld, this.lastShellState, culprit.layerId);
        }
        this.stackRevision += 1;
        this.timelineEpoch += 1;
        recoveryMsg = `Layer ${culprit.layerId} stalled and was quarantined (${reason}).`;
      } else {
        this.timelineEpoch += 1;
        recoveryMsg = `SimWorker recovered from checkpoint (${reason}).`;
      }

      const outcome = await this.bootWithRecoveryRetries(initialQuarantined, recoveryMsg, reason);
      if (this.terminated) return;

      this.emitRecoveryEvents(outcome.quarantinedIds, outcome.recoveryMsg, reason);
    })();

    try {
      await this.recoveringPromise;
    } finally {
      this.recoveringPromise = null;
    }
  }

  private emitRecoveryEvents(
    quarantinedIds: string[],
    recoveryMsg: string,
    reason: string,
  ): void {
    if (!this.lastWorld || !this.lastShellState) return;
    for (const qId of quarantinedIds) {
      const qEv: SimQuarantineEvent = {
        layerId: qId,
        reason,
        stackRevision: this.stackRevision,
        world: structuredClone(this.lastWorld),
        shellState: structuredClone(this.lastShellState),
      };
      for (const cb of this.quarantineListeners) cb(qEv);
    }
    const rEv: SimRecoveredEvent = {
      stackRevision: this.stackRevision,
      timelineEpoch: this.timelineEpoch,
      message: recoveryMsg,
      quarantinedLayerId: quarantinedIds[quarantinedIds.length - 1],
      world: structuredClone(this.lastWorld),
      shellState: structuredClone(this.lastShellState),
    };
    for (const cb of this.recoveredListeners) cb(rEv);
  }

  private handleWorkerMessage(msg: WorkerToHostMessage): void {
    switch (msg.type) {
      case 'sim:tick': {
        this.lastWorld = msg.world;
        this.lastShellState = msg.shellState;
        this.stackRevision = msg.stackRevision;
        this.timelineEpoch = msg.timelineEpoch;
        const ev: SimTickEvent = {
          world: msg.world,
          shellState: msg.shellState,
          cues: msg.cues,
          stackRevision: msg.stackRevision,
          timelineEpoch: msg.timelineEpoch,
        };
        for (const cb of this.tickListeners) cb(ev);
        return;
      }

      case 'sim:layer_quarantined': {
        this.lastWorld = msg.world;
        this.lastShellState = msg.shellState;
        this.stackRevision = msg.stackRevision;
        this.syncSummaries(msg.layers);
        const ev: SimQuarantineEvent = {
          layerId: msg.layerId,
          reason: msg.reason,
          stackRevision: msg.stackRevision,
          world: msg.world,
          shellState: msg.shellState,
        };
        for (const cb of this.quarantineListeners) cb(ev);
        return;
      }

      default: {
        const rpc = this.pendingRpcs.get(msg.reqId);
        if (!rpc) return;
        this.pendingRpcs.delete(msg.reqId);
        rpc.resolve(msg);
      }
    }
  }

  private async sendRpc(
    buildMsg: (reqId: number) => HostToWorkerMessage,
    kind: 'normal' | 'stage_batch' | 'replace_layer' = 'normal',
  ): Promise<WorkerToHostMessage> {
    if (this.recoveringPromise) {
      await this.recoveringPromise;
    }
    if (this.terminated || !this.worker) {
      throw new Error('SimHost is not running');
    }

    const reqId = this.nextReqId++;
    const promise = new Promise<WorkerToHostMessage>((resolve, reject) => {
      this.pendingRpcs.set(reqId, { resolve, reject, kind });
    });

    this.worker.postMessage(buildMsg(reqId));
    return promise;
  }

  async start(seed: SeedType, players: SimPlayerInfo[]): Promise<void> {
    this.seed = seed;
    const initial = createSeedWorld(seed, shufflePlayers(players));
    this.lastWorld = initial.world;
    this.lastShellState = initial.shellState;
    this.committedLayers = [];
    this.stackRevision = 0;
    this.timelineEpoch = 0;
    this.paused = false;
    this.terminated = false;
    await this.bootWorker();
  }

  async pause(): Promise<void> {
    if (this.paused) return;
    await this.sendRpc((reqId) => ({ type: 'sim:pause', reqId }));
    this.paused = true;
  }

  async resume(): Promise<void> {
    if (!this.paused) return;
    this.lastHeartbeatSeq = Atomics.load(this.sabView, SAB_HEARTBEAT_SEQ);
    this.lastProgressMs = Date.now();
    const res = await this.sendRpc((reqId) => ({ type: 'sim:resume', reqId }));
    if (res.type === 'sim:resumed') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
    }
    this.lastHeartbeatSeq = Atomics.load(this.sabView, SAB_HEARTBEAT_SEQ);
    this.lastProgressMs = Date.now();
    this.paused = false;
  }

  setInput(playerId: string, input: PlayerInput): void {
    if (this.terminated || !this.worker) return;
    this.worker.postMessage({
      type: 'sim:input',
      playerId,
      input,
    } satisfies HostToWorkerMessage);
  }

  async addPlayer(p: SimPlayerInfo): Promise<void> {
    const res = await this.sendRpc((reqId) => ({ type: 'sim:add_player', reqId, player: p }));
    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
    }
  }

  async removePlayer(playerId: string): Promise<void> {
    const res = await this.sendRpc((reqId) => ({ type: 'sim:remove_player', reqId, playerId }));
    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
    }
  }

  async stageBatch(batch: StageBatchReq): Promise<StageBatchResult> {
    for (const l of batch.layers) {
      this.layerCodeRegistry.set(codeKey(l.layerId, l.version), l.serverCode);
    }

    const res = await this.sendRpc(
      (reqId) => ({ type: 'sim:stage_batch', reqId, batch }),
      'stage_batch',
    );

    if (res.type === 'sim:batch_committed') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.syncSummaries(res.layers);
      return {
        ok: true,
        checkpoint: res.checkpoint,
        effectiveTick: res.effectiveTick,
        stackRevision: res.stackRevision,
      };
    }

    return {
      ok: false,
      error: res.type === 'sim:batch_failed' ? res.error : 'Batch staging failed',
    };
  }

  async toggleLayer(
    layerId: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; stackRevision: number; error?: string }> {
    const res = await this.sendRpc((reqId) => ({
      type: 'sim:toggle_layer',
      reqId,
      layerId,
      enabled,
    }));
    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.syncSummaries(res.layers);
      return { ok: res.ok, stackRevision: res.stackRevision, error: res.error };
    }
    return { ok: false, stackRevision: this.stackRevision, error: 'Unexpected worker response' };
  }

  async removeLayer(layerId: string): Promise<{ stackRevision: number }> {
    const res = await this.sendRpc((reqId) => ({
      type: 'sim:remove_layer',
      reqId,
      layerId,
    }));
    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.syncSummaries(res.layers);
    }
    return { stackRevision: this.stackRevision };
  }

  async replaceLayer(
    layerId: string,
    version: number,
    serverCode: string,
  ): Promise<{ ok: boolean; stackRevision: number; error?: string }> {
    this.layerCodeRegistry.set(codeKey(layerId, version), serverCode);
    const res = await this.sendRpc(
      (reqId) => ({
        type: 'sim:replace_layer',
        reqId,
        layerId,
        version,
        serverCode,
      }),
      'replace_layer',
    );
    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.syncSummaries(res.layers);
      return { ok: res.ok, stackRevision: res.stackRevision, error: res.error };
    }
    return { ok: false, stackRevision: this.stackRevision, error: 'Unexpected worker response' };
  }

  async restoreCheckpoint(
    cp: SimCheckpoint,
    activeRosterIds: string[],
    activeRosterInfo?: SimPlayerInfo[],
  ): Promise<{ stackRevision: number; timelineEpoch: number }> {
    const restoredWorld = structuredClone(cp.world);
    const restoredShell = structuredClone(cp.shellState);
    const allowedSet = new Set(activeRosterIds);

    // Prune expired seats not in connected + 15s-held active roster
    for (const pid of Object.keys(restoredWorld.players)) {
      if (!allowedSet.has(pid)) {
        delete restoredWorld.players[pid];
        delete restoredShell.coyoteTicks[pid];
        delete restoredShell.dashCooldown[pid];
        delete restoredShell.prevJump[pid];
        delete restoredShell.prevAction[pid];
        delete restoredShell.connected[pid];
      }
    }

    // Preserve live joiners who joined after the checkpoint was taken
    const infoMap = new Map((activeRosterInfo ?? []).map((p) => [p.id, p]));
    let nextIdx = Object.keys(restoredWorld.players).length;
    for (const pid of activeRosterIds) {
      if (restoredWorld.players[pid]) continue;
      const livePlayer = this.lastWorld?.players[pid];
      if (livePlayer) {
        restoredWorld.players[pid] = structuredClone(livePlayer);
      } else {
        const info = infoMap.get(pid);
        restoredWorld.players[pid] = createDefaultPlayer(
          pid,
          info?.name ?? pid,
          info?.color ?? '#ffffff',
          restoredWorld.arena.seedType,
          nextIdx++,
        );
      }
      restoredShell.coyoteTicks[pid] = this.lastShellState?.coyoteTicks[pid] ?? 0;
      restoredShell.dashCooldown[pid] = this.lastShellState?.dashCooldown[pid] ?? 0;
      restoredShell.prevJump[pid] = this.lastShellState?.prevJump[pid] ?? false;
      restoredShell.prevAction[pid] = this.lastShellState?.prevAction[pid] ?? false;
      restoredShell.connected[pid] = this.lastShellState?.connected[pid] ?? true;
    }

    const restoredLayers: SimLayerEntry[] = cp.layerStackSnapshot.map((s) => ({
      ...s,
      serverCode: this.layerCodeRegistry.get(codeKey(s.layerId, s.version)) ?? '',
    }));

    const nextStackRev = this.stackRevision + 1;
    const nextEpoch = this.timelineEpoch + 1;

    const res = await this.sendRpc((reqId) => ({
      type: 'sim:restore_checkpoint',
      reqId,
      world: restoredWorld,
      shellState: restoredShell,
      layers: restoredLayers,
      stackRevision: nextStackRev,
      timelineEpoch: nextEpoch,
    }));

    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.timelineEpoch = res.timelineEpoch;
      this.syncSummaries(res.layers);
    }

    return { stackRevision: this.stackRevision, timelineEpoch: this.timelineEpoch };
  }

  async resetRound(
    seed: SeedType,
    activeRoster: SimPlayerInfo[],
  ): Promise<{ stackRevision: number; timelineEpoch: number }> {
    this.seed = seed;
    const nextStackRev = this.stackRevision + 1;
    const nextEpoch = this.timelineEpoch + 1;

    const res = await this.sendRpc((reqId) => ({
      type: 'sim:reset_round',
      reqId,
      seed,
      activeRoster,
      stackRevision: nextStackRev,
      timelineEpoch: nextEpoch,
    }));

    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.timelineEpoch = res.timelineEpoch;
      this.syncSummaries(res.layers);
    }

    return { stackRevision: this.stackRevision, timelineEpoch: this.timelineEpoch };
  }

  async replaceMatch(
    seed: SeedType,
    layers: Array<{ layerId: string; version: number; serverCode: string; enabled: boolean }>,
    activeRoster: SimPlayerInfo[],
  ): Promise<{ stackRevision: number; timelineEpoch: number }> {
    this.seed = seed;
    const entries: SimLayerEntry[] = layers.map((l) => {
      this.layerCodeRegistry.set(codeKey(l.layerId, l.version), l.serverCode);
      return {
        layerId: l.layerId,
        version: l.version,
        serverCode: l.serverCode,
        enabled: l.enabled,
        status: 'active',
      };
    });

    const nextStackRev = this.stackRevision + 1;
    const nextEpoch = this.timelineEpoch + 1;

    const res = await this.sendRpc((reqId) => ({
      type: 'sim:replace_match',
      reqId,
      seed,
      layers: entries,
      activeRoster,
      stackRevision: nextStackRev,
      timelineEpoch: nextEpoch,
    }));

    if (res.type === 'sim:ack') {
      this.lastWorld = res.world;
      this.lastShellState = res.shellState;
      this.stackRevision = res.stackRevision;
      this.timelineEpoch = res.timelineEpoch;
      this.syncSummaries(res.layers);
    }

    return { stackRevision: this.stackRevision, timelineEpoch: this.timelineEpoch };
  }

  /** @internal Test helper to simulate an unattributed worker crash via real worker termination. */
  _terminateWorkerUnexpectedly(): void {
    if (!this.worker) return;
    Atomics.store(this.sabView, SAB_ACTIVE_LAYER_IDX, -1);
    Atomics.store(this.sabView, SAB_ACTIVE_HOOK_CODE, HOOK_NONE);
    void this.worker.terminate();
  }

  async terminate(): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;
    this.stopWatchdog();

    for (const [id, rpc] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(id);
      rpc.reject(new Error('SimHost terminated'));
    }

    await this.killCurrentWorker();
  }
}
