import { parentPort, workerData } from 'node:worker_threads';
import {
  CAPS,
  DEFAULT_PLAYER_HP,
  DT,
  encodeEntityTuple,
  type PlayerInput,
  type ShellSimState,
  type TickCues,
  type World,
} from '@patchwork/shared';
import type { CompiledLayer } from '../compiler/index.js';
import { createDefaultPlayer, stepBasePhysics } from '../physics/index.js';
import {
  QuickJsSandbox,
  applyLayerDamage,
  emptyTickCues,
  reconcileHookResult,
  type HookPlayerInput,
} from '../sandbox/index.js';

export interface PreFlightActiveLayer {
  layerId: string;
  serverCode: string;
  enabled: boolean;
}

export interface PreFlightCandidate {
  layerId: string;
  compiled: CompiledLayer;
}

export interface PreFlightBatchRequest {
  baseWorld: World;
  baseShellState: ShellSimState;
  activeLayers: PreFlightActiveLayer[];
  candidates: PreFlightCandidate[];
}

export interface PreFlightCandidateResult {
  layerId: string;
  ok: boolean;
  error?: string;
  p95Ms?: number;
}

export interface PreFlightBatchResponse {
  results: PreFlightCandidateResult[];
  droppedActiveLayerIds: string[];
}

export const PREFLIGHT_SAB_ACTIVE_IDX = 0;
export const PREFLIGHT_SAB_PHASE = 1;
export const PREFLIGHT_PHASE_BASELINE = 0;
export const PREFLIGHT_PHASE_STACKED_IDLE = 1;
export const PREFLIGHT_PHASE_STACKED_SYNTHETIC = 2;

export interface PreFlightWorkerRequestMsg {
  jobId: number;
  startIndex: number;
  alreadyNormalized: boolean;
  probeBaselineOnly?: { includeSynthetic: boolean };
  req: PreFlightBatchRequest;
}

export type PreFlightWorkerReplyMsg =
  | { type: 'candidate_start'; jobId: number; index: number }
  | { type: 'active_layer_dropped'; jobId: number; layerId: string }
  | {
      type: 'probe_baseline_result';
      jobId: number;
      ok: boolean;
      faultedActiveLayerId?: string;
      error?: string;
    }
  | {
      type: 'candidate_result';
      jobId: number;
      index: number;
      result: PreFlightCandidateResult;
      nextBaseline?: { world: World; shellState: ShellSimState };
    }
  | { type: 'job_done'; jobId: number }
  | {
      type: 'worker_fatal';
      jobId: number;
      index: number;
      faultedActiveLayerId?: string;
      faultedPhase?: number;
      error: string;
    };

export interface PreFlightWorkerData {
  activeSab: SharedArrayBuffer;
}

interface ActiveLayerEntry extends PreFlightActiveLayer {
  sabIdx: number;
}

interface ActiveTracker {
  currentActiveLayerId?: string;
  phase: number;
}

interface SimState {
  world: World;
  shellState: ShellSimState;
}

interface FairnessStats {
  deaths: Record<string, number>;
  damage: Record<string, number>;
  startScore: Record<string, number>;
  scoreDelta: Record<string, number>;
}

const PRNG_SEED = 0x50415443;
const WARMUP_TICKS = 5;
const IDLE_TICKS = 15;
const TOTAL_IDLE_TICKS = WARMUP_TICKS + IDLE_TICKS;
const SYNTHETIC_TICKS = 45;
const SINGLE_HOOK_TIMEOUT_MS = 50;
const CANDIDATE_HOOK_BUDGET_MS = 500;
const CANDIDATE_WALL_TIMEOUT_MS = 3000;
const CANDIDATE_P95_LIMIT_MS = 4;
const TOTAL_TICK_P95_LIMIT_MS = 20;
const RENDER_MAX_DURATION_MS = 8;
const MAX_NET_IDLE_DAMAGE = 25;
const MAX_NET_IDLE_SCORE = 3;

function percentile95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[idx];
}

