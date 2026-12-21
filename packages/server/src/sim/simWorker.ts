import { parentPort, workerData } from 'node:worker_threads';
import {
  CAPS,
  DT,
  TICK_HZ,
  type PlayerInput,
  type SeedType,
  type ShellSimState,
  type World,
} from '@patchwork/shared';
import { createDefaultPlayer, createSeedWorld, stepBasePhysics } from '../physics/index.js';
import {
  QuickJsSandbox,
  applyLayerDamage,
  emptyTickCues,
  purgeLayerFromWorld,
  reconcileHookResult,
  type HookPlayerInput,
} from '../sandbox/index.js';
import {
  HOOK_BEFORE_MOVE,
  HOOK_CLEANUP,
  HOOK_NONE,
  HOOK_SETUP,
  HOOK_UPDATE,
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
  type SimWorkerData,
  type StageBatchReq,
  type WorkerToHostMessage,
} from './simProtocol.js';

const PER_LAYER_OVERRUN_MS = 6;
const TOTAL_STACK_OVERRUN_MS = 20;
const CONSECUTIVE_OVERRUN_LIMIT = 3;
const TICK_INTERVAL_MS = 1000 / TICK_HZ;

function summarizeLayers(layers: SimLayerEntry[]): SimLayerSummary[] {
  return layers.map((l) => ({
    layerId: l.layerId,
    version: l.version,
    enabled: l.enabled,
    status: l.status,
  }));
}

