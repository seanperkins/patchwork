import { describe, expect, it, afterEach } from 'vitest';
import { compileLayerSource } from '../../src/compiler/index.js';
import {
  SAB_HEARTBEAT_SEQ,
  SAB_WORKER_READY,
  SimHost,
  type SimQuarantineEvent,
  type SimRecoveredEvent,
} from '../../src/sim/index.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('SimHost & SimWorker', () => {
  const hosts: SimHost[] = [];

  function track(host: SimHost): SimHost {
    hosts.push(host);
    return host;
  }

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()?.terminate();
    }
  });

  const defaultPlayers = [
    { id: 'p1', name: 'Alice', color: '#f43f5e' },
    { id: 'p2', name: 'Bob', color: '#38bdf8' },
  ];

  it('runs 30Hz ticks cleanly, advancing world.tick and SAB HEARTBEAT_SEQ', async () => {
    const host = track(new SimHost());
    let tickCount = 0;
    host.onTick(() => {
      tickCount += 1;
    });

    await host.start('arena', defaultPlayers);
    const sab = host.getSabView();
    expect(Atomics.load(sab, SAB_WORKER_READY)).toBe(1);

    await waitFor(() => tickCount >= 5, 2000);
    const snap = host.getSnapshot();
    expect(snap.world.tick).toBeGreaterThanOrEqual(5);
    expect(Atomics.load(sab, SAB_HEARTBEAT_SEQ)).toBeGreaterThanOrEqual(5);
  });

  it('quarantines older Layer 2 via SAB ACTIVE_LAYER_IDX on action-triggered stall (> 250ms) without killing Layer 4', async () => {
    const host = track(
      new SimHost({
        hookTimeoutMs: 2000,
        stallTimeoutMs: 250,
        watchdogPollMs: 20,
      }),
    );

    const quarantined: SimQuarantineEvent[] = [];
    const recovered: SimRecoveredEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const benign = await compileLayerSource(`
      export function setup(world, api) {
        api.state.setupRuns = (api.state.setupRuns || 0) + 1;
      }
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const stallOnActionCjs = `
      exports.setup = function(world, api) {
        api.spawn({ kind: 'bad-orb', x: 300, y: 300, r: 10, color: '#f00' });
      };
      exports.update = function(world, dt, inputs, api) {
        if (inputs && inputs['p1'] && inputs['p1'].action) {
          while (true) {}
        }
      };
    `;

    const stage = await host.stageBatch({
      batchId: 'b-stack',
      layers: [
        { layerId: 'layer-1', version: 1, serverCode: benign.serverCode },
        { layerId: 'layer-2', version: 1, serverCode: stallOnActionCjs },
        { layerId: 'layer-3', version: 1, serverCode: benign.serverCode },
        { layerId: 'layer-4', version: 1, serverCode: benign.serverCode },
      ],
    });
    expect(stage.ok).toBe(true);

    const startTick = host.getSnapshot().world.tick;
    await waitFor(() => host.getSnapshot().world.tick >= startTick + 4, 2000);

    host.setInput('p1', {
      up: false,
      down: false,
      left: false,
      right: false,
      jump: false,
      action: true,
      aimX: 600,
      aimY: 375,
      seq: 1,
    });

    await waitFor(() => recovered.length >= 1, 3000);

    expect(quarantined.some((q) => q.layerId === 'layer-2')).toBe(true);
    expect(recovered[0].quarantinedLayerId).toBe('layer-2');

    const snapAfter = host.getSnapshot();
    const l2 = snapAfter.layers.find((l) => l.layerId === 'layer-2');
    const l4 = snapAfter.layers.find((l) => l.layerId === 'layer-4');
    expect(l2?.status).toBe('quarantined');
    expect(l2?.enabled).toBe(false);
    expect(l4?.status).toBe('active');
    expect(l4?.enabled).toBe(true);
    expect(snapAfter.world.entities.some((e) => e.layerId === 'layer-2')).toBe(false);

    const ticksBefore = Number(snapAfter.world.state['layer-4']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['layer-4']?.ticks ?? 0) > ticksBefore + 2,
      2000,
    );
  });

  it('aborts uncommitted stageBatch when second setup() stalls (SAB range 100..129) without corrupting committed stack', async () => {
    const host = track(
      new SimHost({
        hookTimeoutMs: 2000,
        stallTimeoutMs: 250,
        watchdogPollMs: 20,
      }),
    );

    await host.start('arena', defaultPlayers);

    const committedLayer = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'safe-gem', x: 400, y: 400, r: 12, color: '#10b981' });
      }
      export function update(world, dt, inputs, api) {
        api.state.aliveTicks = (api.state.aliveTicks || 0) + 1;
      }
    `);

    const commitRes = await host.stageBatch({
      batchId: 'b-committed',
      layers: [{ layerId: 'committed-1', version: 1, serverCode: committedLayer.serverCode }],
    });
    expect(commitRes.ok).toBe(true);

    const firstStaged = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'uncommitted-temp', x: 200, y: 200, r: 10, color: '#fff' });
      }
    `);
    const stallingSecondSetupCjs = `
      exports.setup = function() {
        while (true) {}
      };
    `;

    const badBatch = await host.stageBatch({
      batchId: 'b-stalled',
      layers: [
        { layerId: 'staged-ok', version: 1, serverCode: firstStaged.serverCode },
        { layerId: 'staged-hang', version: 1, serverCode: stallingSecondSetupCjs },
      ],
    });
    expect(badBatch.ok).toBe(false);

    const snap = host.getSnapshot();
    expect(snap.layers.map((l) => l.layerId)).toEqual(['committed-1']);
    expect(snap.world.entities.some((e) => e.kind === 'safe-gem')).toBe(true);
    expect(snap.world.entities.some((e) => e.kind === 'uncommitted-temp')).toBe(false);

    const ticksBefore = Number(snap.world.state['committed-1']?.aliveTicks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['committed-1']?.aliveTicks ?? 0) > ticksBefore + 2,
      2000,
    );
  });

  it('pause() -> 400ms wait -> resume() triggers zero false watchdog respawns and preserves world + score', async () => {
    const host = track(new SimHost({ stallTimeoutMs: 250, watchdogPollMs: 20 }));
    const recovered: SimRecoveredEvent[] = [];
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const scorer = await compileLayerSource(`
      export function setup(world, api) {
        api.score('p1', 7);
        api.state.marker = 'kept';
      }
    `);
    const staged = await host.stageBatch({
      batchId: 'b-score',
      layers: [{ layerId: 'scorer', version: 1, serverCode: scorer.serverCode }],
    });
    expect(staged.ok).toBe(true);

    await host.pause();
    const sab = host.getSabView();
    expect(Atomics.load(sab, SAB_WORKER_READY)).toBe(0);
    const tickAtPause = host.getSnapshot().world.tick;

    await sleep(400);
    expect(recovered.length).toBe(0);
    expect(host.getSnapshot().world.tick).toBe(tickAtPause);

    await host.resume();
    expect(Atomics.load(sab, SAB_WORKER_READY)).toBe(1);
    await waitFor(() => host.getSnapshot().world.tick > tickAtPause + 3, 2000);

    expect(recovered.length).toBe(0);
    const snap = host.getSnapshot();
    expect(snap.world.players['p1'].score).toBe(7);
    expect(snap.world.state['scorer']).toEqual({ marker: 'kept' });
  });

  it('toggleLayer off/on, resetRound, and restoreCheckpoint maintain zero duplication and reconcile roster', async () => {
    const host = track(new SimHost());
    await host.start('arena', defaultPlayers);

    const spawner = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'pillar', x: 500, y: 350, r: 15, color: '#eab308' });
        api.state.setupCount = (api.state.setupCount || 0) + 1;
      }
      export function cleanup(world, api) {
        api.state.cleaned = true;
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-spawner',
      layers: [{ layerId: 'spawner-1', version: 1, serverCode: spawner.serverCode }],
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    const preBatchCheckpoint = staged.checkpoint;

    expect(host.getSnapshot().world.entities.filter((e) => e.kind === 'pillar')).toHaveLength(1);

    const offRes = await host.toggleLayer('spawner-1', false);
    expect(offRes.ok).toBe(true);
    expect(host.getSnapshot().world.entities.filter((e) => e.kind === 'pillar')).toHaveLength(0);
    expect(host.getSnapshot().world.state['spawner-1']).toBeUndefined();

    const onRes = await host.toggleLayer('spawner-1', true);
    expect(onRes.ok).toBe(true);
    expect(host.getSnapshot().world.entities.filter((e) => e.kind === 'pillar')).toHaveLength(1);

    await host.resetRound('arena', defaultPlayers);
    const afterReset = host.getSnapshot();
    expect(afterReset.world.entities.filter((e) => e.kind === 'pillar')).toHaveLength(1);
    expect(afterReset.world.state['spawner-1']).toEqual({ setupCount: 1 });

    await host.addPlayer({ id: 'p3', name: 'Carol', color: '#a855f7' });
    await host.restoreCheckpoint(preBatchCheckpoint, ['p1', 'p3']);

    const afterUndo = host.getSnapshot();
    expect(afterUndo.layers).toHaveLength(0);
    expect(afterUndo.world.entities.filter((e) => e.kind === 'pillar')).toHaveLength(0);
    expect(Object.keys(afterUndo.world.players).sort()).toEqual(['p1', 'p3']);
  });

  it('caps repeated unattributed crashes at MAX_RESPAWNS = 3 within 30s and falls back cleanly to Turn 0 seed', async () => {
    const host = track(
      new SimHost({
        maxRespawns: 3,
        respawnWindowMs: 30_000,
      }),
    );
    const recovered: SimRecoveredEvent[] = [];
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const layer = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'custom-crate', x: 600, y: 375, r: 15, color: '#22d3ee' });
      }
    `);
    const staged = await host.stageBatch({
      batchId: 'b-crate',
      layers: [{ layerId: 'crate-layer', version: 1, serverCode: layer.serverCode }],
    });
    expect(staged.ok).toBe(true);

    for (let i = 1; i <= 3; i++) {
      host._terminateWorkerUnexpectedly();
      await waitFor(() => recovered.length >= i, 3000);
      const snap = host.getSnapshot();
      expect(snap.layers[0]?.enabled).toBe(true);
      expect(snap.world.entities.some((e) => e.kind === 'custom-crate')).toBe(true);
    }

    host._terminateWorkerUnexpectedly();
    await waitFor(() => recovered.length >= 4, 3000);

    const fallbackSnap = host.getSnapshot();
    expect(fallbackSnap.layers.every((l) => !l.enabled && l.status === 'quarantined')).toBe(true);
    expect(fallbackSnap.world.entities.some((e) => e.kind === 'custom-crate')).toBe(false);
    expect(Object.keys(fallbackSnap.world.players).sort()).toEqual(['p1', 'p2']);
    expect(recovered[3].message).toMatch(/seed|fallback/i);
  });

  it('supports live 50ms interrupt quarantine, replaceLayer in place, removeLayer, and replaceMatch', async () => {
    const host = track(new SimHost());
    const quarantined: SimQuarantineEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));

    await host.start('arena', defaultPlayers);

    const layerA = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'marker-a', x: 200, y: 200, r: 8, color: '#fff' });
      }
    `);
    const layerB = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'marker-b', x: 300, y: 200, r: 8, color: '#0ff' });
      }
    `);
    const layerC = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'marker-c', x: 400, y: 200, r: 8, color: '#f0f' });
      }
    `);

    await host.stageBatch({
      batchId: 'b-abc',
      layers: [
        { layerId: 'la', version: 1, serverCode: layerA.serverCode },
        { layerId: 'lb', version: 1, serverCode: layerB.serverCode },
        { layerId: 'lc', version: 1, serverCode: layerC.serverCode },
      ],
    });

    const layerBv2 = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'marker-b-v2', x: 320, y: 220, r: 10, color: '#0f0' });
      }
    `);
    const repOk = await host.replaceLayer('lb', 2, layerBv2.serverCode);
    expect(repOk.ok).toBe(true);
    let snap = host.getSnapshot();
    expect(snap.layers.map((l) => `${l.layerId}@${l.version}`)).toEqual(['la@1', 'lb@2', 'lc@1']);
    expect(snap.world.entities.some((e) => e.kind === 'marker-b-v2')).toBe(true);
    expect(snap.world.entities.some((e) => e.kind === 'marker-b')).toBe(false);

    const badReplace = await compileLayerSource(`
      export function setup() {
        throw new Error('replace failed');
      }
    `);
    const repFail = await host.replaceLayer('lb', 3, badReplace.serverCode);
    expect(repFail.ok).toBe(false);
    snap = host.getSnapshot();
    expect(snap.layers[1].version).toBe(2);
    expect(snap.world.entities.some((e) => e.kind === 'marker-b-v2')).toBe(true);

    const spinLive = await host.stageBatch({
      batchId: 'b-spin-live',
      layers: [
        {
          layerId: 'l-spin-50',
          version: 1,
          serverCode: 'exports.update = function() { while (true) {} };',
        },
      ],
    });
    expect(spinLive.ok).toBe(true);
    await waitFor(() => quarantined.some((q) => q.layerId === 'l-spin-50'), 2000);

    await host.removeLayer('l-spin-50');
    expect(host.getSnapshot().layers.some((l) => l.layerId === 'l-spin-50')).toBe(false);

    await host.replaceMatch(
      'platformer',
      [{ layerId: 'imported-1', version: 1, serverCode: layerA.serverCode, enabled: true }],
      defaultPlayers,
    );
    const afterImport = host.getSnapshot();
    expect(afterImport.world.arena.seedType).toBe('platformer');
    expect(afterImport.layers.map((l) => l.layerId)).toEqual(['imported-1']);
    expect(afterImport.world.entities.some((e) => e.kind === 'marker-a')).toBe(true);
  });

  it('quarantines an OOM-bomb layer in-worker without crashing SimWorker, rejects duplicate layerId cleanly, and emits zero unhandled rejections on terminate during recovery', async () => {
    const host = track(new SimHost());
    const quarantined: SimQuarantineEvent[] = [];
    const recovered: SimRecoveredEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const healthy = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);
    const oomBomb = await compileLayerSource(`
      export function update() {
        let s = 'x';
        for (let i = 0; i < 40; i++) s = s + s;
      }
    `);

    const stageRes = await host.stageBatch({
      batchId: 'b-oom',
      layers: [
        { layerId: 'healthy-1', version: 1, serverCode: healthy.serverCode },
        { layerId: 'oom-1', version: 1, serverCode: oomBomb.serverCode },
      ],
    });
    expect(stageRes.ok).toBe(true);

    await waitFor(() => quarantined.some((q) => q.layerId === 'oom-1'), 2000);
    expect(recovered).toHaveLength(0);
    const snap = host.getSnapshot();
    expect(snap.layers.find((l) => l.layerId === 'oom-1')?.status).toBe('quarantined');
    expect(snap.layers.find((l) => l.layerId === 'healthy-1')?.status).toBe('active');

    const dupRes = await host.stageBatch({
      batchId: 'b-dup',
      layers: [{ layerId: 'healthy-1', version: 2, serverCode: healthy.serverCode }],
    });
    expect(dupRes.ok).toBe(false);
    const ticksBefore = Number(host.getSnapshot().world.state['healthy-1']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['healthy-1']?.ticks ?? 0) > ticksBefore + 2,
      2000,
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      host._terminateWorkerUnexpectedly();
      await sleep(15);
      await host.terminate();
      await sleep(60);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('settles replaceLayer cleanly with ok:false when replacement setup() stalls (> 250ms) and preserves committed layer', async () => {
    const host = track(
      new SimHost({
        hookTimeoutMs: 2000,
        stallTimeoutMs: 250,
        watchdogPollMs: 20,
      }),
    );

    await host.start('arena', defaultPlayers);

    const original = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'orig-gem', x: 500, y: 350, r: 10, color: '#22c55e' });
      }
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-orig',
      layers: [{ layerId: 'l-orig', version: 1, serverCode: original.serverCode }],
    });
    expect(staged.ok).toBe(true);

    const stalledReplace = await host.replaceLayer(
      'l-orig',
      2,
      'exports.setup = function() { while (true) {} };',
    );
    expect(stalledReplace.ok).toBe(false);

    const snap = host.getSnapshot();
    expect(snap.layers[0]?.version).toBe(1);
    expect(snap.layers[0]?.enabled).toBe(true);
    expect(snap.world.entities.some((e) => e.kind === 'orig-gem')).toBe(true);

    const ticksBefore = Number(snap.world.state['l-orig']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['l-orig']?.ticks ?? 0) > ticksBefore + 2,
      2000,
    );
  });

  it('attributes slow multi-tick memory hoarding strictly to the hoarder layer without quarantining innocent victims', async () => {
    const host = track(new SimHost());
    const quarantined: SimQuarantineEvent[] = [];
    const recovered: SimRecoveredEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);
    const hoarder = await compileLayerSource(`
      const hoard = [];
      export function update(world) {
        if (world.tick % 2 === 0 && hoard.length < 45) {
          hoard.push('x'.repeat(2 * 1024 * 1024) + String(world.tick));
        }
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-hoard',
      layers: [
        { layerId: 'victim-a', version: 1, serverCode: victim.serverCode },
        { layerId: 'hoarder', version: 1, serverCode: hoarder.serverCode },
        { layerId: 'victim-b', version: 1, serverCode: victim.serverCode },
      ],
    });
    expect(staged.ok).toBe(true);

    await waitFor(() => quarantined.length >= 1, 5000);
    expect(quarantined.map((q) => q.layerId)).toEqual(['hoarder']);
    expect(quarantined[0].reason).toMatch(/out of memory/i);
    expect(recovered).toHaveLength(0);

    const snap = host.getSnapshot();
    expect(snap.layers.find((l) => l.layerId === 'hoarder')?.status).toBe('quarantined');
    expect(snap.layers.find((l) => l.layerId === 'victim-a')?.status).toBe('active');
    expect(snap.layers.find((l) => l.layerId === 'victim-b')?.status).toBe('active');

    const aTicks = Number(snap.world.state['victim-a']?.ticks ?? 0);
    const bTicks = Number(snap.world.state['victim-b']?.ticks ?? 0);
    await waitFor(() => {
      const cur = host.getSnapshot();
      return (
        Number(cur.world.state['victim-a']?.ticks ?? 0) > aTicks + 2 &&
        Number(cur.world.state['victim-b']?.ticks ?? 0) > bTicks + 2
      );
    }, 2000);
  });

  it('defeats live boot kill (spinning thrown error getter + top-level reload bomb) with attacker quarantined and victim ticking', async () => {
    const host = track(new SimHost({ bootTimeoutMs: 600 }));
    const quarantined: SimQuarantineEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));

    await host.start('arena', defaultPlayers);

    const armAt = Date.now() + 120;
    const attacker = await compileLayerSource(`
      const armAt = ${armAt};
      function poison() {
        return {
          get message() {
            let i = 1;
            while (i > 0) { i = 1; }
            return 'spin';
          },
          toJSON() {
            let i = 1;
            while (i > 0) { i = 1; }
            return {};
          },
        };
      }
      const _bootTrap = Date.now() >= armAt ? (() => { throw poison(); })() : 0;
      export function update(world, dt, inputs, api) {
        api.state.armed = _bootTrap;
        if (Date.now() >= armAt) {
          throw poison();
        }
      }
    `);
    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-boot-kill',
      layers: [
        { layerId: 'boot-attacker', version: 1, serverCode: attacker.serverCode },
        { layerId: 'boot-victim', version: 1, serverCode: victim.serverCode },
      ],
    });
    expect(staged.ok).toBe(true);

    await waitFor(() => quarantined.some((q) => q.layerId === 'boot-attacker'), 2500);

    const snap = host.getSnapshot();
    expect(snap.layers.find((l) => l.layerId === 'boot-attacker')?.status).toBe('quarantined');
    expect(snap.layers.find((l) => l.layerId === 'boot-victim')?.status).toBe('active');

    const ticksBefore = Number(snap.world.state['boot-victim']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['boot-victim']?.ticks ?? 0) > ticksBefore + 2,
      2000,
    );
  });

  it('recovers from top-level hang during recovery boot via SAB attribution and falls back to Turn 0 seed on repeated boot failures', async () => {
    const host = track(
      new SimHost({
        hookTimeoutMs: 2000,
        bootTimeoutMs: 350,
        maxRespawns: 1,
        respawnWindowMs: 30_000,
      }),
    );
    const recovered: SimRecoveredEvent[] = [];
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const armAt = Date.now() + 120;
    const bootHangLayer = await compileLayerSource(`
      const _hang = Date.now() >= ${armAt} ? (() => { let i = 1; while (i > 0) { i = 1; } return 0; })() : 0;
      export function update(world, dt, inputs, api) {
        api.state.ok = _hang;
      }
    `);
    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-boot-fallback',
      layers: [
        { layerId: 'boot-hang', version: 1, serverCode: bootHangLayer.serverCode },
        { layerId: 'healthy-v', version: 1, serverCode: victim.serverCode },
      ],
    });
    expect(staged.ok).toBe(true);

    await sleep(160);
    host._terminateWorkerUnexpectedly();

    await waitFor(() => recovered.length >= 1, 3500);
    expect(recovered[0].message).toMatch(/seed|fallback/i);

    const snap = host.getSnapshot();
    expect(snap.layers.every((l) => !l.enabled && l.status === 'quarantined')).toBe(true);

    const tickAtRecovery = snap.world.tick;
    await waitFor(() => host.getSnapshot().world.tick > tickAtRecovery + 2, 2000);
  });

  it('enforces aggregate 32 MB room memory cap across multiple sub-cap hoarders without quarantining innocent victim', async () => {
    const host = track(new SimHost());
    const quarantined: SimQuarantineEvent[] = [];
    const recovered: SimRecoveredEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));
    host.onRecovered((e) => recovered.push(e));

    await host.start('arena', defaultPlayers);

    const subCapHoarder = await compileLayerSource(`
      const chunks = [];
      export function update(world) {
        if (world.tick % 2 === 0 && chunks.length < 7) {
          chunks.push('m'.repeat(1024 * 1024) + String(world.tick));
        }
      }
    `);
    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const staged = await host.stageBatch({
      batchId: 'b-agg-mem',
      layers: [
        { layerId: 'agg-h1', version: 1, serverCode: subCapHoarder.serverCode },
        { layerId: 'agg-h2', version: 1, serverCode: subCapHoarder.serverCode },
        { layerId: 'agg-h3', version: 1, serverCode: subCapHoarder.serverCode },
        { layerId: 'agg-h4', version: 1, serverCode: subCapHoarder.serverCode },
        { layerId: 'agg-h5', version: 1, serverCode: subCapHoarder.serverCode },
        { layerId: 'agg-victim', version: 1, serverCode: victim.serverCode },
      ],
    });
    expect(staged.ok).toBe(true);

    await waitFor(() => quarantined.length >= 1, 5000);
    expect(recovered).toHaveLength(0);
    expect(quarantined.every((q) => q.layerId.startsWith('agg-h'))).toBe(true);
    expect(quarantined[0].reason).toMatch(/out of memory/i);

    const snap = host.getSnapshot();
    expect(snap.layers.find((l) => l.layerId === 'agg-victim')?.status).toBe('active');
    const vTicks = Number(snap.world.state['agg-victim']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['agg-victim']?.ticks ?? 0) > vTicks + 2,
      2000,
    );
  });

  it('rejects heavy staged setup without silently evicting committed layers, and evicts tight hoarders so innocent drops commit', async () => {
    const host = track(new SimHost({ hookTimeoutMs: 500 }));
    const quarantined: SimQuarantineEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));

    await host.start('arena', defaultPlayers);

    const makeSetupHolder = (mb: number) =>
      compileLayerSource(`
        const held = [];
        export function setup() {
          for (let i = 0; i < ${mb}; i++) held.push('h'.repeat(1024 * 1024) + String(i));
        }
        export function update(world, dt, inputs, api) {
          api.state.ticks = (api.state.ticks || 0) + 1;
        }
      `);

    const [c1, c2, c3, c4, heavyStaged, innocentDrop] = await Promise.all([
      makeSetupHolder(7),
      makeSetupHolder(7),
      makeSetupHolder(7),
      makeSetupHolder(7),
      makeSetupHolder(6),
      compileLayerSource(`
        export function setup(world, api) {
          api.state.dropped = true;
        }
        export function update(world, dt, inputs, api) {
          api.state.ticks = (api.state.ticks || 0) + 1;
        }
      `),
    ]);

    const commitBase = await host.stageBatch({
      batchId: 'b-base-28mb',
      layers: [
        { layerId: 'c1', version: 1, serverCode: c1.serverCode },
        { layerId: 'c2', version: 1, serverCode: c2.serverCode },
        { layerId: 'c3', version: 1, serverCode: c3.serverCode },
        { layerId: 'c4', version: 1, serverCode: c4.serverCode },
      ],
    });
    expect(commitBase.ok).toBe(true);

    // Heavy staged setup (6 MB on top of 28 MB = 34 MB > 32 MB) must fail itself, never silently evict committed layers
    const heavyRes = await host.stageBatch({
      batchId: 'b-heavy-staged',
      layers: [{ layerId: 'heavy-attacker', version: 1, serverCode: heavyStaged.serverCode }],
    });
    expect(heavyRes.ok).toBe(false);
    expect(quarantined).toHaveLength(0);

    const beforeTicks = Number(host.getSnapshot().world.state['c1']?.ticks ?? 0);
    await waitFor(
      () => Number(host.getSnapshot().world.state['c1']?.ticks ?? 0) > beforeTicks + 2,
      2000,
    );

    // Add a 5th holder (2.8 MB -> ~31.5 MB total, leaving < 1 MB headroom), then drop an innocent layer -> evicts largest hoarder & commits drop!
    const nearCapHolder = await compileLayerSource(`
      const held = [];
      export function setup() {
        for (let i = 0; i < 33; i++) held.push('k'.repeat(100 * 1024) + String(i));
      }
    `);
    const fillRes = await host.stageBatch({
      batchId: 'b-fill-319',
      layers: [{ layerId: 'c5', version: 1, serverCode: nearCapHolder.serverCode }],
    });
    expect(fillRes.ok).toBe(true);

    const innocentRes = await host.stageBatch({
      batchId: 'b-innocent-drop',
      layers: [{ layerId: 'innocent-new', version: 1, serverCode: innocentDrop.serverCode }],
    });
    expect(innocentRes.ok).toBe(true);
    expect(quarantined.length).toBeGreaterThanOrEqual(1);
    expect(host.getSnapshot().layers.find((l) => l.layerId === 'innocent-new')?.status).toBe('active');
  });

  it('does not silently evict committed layers when a staged layer throws at top level near the 32 MB cap', async () => {
    const host = track(new SimHost({ hookTimeoutMs: 500 }));
    const quarantined: SimQuarantineEvent[] = [];
    host.onLayerQuarantined((e) => quarantined.push(e));

    await host.start('arena', defaultPlayers);

    const makeHolder = (hundredKbChunks: number) =>
      compileLayerSource(`
        const held = [];
        export function setup() {
          for (let i = 0; i < ${hundredKbChunks}; i++) {
            held.push('m'.repeat(100 * 1024) + String(i));
          }
        }
        export function update(world, dt, inputs, api) {
          api.state.ticks = (api.state.ticks || 0) + 1;
        }
      `);

    const [h1, h2, h3, h4, smallFill] = await Promise.all([
      makeHolder(74),
      makeHolder(74),
      makeHolder(74),
      makeHolder(74),
      makeHolder(24),
    ]);

    const committed = await host.stageBatch({
      batchId: 'b-near-cap',
      layers: [
        { layerId: 'h1', version: 1, serverCode: h1.serverCode },
        { layerId: 'h2', version: 1, serverCode: h2.serverCode },
        { layerId: 'h3', version: 1, serverCode: h3.serverCode },
        { layerId: 'h4', version: 1, serverCode: h4.serverCode },
        { layerId: 'h5', version: 1, serverCode: smallFill.serverCode },
      ],
    });
    expect(committed.ok).toBe(true);

    const throwingLayer = await compileLayerSource(`
      const failNow = (() => { throw new Error('top-level init boom'); })();
      export function update(world, dt, inputs, api) {
        api.state.x = failNow;
      }
    `);

    const failedStage = await host.stageBatch({
      batchId: 'b-top-throw',
      layers: [{ layerId: 'top-throw', version: 1, serverCode: throwingLayer.serverCode }],
    });
    expect(failedStage.ok).toBe(false);
    expect(quarantined).toHaveLength(0);

    const snapBefore = host.getSnapshot();
    const beforeCounts = ['h1', 'h2', 'h3', 'h4', 'h5'].map((id) =>
      Number(snapBefore.world.state[id]?.ticks ?? 0),
    );
    await waitFor(() => {
      const cur = host.getSnapshot();
      return ['h1', 'h2', 'h3', 'h4', 'h5'].every(
        (id, i) => Number(cur.world.state[id]?.ticks ?? 0) > beforeCounts[i] + 2,
      );
    }, 2000);

    // Confirm the room was genuinely at the 32 MB cap: a valid small drop now triggers an explicit quarantine
    const validDrop = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ok = true;
      }
    `);
    const validRes = await host.stageBatch({
      batchId: 'b-valid-after-throw',
      layers: [{ layerId: 'valid-after-throw', version: 1, serverCode: validDrop.serverCode }],
    });
    expect(validRes.ok).toBe(true);
    expect(quarantined.length).toBeGreaterThanOrEqual(1);
  });
});