function normalizeBaseline(baseWorld: World, baseShellState: ShellSimState): SimState {
  const world = structuredClone(baseWorld);
  const shellState = structuredClone(baseShellState);

  if (Object.keys(world.players).length === 0) {
    const seed = world.arena.seedType;
    const p1 = createDefaultPlayer('sim-p1', 'Sim1', '#f43f5e', seed, 0);
    const p2 = createDefaultPlayer('sim-p2', 'Sim2', '#38bdf8', seed, 1);
    world.players[p1.id] = p1;
    world.players[p2.id] = p2;
    for (const p of [p1, p2]) {
      shellState.coyoteTicks[p.id] = 0;
      shellState.dashCooldown[p.id] = 0;
      shellState.prevJump[p.id] = false;
      shellState.prevAction[p.id] = false;
      shellState.connected[p.id] = true;
    }
  }

  for (const p of Object.values(world.players)) {
    if (p.alive) {
      p.hp = DEFAULT_PLAYER_HP;
      p.maxHp = DEFAULT_PLAYER_HP;
      p.invulnTimer = 0;
      p.score = 0;
    }
  }

  shellState.scoreBuckets = {};
  shellState.damageBuckets = {};
  shellState.healBuckets = {};
  shellState.bannerCooldown = {};

  return { world, shellState };
}

function initFairnessStats(world: World): FairnessStats {
  const deaths: Record<string, number> = {};
  const damage: Record<string, number> = {};
  const startScore: Record<string, number> = {};
  const scoreDelta: Record<string, number> = {};
  for (const [id, p] of Object.entries(world.players)) {
    deaths[id] = 0;
    damage[id] = 0;
    startScore[id] = p.score;
    scoreDelta[id] = 0;
  }
  return { deaths, damage, startScore, scoreDelta };
}

function snapshotHpAlive(world: World): Record<string, { hp: number; alive: boolean }> {
  const snap: Record<string, { hp: number; alive: boolean }> = {};
  for (const [id, p] of Object.entries(world.players)) {
    snap[id] = { hp: p.hp, alive: p.alive };
  }
  return snap;
}

function recordFairnessStep(
  stats: FairnessStats,
  before: Record<string, { hp: number; alive: boolean }>,
  world: World,
): void {
  for (const [id, p] of Object.entries(world.players)) {
    const prev = before[id];
    if (prev) {
      if (prev.alive && !p.alive) {
        stats.deaths[id] = (stats.deaths[id] ?? 0) + 1;
      }
      if (prev.alive && p.hp < prev.hp) {
        stats.damage[id] = (stats.damage[id] ?? 0) + (prev.hp - p.hp);
      }
    }
    stats.scoreDelta[id] = p.score - (stats.startScore[id] ?? 0);
  }
}

function makeIdleInputs(world: World): Record<string, PlayerInput> {
  const inputs: Record<string, PlayerInput> = {};
  for (const [id, p] of Object.entries(world.players)) {
    inputs[id] = {
      up: false,
      down: false,
      left: false,
      right: false,
      jump: false,
      action: false,
      aimX: p.aimX,
      aimY: p.aimY,
      seq: world.tick,
    };
  }
  return inputs;
}

function makeSyntheticInputs(world: World, step: number): Record<string, PlayerInput> {
  const inputs: Record<string, PlayerInput> = {};
  const ids = Object.keys(world.players);
  const cx = world.arena.width / 2;
  const cy = world.arena.height / 2;

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const p = world.players[id];
    const phase = (step + i * 7) % 24;
    const towardCenter = step < 15;
    const left = towardCenter ? p.x > cx + 10 : phase >= 12;
    const right = towardCenter ? p.x < cx - 10 : phase < 12;
    const up = towardCenter ? p.y > cy + 10 : phase % 8 < 4;
    const down = towardCenter ? p.y < cy - 10 : phase % 8 >= 4;
    inputs[id] = {
      up,
      down,
      left,
      right,
      jump: step % 8 === 1 || step % 8 === 2,
      action: step % 6 === 2,
      aimX: cx,
      aimY: cy,
      seq: world.tick,
    };
  }
  return inputs;
}

function buildHookInputs(
  inputs: Record<string, PlayerInput>,
  shellState: ShellSimState,
): Record<string, HookPlayerInput> {
  const out: Record<string, HookPlayerInput> = {};
  for (const [pid, inp] of Object.entries(inputs)) {
    const prevJ = shellState.prevJump[pid] ?? false;
    const prevA = shellState.prevAction[pid] ?? false;
    out[pid] = {
      up: inp.up,
      down: inp.down,
      left: inp.left,
      right: inp.right,
      jump: inp.jump,
      jumpPressed: inp.jump && !prevJ,
      action: inp.action,
      actionPressed: inp.action && !prevA,
      aimX: inp.aimX,
      aimY: inp.aimY,
    };
  }
  return out;
}

function measureWireTickBytes(world: World, cues: TickCues): number {
  const packet = {
    type: 'world:tick',
    tick: world.tick,
    time: world.time,
    stackRevision: 1,
    timelineEpoch: 1,
    players: world.players,
    entities: world.entities.map(encodeEntityTuple),
    cues,
    layerStates: world.state,
  };
  return Buffer.byteLength(JSON.stringify(packet), 'utf8');
}