function shufflePlayers(players: SimPlayerInfo[]): SimPlayerInfo[] {
  const arr = players.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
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

async function main(): Promise<void> {
  if (!parentPort) return;
  const port = parentPort;
  const data = workerData as SimWorkerData;
  const sabView = new Int32Array(data.sab);
  const hookTimeoutMs = data.hookTimeoutMs ?? 50;

  Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, -1);
  Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_NONE);
  Atomics.store(sabView, SAB_WORKER_READY, 0);

  const sandbox = await QuickJsSandbox.create();

  let world: World | null = null;
  let shellState: ShellSimState | null = null;
  let layers: SimLayerEntry[] = [];
  let stackRevision = 0;
  let timelineEpoch = 0;
  let paused = true;
  let tickTimer: NodeJS.Timeout | null = null;
  let checkpointSeq = 0;

  const latestInputs: Record<string, PlayerInput> = {};
  const slowTicks = new Map<string, number>();
  let stackOverrunTicks = 0;

  function post(msg: WorkerToHostMessage): void {
    port.postMessage(msg);
  }

  function clearSabActive(): void {
    Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_NONE);
    Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, -1);
  }

  function stopLoop(): void {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function startLoop(): void {
    stopLoop();
    if (paused) return;
    tickTimer = setInterval(() => {
      if (!paused) runTick();
    }, TICK_INTERVAL_MS);
  }

  function disableAndPurgeLayer(
    idx: number,
    targetWorld: World,
    targetShell: ShellSimState,
    runCleanup: boolean,
  ): void {
    const layer = layers[idx];
    if (!layer) return;

    if (runCleanup && sandbox.hasHook(layer.layerId, 'cleanup')) {
      Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, idx);
      Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_CLEANUP);
      try {
        sandbox.setWorldSnapshot(targetWorld);
        const res = sandbox.runHook(layer.layerId, 'cleanup', {
          timeoutMs: Math.min(hookTimeoutMs, 50),
          allowEvictOther: false,
        });
        if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
          handleOomEvictions([res.oomEvictedLayerId]);
        }
        reconcileHookResult(targetWorld, targetShell, layer.layerId, res, false);
      } catch {
      } finally {
        clearSabActive();
      }
    }

    purgeLayerFromWorld(targetWorld, targetShell, layer.layerId);
    slowTicks.delete(layer.layerId);
  }

  function handleOomEvictions(
    evictedIds: string[],
    reason = 'InternalError: out of memory (exceeded 32 MB aggregate room memory limit)',
    extraWorld?: World,
    extraShell?: ShellSimState,
  ): void {
    for (const evictedId of evictedIds) {
      if (extraWorld && extraShell) {
        purgeLayerFromWorld(extraWorld, extraShell, evictedId);
      }
      const evictedIdx = layers.findIndex((l) => l.layerId === evictedId);
      if (evictedIdx >= 0) {
        quarantineLayer(evictedIdx, reason);
      }
    }
  }

  function quarantineLayer(idx: number, reason: string): void {
    if (!world || !shellState) return;
    const layer = layers[idx];
    if (!layer || layer.status === 'quarantined') return;

    layer.enabled = false;
    layer.status = 'quarantined';
    disableAndPurgeLayer(idx, world, shellState, false);
    sandbox.unloadLayer(layer.layerId);
    stackRevision += 1;

    post({
      type: 'sim:layer_quarantined',
      layerId: layer.layerId,
      reason,
      stackRevision,
      world,
      shellState,
      layers: summarizeLayers(layers),
    });
  }

  function runTick(): void {
    if (!world || !shellState) return;

    world.events = [];
    world.tick += 1;
    world.time += DT;

    const tickInputs: Record<string, PlayerInput> = {};
    for (const pid of Object.keys(world.players)) {
      const inp = latestInputs[pid];
      tickInputs[pid] = inp
        ? { ...inp }
        : {
            up: false,
            down: false,
            left: false,
            right: false,
            jump: false,
            action: false,
            aimX: world.players[pid].aimX,
            aimY: world.players[pid].aimY,
            seq: 0,
          };
    }

    const hookInputs = buildHookInputs(tickInputs, shellState);
    const cues = emptyTickCues();
    const layerMs = new Map<string, number>();
    let totalStackMs = 0;

    const anyBeforeMove = layers.some(
      (l) => l.enabled && l.status === 'active' && sandbox.hasHook(l.layerId, 'beforeMove'),
    );
    if (anyBeforeMove) {
      sandbox.setWorldSnapshot(world);
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i];
        if (!layer.enabled || layer.status !== 'active') continue;
        if (!sandbox.hasHook(layer.layerId, 'beforeMove')) continue;

        Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
        Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_BEFORE_MOVE);
        const t0 = performance.now();
        let res;
        try {
          res = sandbox.runHook(layer.layerId, 'beforeMove', {
            dt: DT,
            inputs: hookInputs,
            timeoutMs: hookTimeoutMs,
          });
        } catch (err) {
          res = {
            ok: false,
            durationMs: performance.now() - t0,
            error: err instanceof Error ? err.message : String(err),
            commands: [],
          };
        } finally {
          clearSabActive();
        }
        const rec = reconcileHookResult(
          world,
          shellState,
          layer.layerId,
          res,
          false,
          tickInputs,
          cues,
        );
        const elapsed = performance.now() - t0;
        layerMs.set(layer.layerId, (layerMs.get(layer.layerId) ?? 0) + elapsed);
        totalStackMs += elapsed;

        if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
          handleOomEvictions([res.oomEvictedLayerId]);
        }
        if (!rec.ok && (!res.oomEvictedLayerId || res.oomEvictedLayerId === layer.layerId)) {
          quarantineLayer(i, rec.error ?? 'beforeMove hook failed');
        }
      }
    }

    stepBasePhysics(world, shellState, tickInputs, DT, (lid, pid, amt) => {
      if (world && shellState) {
        applyLayerDamage(world, shellState, lid, pid, amt);
      }
    });

    const anyUpdate = layers.some(
      (l) => l.enabled && l.status === 'active' && sandbox.hasHook(l.layerId, 'update'),
    );
    if (anyUpdate) {
      sandbox.setWorldSnapshot(world);
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i];
        if (!layer.enabled || layer.status !== 'active') continue;
        if (!sandbox.hasHook(layer.layerId, 'update')) continue;

        Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
        Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_UPDATE);
        const t0 = performance.now();
        let res;
        try {
          res = sandbox.runHook(layer.layerId, 'update', {
            dt: DT,
            inputs: hookInputs,
            timeoutMs: hookTimeoutMs,
          });
        } catch (err) {
          res = {
            ok: false,
            durationMs: performance.now() - t0,
            error: err instanceof Error ? err.message : String(err),
            commands: [],
          };
        } finally {
          clearSabActive();
        }
        const rec = reconcileHookResult(
          world,
          shellState,
          layer.layerId,
          res,
          false,
          undefined,
          cues,
        );
        const elapsed = performance.now() - t0;
        layerMs.set(layer.layerId, (layerMs.get(layer.layerId) ?? 0) + elapsed);
        totalStackMs += elapsed;

        if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
          handleOomEvictions([res.oomEvictedLayerId]);
        }
        if (!rec.ok && (!res.oomEvictedLayerId || res.oomEvictedLayerId === layer.layerId)) {
          quarantineLayer(i, rec.error ?? 'update hook failed');
        }
      }
    }

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer.enabled || layer.status !== 'active') continue;
      const ms = layerMs.get(layer.layerId) ?? 0;
      if (ms > PER_LAYER_OVERRUN_MS) {
        const nextCount = (slowTicks.get(layer.layerId) ?? 0) + 1;
        slowTicks.set(layer.layerId, nextCount);
        if (nextCount >= CONSECUTIVE_OVERRUN_LIMIT) {
          quarantineLayer(
            i,
            `Layer exceeded ${PER_LAYER_OVERRUN_MS}ms for ${CONSECUTIVE_OVERRUN_LIMIT} consecutive ticks`,
          );
        }
      } else {
        slowTicks.set(layer.layerId, 0);
      }
    }

    if (totalStackMs > TOTAL_STACK_OVERRUN_MS) {
      stackOverrunTicks += 1;
      if (stackOverrunTicks >= CONSECUTIVE_OVERRUN_LIMIT) {
        let slowestIdx = -1;
        let slowestMs = -1;
        for (let i = 0; i < layers.length; i++) {
          const l = layers[i];
          if (!l.enabled || l.status !== 'active') continue;
          const ms = layerMs.get(l.layerId) ?? 0;
          if (ms > slowestMs) {
            slowestMs = ms;
            slowestIdx = i;
          }
        }
        stackOverrunTicks = 0;
        if (slowestIdx >= 0) {
          quarantineLayer(
            slowestIdx,
            `Stack exceeded ${TOTAL_STACK_OVERRUN_MS}ms for ${CONSECUTIVE_OVERRUN_LIMIT} consecutive ticks`,
          );
        }
      }
    } else {
      stackOverrunTicks = 0;
    }

    Atomics.add(sabView, SAB_HEARTBEAT_SEQ, 1);

    post({
      type: 'sim:tick',
      world,
      shellState,
      cues,
      stackRevision,
      timelineEpoch,
    });
  }

  function handleStageBatch(reqId: number, batch: StageBatchReq): void {
    if (!world || !shellState) {
      post({ type: 'sim:batch_failed', reqId, error: 'SimWorker not initialized' });
      return;
    }
    if (layers.length + batch.layers.length > CAPS.MAX_STORED_LAYERS) {
      post({
        type: 'sim:batch_failed',
        reqId,
        error: `Layer cap reached (${CAPS.MAX_STORED_LAYERS})`,
      });
      return;
    }

    const existingIds = new Set(layers.map((l) => l.layerId));
    const seenBatchIds = new Set<string>();
    for (const item of batch.layers) {
      if (existingIds.has(item.layerId) || seenBatchIds.has(item.layerId)) {
        post({
          type: 'sim:batch_failed',
          reqId,
          error: `Duplicate layerId in batch: ${item.layerId}`,
        });
        return;
      }
      seenBatchIds.add(item.layerId);
    }

    const checkpoint: SimCheckpoint = {
      checkpointId: `cp-${Date.now()}-${++checkpointSeq}`,
      stackRevision,
      batchId: batch.batchId,
      world: structuredClone(world),
      shellState: structuredClone(shellState),
      layerStackSnapshot: summarizeLayers(layers),
    };

    const stagedWorld = structuredClone(world);
    const stagedShell = structuredClone(shellState);
    const loadedIds: string[] = [];

    try {
      for (let k = 0; k < batch.layers.length; k++) {
        const item = batch.layers[k];
        Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, SAB_STAGED_LAYER_OFFSET + k);
        Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);

        const loaded = sandbox.loadLayer(item.layerId, item.serverCode, hookTimeoutMs, {
          allowEvictOther: true,
        });
        if (loaded.evictedLayerIds.length > 0) {
          handleOomEvictions(
            loaded.evictedLayerIds,
            'InternalError: out of memory (exceeded 32 MB aggregate room memory limit)',
            stagedWorld,
            stagedShell,
          );
        }
        loadedIds.push(item.layerId);

        if (sandbox.hasHook(item.layerId, 'setup')) {
          sandbox.setWorldSnapshot(stagedWorld);
          const res = sandbox.runHook(item.layerId, 'setup', {
            timeoutMs: hookTimeoutMs,
            allowEvictOther: false,
          });
          if (res.oomEvictedLayerId && res.oomEvictedLayerId !== item.layerId) {
            handleOomEvictions([res.oomEvictedLayerId], undefined, stagedWorld, stagedShell);
          }
          const rec = reconcileHookResult(stagedWorld, stagedShell, item.layerId, res, false);
          if (!rec.ok || rec.capExceeded) {
            throw new Error(rec.error ?? 'Staged layer setup exceeded capacity');
          }
        }
        clearSabActive();
      }
    } catch (err) {
      clearSabActive();
      for (const id of loadedIds) {
        sandbox.unloadLayer(id);
      }
      post({
        type: 'sim:batch_failed',
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    world = stagedWorld;
    shellState = stagedShell;
    for (const item of batch.layers) {
      layers.push({
        layerId: item.layerId,
        version: item.version,
        serverCode: item.serverCode,
        enabled: true,
        status: 'active',
      });
    }
    stackRevision += 1;

    post({
      type: 'sim:batch_committed',
      reqId,
      checkpoint,
      effectiveTick: world.tick,
      stackRevision,
      world,
      shellState,
      layers: summarizeLayers(layers),
    });
  }

  function handleResetRound(
    reqId: number,
    seed: SeedType,
    activeRoster: SimPlayerInfo[],
    nextStackRev: number,
    nextEpoch: number,
  ): void {
    if (!world || !shellState) return;

    const previouslyEnabled = new Set<string>();
    for (let i = layers.length - 1; i >= 0; i--) {
      if (layers[i].enabled && layers[i].status === 'active') {
        previouslyEnabled.add(layers[i].layerId);
        disableAndPurgeLayer(i, world, shellState, true);
      }
    }

    const fresh = createSeedWorld(seed, shufflePlayers(activeRoster));
    world = fresh.world;
    shellState = fresh.shellState;
    slowTicks.clear();
    stackOverrunTicks = 0;

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!previouslyEnabled.has(layer.layerId)) continue;
      if (sandbox.hasHook(layer.layerId, 'setup')) {
        Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
        Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
        try {
          sandbox.setWorldSnapshot(world);
          const res = sandbox.runHook(layer.layerId, 'setup', {
            timeoutMs: hookTimeoutMs,
            allowEvictOther: false,
          });
          if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
            handleOomEvictions([res.oomEvictedLayerId]);
          }
          const rec = reconcileHookResult(world, shellState, layer.layerId, res, false);
          if (!rec.ok) {
            layer.enabled = false;
            layer.status = 'quarantined';
            sandbox.unloadLayer(layer.layerId);
            purgeLayerFromWorld(world, shellState, layer.layerId);
          }
        } finally {
          clearSabActive();
        }
      }
    }

    stackRevision = nextStackRev;
    timelineEpoch = nextEpoch;

    post({
      type: 'sim:ack',
      reqId,
      ok: true,
      stackRevision,
      timelineEpoch,
      world,
      shellState,
      layers: summarizeLayers(layers),
    });
  }

  function handleReplaceMatch(
    reqId: number,
    seed: SeedType,
    nextLayers: SimLayerEntry[],
    activeRoster: SimPlayerInfo[],
    nextStackRev: number,
    nextEpoch: number,
  ): void {
    for (const old of layers) {
      sandbox.unloadLayer(old.layerId);
    }
    const fresh = createSeedWorld(seed, shufflePlayers(activeRoster));
    world = fresh.world;
    shellState = fresh.shellState;
    layers = nextLayers.map((l) => ({ ...l }));
    slowTicks.clear();
    stackOverrunTicks = 0;

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer.enabled || layer.status !== 'active') continue;
      Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
      Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
      try {
        const loaded = sandbox.loadLayer(layer.layerId, layer.serverCode, hookTimeoutMs, {
          allowEvictOther: true,
        });
        if (loaded.evictedLayerIds.length > 0) {
          handleOomEvictions(loaded.evictedLayerIds);
        }
        if (sandbox.hasHook(layer.layerId, 'setup')) {
          sandbox.setWorldSnapshot(world);
          const res = sandbox.runHook(layer.layerId, 'setup', {
            timeoutMs: hookTimeoutMs,
            allowEvictOther: false,
          });
          if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
            handleOomEvictions([res.oomEvictedLayerId]);
          }
          const rec = reconcileHookResult(world, shellState, layer.layerId, res, false);
          if (!rec.ok) {
            layer.enabled = false;
            layer.status = 'quarantined';
            sandbox.unloadLayer(layer.layerId);
            purgeLayerFromWorld(world, shellState, layer.layerId);
          }
        }
      } catch {
        layer.enabled = false;
        layer.status = 'quarantined';
        sandbox.unloadLayer(layer.layerId);
        purgeLayerFromWorld(world, shellState, layer.layerId);
      } finally {
        clearSabActive();
      }
    }

    stackRevision = nextStackRev;
    timelineEpoch = nextEpoch;

    post({
      type: 'sim:ack',
      reqId,
      ok: true,
      stackRevision,
      timelineEpoch,
      world,
      shellState,
      layers: summarizeLayers(layers),
    });
  }

  port.on('message', (msg: HostToWorkerMessage) => {
    switch (msg.type) {
      case 'sim:init': {
        for (const old of layers) {
          sandbox.unloadLayer(old.layerId);
        }
        world = msg.world;
        shellState = msg.shellState;
        layers = msg.layers.map((l) => ({ ...l }));
        stackRevision = msg.stackRevision;
        timelineEpoch = msg.timelineEpoch;
        paused = msg.paused;
        slowTicks.clear();
        stackOverrunTicks = 0;

        for (let i = 0; i < layers.length; i++) {
          const layer = layers[i];
          if (!layer.enabled || layer.status === 'quarantined') continue;
          Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
          Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
          try {
            const loaded = sandbox.loadLayer(layer.layerId, layer.serverCode, hookTimeoutMs, {
              allowEvictOther: true,
            });
            if (loaded.evictedLayerIds.length > 0) {
              handleOomEvictions(loaded.evictedLayerIds);
            }
          } catch {
            layer.enabled = false;
            layer.status = 'quarantined';
            sandbox.unloadLayer(layer.layerId);
            purgeLayerFromWorld(world, shellState, layer.layerId);
          } finally {
            clearSabActive();
          }
        }

        if (!paused) {
          Atomics.store(sabView, SAB_WORKER_READY, 1);
          startLoop();
        } else {
          Atomics.store(sabView, SAB_WORKER_READY, 0);
          stopLoop();
        }

        post({
          type: 'sim:ready',
          reqId: msg.reqId,
          world,
          shellState,
          layers: summarizeLayers(layers),
          stackRevision,
          timelineEpoch,
        });
        break;
      }

      case 'sim:pause': {
        paused = true;
        Atomics.store(sabView, SAB_WORKER_READY, 0);
        stopLoop();
        post({ type: 'sim:paused', reqId: msg.reqId });
        break;
      }

      case 'sim:resume': {
        paused = false;
        // Run the first resumed tick before restoring WORKER_READY = 1
        runTick();
        Atomics.store(sabView, SAB_WORKER_READY, 1);
        startLoop();
        post({
          type: 'sim:resumed',
          reqId: msg.reqId,
          world: world!,
          shellState: shellState!,
        });
        break;
      }

      case 'sim:input': {
        latestInputs[msg.playerId] = msg.input;
        break;
      }

      case 'sim:add_player': {
        if (!world || !shellState) return;
        const p = msg.player;
        if (!world.players[p.id]) {
          const idx = Object.keys(world.players).length;
          world.players[p.id] = createDefaultPlayer(p.id, p.name, p.color, world.arena.seedType, idx);
          shellState.coyoteTicks[p.id] = 0;
          shellState.dashCooldown[p.id] = 0;
          shellState.prevJump[p.id] = false;
          shellState.prevAction[p.id] = false;
          shellState.connected[p.id] = true;
        } else {
          world.players[p.id].name = p.name;
          world.players[p.id].color = p.color;
          shellState.connected[p.id] = true;
        }
        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok: true,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:remove_player': {
        if (!world || !shellState) return;
        delete world.players[msg.playerId];
        delete latestInputs[msg.playerId];
        delete shellState.coyoteTicks[msg.playerId];
        delete shellState.dashCooldown[msg.playerId];
        delete shellState.prevJump[msg.playerId];
        delete shellState.prevAction[msg.playerId];
        delete shellState.connected[msg.playerId];
        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok: true,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:stage_batch': {
        handleStageBatch(msg.reqId, msg.batch);
        break;
      }

      case 'sim:toggle_layer': {
        if (!world || !shellState) return;
        const idx = layers.findIndex((l) => l.layerId === msg.layerId);
        if (idx < 0) {
          post({
            type: 'sim:ack',
            reqId: msg.reqId,
            ok: false,
            error: `Layer ${msg.layerId} not found`,
            stackRevision,
            timelineEpoch,
            world,
            shellState,
            layers: summarizeLayers(layers),
          });
          return;
        }
        const layer = layers[idx];
        if (!msg.enabled) {
          if (layer.enabled) {
            disableAndPurgeLayer(idx, world, shellState, true);
          } else {
            purgeLayerFromWorld(world, shellState, layer.layerId);
          }
          sandbox.unloadLayer(layer.layerId);
          layer.enabled = false;
          stackRevision += 1;
          post({
            type: 'sim:ack',
            reqId: msg.reqId,
            ok: true,
            stackRevision,
            timelineEpoch,
            world,
            shellState,
            layers: summarizeLayers(layers),
          });
          return;
        }

        // Enabling: load layer if not loaded and run setup once on cloned state to keep atomic
        if (layer.enabled && layer.status === 'active') {
          post({
            type: 'sim:ack',
            reqId: msg.reqId,
            ok: true,
            stackRevision,
            timelineEpoch,
            world,
            shellState,
            layers: summarizeLayers(layers),
          });
          return;
        }
        const cloneWorld = structuredClone(world);
        const cloneShell = structuredClone(shellState);
        purgeLayerFromWorld(cloneWorld, cloneShell, layer.layerId);
        let ok = true;
        let error: string | undefined;
        Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, idx);
        Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
        try {
          const loaded = sandbox.loadLayer(layer.layerId, layer.serverCode, hookTimeoutMs, {
            allowEvictOther: true,
          });
          if (loaded.evictedLayerIds.length > 0) {
            handleOomEvictions(loaded.evictedLayerIds, undefined, cloneWorld, cloneShell);
          }
          if (sandbox.hasHook(layer.layerId, 'setup')) {
            sandbox.setWorldSnapshot(cloneWorld);
            const res = sandbox.runHook(layer.layerId, 'setup', {
              timeoutMs: hookTimeoutMs,
              allowEvictOther: false,
            });
            if (res.oomEvictedLayerId && res.oomEvictedLayerId !== layer.layerId) {
              handleOomEvictions([res.oomEvictedLayerId], undefined, cloneWorld, cloneShell);
            }
            const rec = reconcileHookResult(cloneWorld, cloneShell, layer.layerId, res, false);
            if (!rec.ok || rec.capExceeded) {
              ok = false;
              error = rec.error ?? 'Layer setup failed';
            }
          }
        } catch (err) {
          ok = false;
          error = err instanceof Error ? err.message : String(err);
        } finally {
          clearSabActive();
        }
        if (!ok) {
          sandbox.unloadLayer(layer.layerId);
        }
        if (ok) {
          world = cloneWorld;
          shellState = cloneShell;
          layer.enabled = true;
          layer.status = 'active';
          stackRevision += 1;
        }
        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok,
          error,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:remove_layer': {
        if (!world || !shellState) return;
        const idx = layers.findIndex((l) => l.layerId === msg.layerId);
        if (idx >= 0) {
          disableAndPurgeLayer(idx, world, shellState, layers[idx].enabled);
          sandbox.unloadLayer(msg.layerId);
          layers.splice(idx, 1);
          stackRevision += 1;
        }
        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok: true,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:replace_layer': {
        if (!world || !shellState) return;
        const idx = layers.findIndex((l) => l.layerId === msg.layerId);
        if (idx < 0) {
          post({
            type: 'sim:ack',
            reqId: msg.reqId,
            ok: false,
            error: `Layer ${msg.layerId} not found`,
            stackRevision,
            timelineEpoch,
            world,
            shellState,
            layers: summarizeLayers(layers),
          });
          return;
        }
        const prev = layers[idx];
        const cloneWorld = structuredClone(world);
        const cloneShell = structuredClone(shellState);
        if (prev.enabled) {
          disableAndPurgeLayer(idx, cloneWorld, cloneShell, true);
        } else {
          purgeLayerFromWorld(cloneWorld, cloneShell, prev.layerId);
        }

        let ok = true;
        let error: string | undefined;
        try {
          Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, SAB_STAGED_LAYER_OFFSET);
          Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
          const loaded = sandbox.loadLayer(msg.layerId, msg.serverCode, hookTimeoutMs, {
            allowEvictOther: true,
          });
          if (loaded.evictedLayerIds.length > 0) {
            handleOomEvictions(loaded.evictedLayerIds, undefined, cloneWorld, cloneShell);
          }
          if (sandbox.hasHook(msg.layerId, 'setup')) {
            sandbox.setWorldSnapshot(cloneWorld);
            const res = sandbox.runHook(msg.layerId, 'setup', {
              timeoutMs: hookTimeoutMs,
              allowEvictOther: false,
            });
            if (res.oomEvictedLayerId && res.oomEvictedLayerId !== msg.layerId) {
              handleOomEvictions([res.oomEvictedLayerId], undefined, cloneWorld, cloneShell);
            }
            const rec = reconcileHookResult(cloneWorld, cloneShell, msg.layerId, res, false);
            if (!rec.ok || rec.capExceeded) {
              ok = false;
              error = rec.error ?? 'Replacement layer setup failed';
            }
          }
        } catch (err) {
          ok = false;
          error = err instanceof Error ? err.message : String(err);
        } finally {
          clearSabActive();
        }

        if (ok) {
          world = cloneWorld;
          shellState = cloneShell;
          layers[idx] = {
            layerId: msg.layerId,
            version: msg.version,
            serverCode: msg.serverCode,
            enabled: true,
            status: 'active',
          };
          stackRevision += 1;
        } else {
        if (prev.enabled && prev.status === 'active') {
          try {
            sandbox.loadLayer(prev.layerId, prev.serverCode, hookTimeoutMs);
          } catch {
            // Keep existing status
          }
        }
        }
        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok,
          error,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:restore_checkpoint': {
        for (const old of layers) {
          sandbox.unloadLayer(old.layerId);
        }
        world = msg.world;
        shellState = msg.shellState;
        layers = msg.layers.map((l) => ({ ...l }));
        stackRevision = msg.stackRevision;
        timelineEpoch = msg.timelineEpoch;
        slowTicks.clear();
        stackOverrunTicks = 0;

        for (let i = 0; i < layers.length; i++) {
          const layer = layers[i];
          if (!layer.enabled || layer.status === 'quarantined') continue;
          Atomics.store(sabView, SAB_ACTIVE_LAYER_IDX, i);
          Atomics.store(sabView, SAB_ACTIVE_HOOK_CODE, HOOK_SETUP);
          try {
            const loaded = sandbox.loadLayer(layer.layerId, layer.serverCode, hookTimeoutMs, {
              allowEvictOther: true,
            });
            if (loaded.evictedLayerIds.length > 0) {
              handleOomEvictions(loaded.evictedLayerIds);
            }
          } catch {
            layer.enabled = false;
            layer.status = 'quarantined';
            sandbox.unloadLayer(layer.layerId);
            purgeLayerFromWorld(world, shellState, layer.layerId);
          } finally {
            clearSabActive();
          }
        }

        post({
          type: 'sim:ack',
          reqId: msg.reqId,
          ok: true,
          stackRevision,
          timelineEpoch,
          world,
          shellState,
          layers: summarizeLayers(layers),
        });
        break;
      }

      case 'sim:reset_round': {
        handleResetRound(
          msg.reqId,
          msg.seed,
          msg.activeRoster,
          msg.stackRevision,
          msg.timelineEpoch,
        );
        break;
      }

      case 'sim:replace_match': {
        handleReplaceMatch(
          msg.reqId,
          msg.seed,
          msg.layers,
          msg.activeRoster,
          msg.stackRevision,
          msg.timelineEpoch,
        );
        break;
      }
    }
  });
}

void main();