interface TickStepResult {
  ok: boolean;
  capExceeded: boolean;
  candMs: number;
  totalTickMs: number;
  cues: TickCues;
  failedLayerId?: string;
  error?: string;
}

function runSingleTick(
  sandbox: QuickJsSandbox,
  sim: SimState,
  layers: ActiveLayerEntry[],
  inputs: Record<string, PlayerInput>,
  candidateId: string | null,
  stats: FairnessStats | null,
  activeSabView: Int32Array | null,
  activeTracker: ActiveTracker,
  phase: number,
): TickStepResult {
  const tickStart = performance.now();
  sim.world.events = [];
  sim.world.tick += 1;
  sim.world.time += DT;

  const tickInputs: Record<string, PlayerInput> = {};
  for (const [pid, inp] of Object.entries(inputs)) {
    tickInputs[pid] = { ...inp };
  }
  const hookInputs = buildHookInputs(tickInputs, sim.shellState);
  const cues = emptyTickCues();
  let candMs = 0;
  let capExceeded = false;

  const anyBeforeMove = layers.some((l) => sandbox.hasHook(l.layerId, 'beforeMove'));
  if (anyBeforeMove) {
    sandbox.setWorldSnapshot(sim.world);
    for (const layer of layers) {
      if (!sandbox.hasHook(layer.layerId, 'beforeMove')) continue;
      const before = stats ? snapshotHpAlive(sim.world) : null;
      const t0 = performance.now();
      const isCandidate = layer.layerId === candidateId;
      activeTracker.currentActiveLayerId = isCandidate ? undefined : layer.layerId;
      activeTracker.phase = phase;
      if (activeSabView) {
        Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, phase);
        Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, isCandidate ? -1 : layer.sabIdx);
      }
      let res;
      try {
        res = sandbox.runHook(layer.layerId, 'beforeMove', {
          dt: DT,
          inputs: hookInputs,
          timeoutMs: SINGLE_HOOK_TIMEOUT_MS,
          allowEvictOther: false,
        });
        activeTracker.currentActiveLayerId = undefined;
      } finally {
        if (activeSabView) Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
      }
      if (res.oomEvictedLayerId) {
        return {
          ok: false,
          capExceeded: true,
          candMs,
          totalTickMs: performance.now() - tickStart,
          cues,
          failedLayerId: layer.layerId,
          error: `[${layer.layerId}.beforeMove] ${res.error ?? 'Memory limit exceeded'}`,
        };
      }
      const rec = reconcileHookResult(
        sim.world,
        sim.shellState,
        layer.layerId,
        res,
        true,
        tickInputs,
        cues,
      );
      const elapsed = performance.now() - t0;
      if (isCandidate) {
        candMs += elapsed;
        if (rec.capExceeded) capExceeded = true;
      }
      if (before && stats) recordFairnessStep(stats, before, sim.world);
      if (!rec.ok) {
        return {
          ok: false,
          capExceeded,
          candMs,
          totalTickMs: performance.now() - tickStart,
          cues,
          failedLayerId: layer.layerId,
          error: `[${layer.layerId}.beforeMove] ${rec.error ?? 'Hook failed'}`,
        };
      }
    }
  }

  const beforePhys = stats ? snapshotHpAlive(sim.world) : null;
  stepBasePhysics(sim.world, sim.shellState, tickInputs, DT, (lid, pid, amt) => {
    applyLayerDamage(sim.world, sim.shellState, lid, pid, amt);
  });
  if (beforePhys && stats) recordFairnessStep(stats, beforePhys, sim.world);

  const anyUpdate = layers.some((l) => sandbox.hasHook(l.layerId, 'update'));
  if (anyUpdate) {
    sandbox.setWorldSnapshot(sim.world);
    for (const layer of layers) {
      if (!sandbox.hasHook(layer.layerId, 'update')) continue;
      const before = stats ? snapshotHpAlive(sim.world) : null;
      const t0 = performance.now();
      const isCandidate = layer.layerId === candidateId;
      activeTracker.currentActiveLayerId = isCandidate ? undefined : layer.layerId;
      activeTracker.phase = phase;
      if (activeSabView) {
        Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, phase);
        Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, isCandidate ? -1 : layer.sabIdx);
      }
      let res;
      try {
        res = sandbox.runHook(layer.layerId, 'update', {
          dt: DT,
          inputs: hookInputs,
          timeoutMs: SINGLE_HOOK_TIMEOUT_MS,
          allowEvictOther: false,
        });
        activeTracker.currentActiveLayerId = undefined;
      } finally {
        if (activeSabView) Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
      }
      if (res.oomEvictedLayerId) {
        return {
          ok: false,
          capExceeded: true,
          candMs,
          totalTickMs: performance.now() - tickStart,
          cues,
          failedLayerId: layer.layerId,
          error: `[${layer.layerId}.update] ${res.error ?? 'Memory limit exceeded'}`,
        };
      }
      const rec = reconcileHookResult(
        sim.world,
        sim.shellState,
        layer.layerId,
        res,
        true,
        undefined,
        cues,
      );
      const elapsed = performance.now() - t0;
      if (isCandidate) {
        candMs += elapsed;
        if (rec.capExceeded) capExceeded = true;
      }
      if (before && stats) recordFairnessStep(stats, before, sim.world);
      if (!rec.ok) {
        return {
          ok: false,
          capExceeded,
          candMs,
          totalTickMs: performance.now() - tickStart,
          cues,
          failedLayerId: layer.layerId,
          error: `[${layer.layerId}.update] ${rec.error ?? 'Hook failed'}`,
        };
      }
    }
  }

  return {
    ok: true,
    capExceeded,
    candMs,
    totalTickMs: performance.now() - tickStart,
    cues,
  };
}

function isWasmAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'RuntimeError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /Aborted\(|Assertion failed|RuntimeError/i.test(msg);
}

function runBaselineProbeTicks(
  sandbox: QuickJsSandbox,
  acceptedBaseline: SimState,
  acceptedLayers: ActiveLayerEntry[],
  syntheticTicks: number,
  activeSabView: Int32Array | null,
  activeTracker: ActiveTracker,
): { ok: boolean; faultedActiveLayerId?: string; error?: string } {
  const probeSim = structuredClone(acceptedBaseline);
  sandbox.setWorldSnapshot(probeSim.world, PRNG_SEED);

  for (let t = 0; t < TOTAL_IDLE_TICKS; t++) {
    const step = runSingleTick(
      sandbox,
      probeSim,
      acceptedLayers,
      makeIdleInputs(probeSim.world),
      null,
      null,
      activeSabView,
      activeTracker,
      PREFLIGHT_PHASE_BASELINE,
    );
    if (!step.ok) {
      return {
        ok: false,
        faultedActiveLayerId: step.failedLayerId,
        error: step.error,
      };
    }
  }

  for (let t = 0; t < syntheticTicks; t++) {
    const step = runSingleTick(
      sandbox,
      probeSim,
      acceptedLayers,
      makeSyntheticInputs(probeSim.world, t),
      null,
      null,
      activeSabView,
      activeTracker,
      PREFLIGHT_PHASE_BASELINE,
    );
    if (!step.ok) {
      return {
        ok: false,
        faultedActiveLayerId: step.failedLayerId,
        error: step.error,
      };
    }
  }

  return { ok: true };
}

function probeActiveLayersClean(
  sandbox: QuickJsSandbox,
  acceptedBaseline: SimState,
  acceptedLayers: ActiveLayerEntry[],
  syntheticTicks: number,
  activeSabView: Int32Array | null,
  activeTracker: ActiveTracker,
): { ok: boolean; faultedActiveLayerId?: string; error?: string } {
  for (const layer of acceptedLayers) {
    activeTracker.currentActiveLayerId = layer.layerId;
    activeTracker.phase = PREFLIGHT_PHASE_BASELINE;
    if (activeSabView) {
      Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
      Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, layer.sabIdx);
    }
    try {
      sandbox.loadLayer(layer.layerId, layer.serverCode, SINGLE_HOOK_TIMEOUT_MS, {
        allowEvictOther: false,
      });
      activeTracker.currentActiveLayerId = undefined;
    } catch (err) {
      if (isWasmAbortError(err)) throw err;
      activeTracker.currentActiveLayerId = undefined;
      return {
        ok: false,
        faultedActiveLayerId: layer.layerId,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (activeSabView) Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
    }
  }

  return runBaselineProbeTicks(
    sandbox,
    acceptedBaseline,
    acceptedLayers,
    syntheticTicks,
    activeSabView,
    activeTracker,
  );
}

async function runBatchStreaming(
  msg: PreFlightWorkerRequestMsg,
  activeSabView: Int32Array | null,
  post: (reply: PreFlightWorkerReplyMsg) => void,
): Promise<void> {
  const { jobId, startIndex, alreadyNormalized, probeBaselineOnly, req } = msg;
  const sandbox = await QuickJsSandbox.create();
  let currentIndex = startIndex;
  let wasmAborted = false;
  const activeTracker: ActiveTracker = { phase: PREFLIGHT_PHASE_BASELINE };

  try {
    let acceptedBaseline: SimState = alreadyNormalized
      ? {
          world: structuredClone(req.baseWorld),
          shellState: structuredClone(req.baseShellState),
        }
      : normalizeBaseline(req.baseWorld, req.baseShellState);
    const acceptedLayers: ActiveLayerEntry[] = [];
    const rawActive = req.activeLayers.filter((l) => l.enabled);
    let nextSabIdx = 0;

    for (const layer of rawActive) {
      const sabIdx = nextSabIdx++;
      activeTracker.currentActiveLayerId = layer.layerId;
      activeTracker.phase = PREFLIGHT_PHASE_BASELINE;
      if (activeSabView) {
        Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
        Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, sabIdx);
      }
      try {
        sandbox.loadLayer(layer.layerId, layer.serverCode, SINGLE_HOOK_TIMEOUT_MS, {
          allowEvictOther: false,
        });
        acceptedLayers.push({ ...layer, sabIdx });
        activeTracker.currentActiveLayerId = undefined;
      } catch (err) {
        if (isWasmAbortError(err)) throw err;
        activeTracker.currentActiveLayerId = undefined;
        if (probeBaselineOnly) {
          post({
            type: 'probe_baseline_result',
            jobId,
            ok: false,
            faultedActiveLayerId: layer.layerId,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        post({ type: 'active_layer_dropped', jobId, layerId: layer.layerId });
      } finally {
        if (activeSabView) Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
      }
    }

    if (probeBaselineOnly) {
      const probe = runBaselineProbeTicks(
        sandbox,
        acceptedBaseline,
        acceptedLayers,
        probeBaselineOnly.includeSynthetic ? SYNTHETIC_TICKS : 0,
        activeSabView,
        activeTracker,
      );
      post({
        type: 'probe_baseline_result',
        jobId,
        ok: probe.ok,
        faultedActiveLayerId: probe.faultedActiveLayerId,
        error: probe.error,
      });
      return;
    }

    for (let offset = 0; offset < req.candidates.length; offset++) {
      const cand = req.candidates[offset];
      currentIndex = startIndex + offset;
      post({ type: 'candidate_start', jobId, index: currentIndex });

      try {
        let result = validateSingleCandidate(
          sandbox,
          acceptedBaseline,
          acceptedLayers,
          cand,
          activeSabView,
          activeTracker,
        );
        while (!result.ok && result.faultedActiveLayerId) {
          const dropId = result.faultedActiveLayerId;
          const dropIdx = acceptedLayers.findIndex((l) => l.layerId === dropId);
          if (dropIdx < 0) break;
          acceptedLayers.splice(dropIdx, 1);
          sandbox.unloadLayer(dropId);
          post({ type: 'active_layer_dropped', jobId, layerId: dropId });
          result = validateSingleCandidate(
            sandbox,
            acceptedBaseline,
            acceptedLayers,
            cand,
            activeSabView,
            activeTracker,
          );
        }

        if (result.ok && result.nextBaseline && result.acceptedEntry) {
          acceptedBaseline = result.nextBaseline;
          acceptedLayers.push({ ...result.acceptedEntry, sabIdx: nextSabIdx++ });
          post({
            type: 'candidate_result',
            jobId,
            index: currentIndex,
            result: { layerId: cand.layerId, ok: true, p95Ms: result.p95Ms },
            nextBaseline: acceptedBaseline,
          });
        } else {
          try {
            sandbox.unloadLayer(cand.layerId);
          } catch (unloadErr) {
            if (isWasmAbortError(unloadErr)) {
              wasmAborted = true;
              post({
                type: 'worker_fatal',
                jobId,
                index: currentIndex,
                faultedActiveLayerId: activeTracker.currentActiveLayerId,
                faultedPhase: activeTracker.phase,
                error: result.error ?? (unloadErr instanceof Error ? unloadErr.message : String(unloadErr)),
              });
              return;
            }
          }
          post({
            type: 'candidate_result',
            jobId,
            index: currentIndex,
            result: {
              layerId: cand.layerId,
              ok: false,
              error: result.error ?? 'Pre-flight validation failed',
            },
          });
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isWasmAbortError(err)) {
          wasmAborted = true;
          post({
            type: 'worker_fatal',
            jobId,
            index: currentIndex,
            faultedActiveLayerId: activeTracker.currentActiveLayerId,
            faultedPhase: activeTracker.phase,
            error: errMsg,
          });
          return;
        }
        try {
          sandbox.unloadLayer(cand.layerId);
        } catch (unloadErr) {
          if (isWasmAbortError(unloadErr)) {
            wasmAborted = true;
            post({
              type: 'worker_fatal',
              jobId,
              index: currentIndex,
              faultedActiveLayerId: activeTracker.currentActiveLayerId,
              faultedPhase: activeTracker.phase,
              error: errMsg,
            });
            return;
          }
        }
        post({
          type: 'candidate_result',
          jobId,
          index: currentIndex,
          result: { layerId: cand.layerId, ok: false, error: errMsg },
        });
      }
    }

    post({ type: 'job_done', jobId });
  } catch (err) {
    wasmAborted = true;
    post({
      type: 'worker_fatal',
      jobId,
      index: currentIndex,
      faultedActiveLayerId: activeTracker.currentActiveLayerId,
      faultedPhase: activeTracker.phase,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (activeSabView) {
      Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
      Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
    }
    if (wasmAborted) {
      process.exit(1);
    }
    try {
      sandbox.dispose();
    } catch {
      process.exit(1);
    }
  }
}

function validateSingleCandidate(
  sandbox: QuickJsSandbox,
  acceptedBaseline: SimState,
  acceptedLayers: ActiveLayerEntry[],
  cand: PreFlightCandidate,
  activeSabView: Int32Array | null,
  activeTracker: ActiveTracker,
): {
  ok: boolean;
  error?: string;
  faultedActiveLayerId?: string;
  p95Ms?: number;
  nextBaseline?: SimState;
  acceptedEntry?: PreFlightActiveLayer;
} {
  const wallStart = performance.now();
  let candHookBudgetMs = 0;
  activeTracker.currentActiveLayerId = undefined;

  try {
    sandbox.loadLayer(cand.layerId, cand.compiled.serverCode, SINGLE_HOOK_TIMEOUT_MS, {
      allowEvictOther: false,
    });
  } catch (err) {
    if (isWasmAbortError(err)) throw err;
    return {
      ok: false,
      error: `Load failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const setupState = structuredClone(acceptedBaseline);
  const candStats = initFairnessStats(setupState.world);

  if (sandbox.hasHook(cand.layerId, 'setup')) {
    sandbox.setWorldSnapshot(setupState.world, PRNG_SEED);
    const beforeSetup = snapshotHpAlive(setupState.world);
    const t0 = performance.now();
    const setupRes = sandbox.runHook(cand.layerId, 'setup', {
      timeoutMs: SINGLE_HOOK_TIMEOUT_MS,
      allowEvictOther: false,
    });
    if (setupRes.oomEvictedLayerId) {
      return { ok: false, error: `[setup] ${setupRes.error ?? 'Memory limit exceeded'}` };
    }
    const setupRec = reconcileHookResult(
      setupState.world,
      setupState.shellState,
      cand.layerId,
      setupRes,
      true,
    );
    candHookBudgetMs += performance.now() - t0;
    recordFairnessStep(candStats, beforeSetup, setupState.world);

    if (!setupRec.ok) {
      return { ok: false, error: `[setup] ${setupRec.error ?? 'Setup failed'}` };
    }
    if (setupRec.capExceeded) {
      return { ok: false, error: '[setup] Cap exceeded (entities or surfaces limit hit)' };
    }
    if (candHookBudgetMs > CANDIDATE_HOOK_BUDGET_MS) {
      return { ok: false, error: `Candidate exceeded ${CANDIDATE_HOOK_BUDGET_MS}ms hook budget` };
    }
  }

  const baselineSim = structuredClone(acceptedBaseline);
  const baseStats = initFairnessStats(baselineSim.world);
  sandbox.setWorldSnapshot(baselineSim.world, PRNG_SEED);

  for (let t = 0; t < TOTAL_IDLE_TICKS; t++) {
    const step = runSingleTick(
      sandbox,
      baselineSim,
      acceptedLayers,
      makeIdleInputs(baselineSim.world),
      null,
      baseStats,
      activeSabView,
      activeTracker,
      PREFLIGHT_PHASE_BASELINE,
    );
    if (!step.ok) {
      if (step.failedLayerId) {
        return {
          ok: false,
          faultedActiveLayerId: step.failedLayerId,
          error: `Baseline simulation failed: ${step.error}`,
        };
      }
      return { ok: false, error: `Baseline simulation failed: ${step.error}` };
    }
    if (performance.now() - wallStart > CANDIDATE_WALL_TIMEOUT_MS) {
      return { ok: false, error: `Pre-flight job exceeded ${CANDIDATE_WALL_TIMEOUT_MS}ms wall timeout` };
    }
  }

  const candidateSim = structuredClone(setupState);
  const candEntry: ActiveLayerEntry = {
    layerId: cand.layerId,
    serverCode: cand.compiled.serverCode,
    enabled: true,
    sabIdx: -1,
  };
  const stackedLayers = [...acceptedLayers, candEntry];
  const candTickSamples: number[] = [];
  const totalTickSamples: number[] = [];

  sandbox.setWorldSnapshot(candidateSim.world, PRNG_SEED);

  for (let t = 0; t < TOTAL_IDLE_TICKS; t++) {
    const step = runSingleTick(
      sandbox,
      candidateSim,
      stackedLayers,
      makeIdleInputs(candidateSim.world),
      cand.layerId,
      candStats,
      activeSabView,
      activeTracker,
      PREFLIGHT_PHASE_STACKED_IDLE,
    );
    candHookBudgetMs += step.candMs;
    candTickSamples.push(step.candMs);
    totalTickSamples.push(step.totalTickMs);

    if (!step.ok) {
      if (step.failedLayerId && step.failedLayerId !== cand.layerId) {
        const probe = probeActiveLayersClean(
          sandbox,
          acceptedBaseline,
          acceptedLayers,
          0,
          activeSabView,
          activeTracker,
        );
        if (!probe.ok && probe.faultedActiveLayerId) {
          return { ok: false, faultedActiveLayerId: probe.faultedActiveLayerId, error: probe.error };
        }
        return {
          ok: false,
          error: `Breaks active layer ${step.failedLayerId}: ${step.error ?? 'Hook failed'}`,
        };
      }
      return { ok: false, error: step.error };
    }
    if (step.capExceeded) return { ok: false, error: 'Cap exceeded during idle simulation' };
    if (candHookBudgetMs > CANDIDATE_HOOK_BUDGET_MS) {
      return { ok: false, error: `Candidate exceeded ${CANDIDATE_HOOK_BUDGET_MS}ms cumulative hook budget` };
    }
    if (performance.now() - wallStart > CANDIDATE_WALL_TIMEOUT_MS) {
      return { ok: false, error: `Pre-flight exceeded ${CANDIDATE_WALL_TIMEOUT_MS}ms wall timeout` };
    }
  }

  // Aligned baseline-diff fairness check (includes setup + 5 warm-up + 15 idle ticks)
  for (const pid of Object.keys(candidateSim.world.players)) {
    const netDeaths = (candStats.deaths[pid] ?? 0) - (baseStats.deaths[pid] ?? 0);
    if (netDeaths > 0) {
      return { ok: false, error: `Idle fairness violation: caused ${netDeaths} net new death(s)` };
    }
    const netDamage = (candStats.damage[pid] ?? 0) - (baseStats.damage[pid] ?? 0);
    if (netDamage > MAX_NET_IDLE_DAMAGE) {
      return {
        ok: false,
        error: `Idle fairness violation: caused ${netDamage.toFixed(1)} net idle damage (max ${MAX_NET_IDLE_DAMAGE})`,
      };
    }
    const netScore = Math.abs((candStats.scoreDelta[pid] ?? 0) - (baseStats.scoreDelta[pid] ?? 0));
    if (netScore > MAX_NET_IDLE_SCORE) {
      return {
        ok: false,
        error: `Idle fairness violation: caused ${netScore.toFixed(1)} net idle score delta (max ${MAX_NET_IDLE_SCORE})`,
      };
    }
  }

  for (let t = 0; t < SYNTHETIC_TICKS; t++) {
    const step = runSingleTick(
      sandbox,
      candidateSim,
      stackedLayers,
      makeSyntheticInputs(candidateSim.world, t),
      cand.layerId,
      null,
      activeSabView,
      activeTracker,
      PREFLIGHT_PHASE_STACKED_SYNTHETIC,
    );
    candHookBudgetMs += step.candMs;
    candTickSamples.push(step.candMs);
    totalTickSamples.push(step.totalTickMs);

    if (!step.ok) {
      if (step.failedLayerId && step.failedLayerId !== cand.layerId) {
        const probe = probeActiveLayersClean(
          sandbox,
          acceptedBaseline,
          acceptedLayers,
          t + 1,
          activeSabView,
          activeTracker,
        );
        if (!probe.ok && probe.faultedActiveLayerId) {
          return { ok: false, faultedActiveLayerId: probe.faultedActiveLayerId, error: probe.error };
        }
        return {
          ok: false,
          error: `Breaks active layer ${step.failedLayerId}: ${step.error ?? 'Hook failed'}`,
        };
      }
      return { ok: false, error: step.error };
    }
    if (step.capExceeded) return { ok: false, error: 'Cap exceeded during synthetic simulation' };
    if (candHookBudgetMs > CANDIDATE_HOOK_BUDGET_MS) {
      return { ok: false, error: `Candidate exceeded ${CANDIDATE_HOOK_BUDGET_MS}ms cumulative hook budget` };
    }
    if (performance.now() - wallStart > CANDIDATE_WALL_TIMEOUT_MS) {
      return { ok: false, error: `Pre-flight exceeded ${CANDIDATE_WALL_TIMEOUT_MS}ms wall timeout` };
    }

    if (t === 0 || t === SYNTHETIC_TICKS - 1 || t % 15 === 0) {
      const worldBytes = Buffer.byteLength(JSON.stringify(candidateSim.world), 'utf8');
      if (worldBytes > CAPS.MAX_WORLD_BYTES) {
        return {
          ok: false,
          error: `Serialized world exceeds ${CAPS.MAX_WORLD_BYTES} bytes (${worldBytes})`,
        };
      }
      const wireBytes = measureWireTickBytes(candidateSim.world, step.cues);
      if (wireBytes > CAPS.MAX_TICK_WIRE_BYTES) {
        return {
          ok: false,
          error: `Serialized world:tick packet exceeds ${CAPS.MAX_TICK_WIRE_BYTES} bytes (${wireBytes})`,
        };
      }
    }
  }

  const candP95 = percentile95(candTickSamples);
  const totalP95 = percentile95(totalTickSamples);
  if (candP95 > CANDIDATE_P95_LIMIT_MS) {
    return {
      ok: false,
      error: `Candidate hook p95 ${candP95.toFixed(2)}ms exceeded ${CANDIDATE_P95_LIMIT_MS}ms`,
    };
  }
  if (totalP95 > TOTAL_TICK_P95_LIMIT_MS) {
    return {
      ok: false,
      error: `Total stacked tick p95 ${totalP95.toFixed(2)}ms exceeded ${TOTAL_TICK_P95_LIMIT_MS}ms`,
    };
  }

  if (cand.compiled.exports.hasRenderBg || cand.compiled.exports.hasRender) {
    const renderRes = sandbox.runRenderTest(
      cand.compiled.renderTestCode,
      candidateSim.world,
      cand.layerId,
      SINGLE_HOOK_TIMEOUT_MS,
    );
    if (!renderRes.ok) {
      return { ok: false, error: `[render] ${renderRes.error ?? 'Render test failed'}` };
    }
    if (renderRes.opsCount > CAPS.MAX_DRAW_OPS_PER_LAYER) {
      return {
        ok: false,
        error: `[render] Draw ops ${renderRes.opsCount} exceeded ${CAPS.MAX_DRAW_OPS_PER_LAYER}`,
      };
    }
    if (renderRes.durationMs > RENDER_MAX_DURATION_MS) {
      return {
        ok: false,
        error: `[render] Execution ${renderRes.durationMs.toFixed(2)}ms exceeded ${RENDER_MAX_DURATION_MS}ms`,
      };
    }
  }

  const cleanupState = structuredClone(candidateSim);
  if (sandbox.hasHook(cand.layerId, 'cleanup')) {
    sandbox.setWorldSnapshot(cleanupState.world);
    const cleanRes = sandbox.runHook(cand.layerId, 'cleanup', {
      timeoutMs: SINGLE_HOOK_TIMEOUT_MS,
      allowEvictOther: false,
    });
    if (cleanRes.oomEvictedLayerId) {
      return { ok: false, error: `[cleanup] ${cleanRes.error ?? 'Memory limit exceeded'}` };
    }
    const cleanRec = reconcileHookResult(
      cleanupState.world,
      cleanupState.shellState,
      cand.layerId,
      cleanRes,
      true,
    );
    if (!cleanRec.ok) {
      return { ok: false, error: `[cleanup] ${cleanRec.error ?? 'Cleanup failed'}` };
    }
  }

  return {
    ok: true,
    p95Ms: candP95,
    nextBaseline: setupState,
    acceptedEntry: candEntry,
  };
}

if (parentPort) {
  const port = parentPort;
  const data = workerData as PreFlightWorkerData | undefined;
  const activeSabView = data?.activeSab ? new Int32Array(data.activeSab) : null;
  if (activeSabView) {
    Atomics.store(activeSabView, PREFLIGHT_SAB_ACTIVE_IDX, -1);
    Atomics.store(activeSabView, PREFLIGHT_SAB_PHASE, PREFLIGHT_PHASE_BASELINE);
  }
  port.on('message', (msg: PreFlightWorkerRequestMsg) => {
    void runBatchStreaming(msg, activeSabView, (reply) => port.postMessage(reply));
  });
}
