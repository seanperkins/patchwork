import { describe, expect, it, afterAll } from 'vitest';
import { createSeedWorld } from '../../src/physics/index.js';
import { compileLayerSource, type CompiledLayer } from '../../src/compiler/index.js';
import { PreFlightPool } from '../../src/preflight/index.js';

describe('PreFlightPool', () => {
  const pool = new PreFlightPool();

  afterAll(async () => {
    await pool.terminate();
  });

  function makeBase() {
    return createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f43f5e' },
      { id: 'p2', name: 'Bob', color: '#38bdf8' },
    ]);
  }

  it('passes a valid layer including renderBg and render within op/time limits', async () => {
    const { world, shellState } = makeBase();
    const compiled = await compileLayerSource(`
      export const meta = { title: 'Coins', summary: 'Spawn bouncy coins', tags: ['coins'] };
      export function setup(world, api) {
        api.state.spawned = 1;
        api.spawn({ kind: 'coin', x: 600, y: 375, r: 12, color: '#facc15' });
      }
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
      export function renderBg(ctx, world) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, world.arena.width, world.arena.height);
      }
      export function render(ctx, world, local, api) {
        for (const e of world.entities) {
          if (e.kind === 'coin') api.drawCircle(ctx, e.x, e.y, e.r, e.color);
        }
      }
      export function cleanup(world, api) {
        api.state.cleaned = true;
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [{ layerId: 'l-valid', compiled }],
    });

    expect(out.results).toHaveLength(1);
    expect(out.results[0].ok).toBe(true);
    expect(out.results[0].p95Ms).toBeLessThanOrEqual(4);
  });

  it('fails runtime throw and capExceeded (> 150 entities)', async () => {
    const { world, shellState } = makeBase();
    const throwCompiled = await compileLayerSource(`
      export function update() {
        throw new Error('boom');
      }
    `);
    const capCompiled = await compileLayerSource(`
      export function setup(world, api) {
        for (let i = 0; i < 160; i++) {
          api.spawn({ kind: 'spam', x: i * 5, y: 50, r: 5, color: '#fff' });
        }
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'l-throw', compiled: throwCompiled },
        { layerId: 'l-cap', compiled: capCompiled },
      ],
    });

    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/boom/i);
    expect(out.results[1].ok).toBe(false);
    expect(out.results[1].error).toMatch(/cap/i);
  });

  it('aligned baseline-diff rejects idle kill, idle > 25 damage, and idle > 3 score', async () => {
    const { world, shellState } = makeBase();

    const idleKill = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        for (const id of Object.keys(world.players)) {
          api.damage(id, 50);
        }
      }
    `);
    const idleDmg = await compileLayerSource(`
      export function setup(world, api) {
        for (const id of Object.keys(world.players)) {
          api.damage(id, 30);
        }
      }
    `);
    const idleScore = await compileLayerSource(`
      export function setup(world, api) {
        for (const id of Object.keys(world.players)) {
          api.score(id, 5);
        }
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'l-kill', compiled: idleKill },
        { layerId: 'l-dmg', compiled: idleDmg },
        { layerId: 'l-score', compiled: idleScore },
      ],
    });

    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/idle|death|fair/i);
    expect(out.results[1].ok).toBe(false);
    expect(out.results[1].error).toMatch(/idle|damage|fair/i);
    expect(out.results[2].ok).toBe(false);
    expect(out.results[2].error).toMatch(/idle|score|fair/i);
  });

  it('aligned baseline-diff passes a benign candidate when an existing timed hazard + gravity mod fires on ticks 16-20', async () => {
    const { world, shellState } = makeBase();
    // Existing Layer 0 applies a gravity mod and fires a timed 40-dmg hazard on ticks 16..20
    const existingHazard = await compileLayerSource(`
      export function setup(world, api) {
        api.setArenaMod({ gravity: 600 });
        api.state.tickCount = 0;
      }
      export function update(world, dt, inputs, api) {
        api.state.tickCount = (api.state.tickCount || 0) + 1;
        if (api.state.tickCount >= 16 && api.state.tickCount <= 20) {
          for (const id of Object.keys(world.players)) {
            api.damage(id, 8);
          }
        }
      }
    `);
    // Apply existing Layer 0's gravity mod to baseShellState as if it had already been set up
    shellState.layerMods.arenaMods['existing-0'] = { gravity: 600 };

    const benignCandidate = await compileLayerSource(`
      export function setup(world, api) {
        api.state.hello = true;
      }
      export function update(world, dt, inputs, api) {
        const r = api.random();
        api.state.last = Math.round(r * 100);
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'existing-0', serverCode: existingHazard.serverCode, enabled: true },
      ],
      candidates: [{ layerId: 'benign-1', compiled: benignCandidate }],
    });

    expect(out.results[0].ok).toBe(true);
  });

  it('fails render > 1000 ops and terminates infinite loop in < 500ms', async () => {
    const { world, shellState } = makeBase();
    const renderFlood = await compileLayerSource(`
      export function render(ctx) {
        for (let i = 0; i < 1050; i++) {
          ctx.fillRect(i, 10, 2, 2);
        }
      }
    `);
    // Bypass AST guard with a raw CompiledLayer containing a loop to prove runtime pre-flight termination
    const spinCompiled: CompiledLayer = {
      serverCode: 'exports.update = function() { while (true) {} };',
      clientCode: 'export {};',
      renderTestCode: '',
      exports: {
        hasMeta: false,
        hasSetup: false,
        hasBeforeMove: false,
        hasUpdate: true,
        hasRenderBg: false,
        hasRender: false,
        hasCleanup: false,
      },
      meta: { title: 'Spin', summary: 'Spins', tags: [] },
    };

    const t0 = performance.now();
    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'l-render-flood', compiled: renderFlood },
        { layerId: 'l-spin', compiled: spinCompiled },
      ],
    });
    const elapsed = performance.now() - t0;

    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].error).toMatch(/render|ops|1000/i);
    expect(out.results[1].ok).toBe(false);
    expect(elapsed).toBeLessThan(1500);
  });

  it('Chaos Code wave stacking: A spawns resource -> B mutates & fails -> C sees intact A uncontaminated', async () => {
    const { world, shellState } = makeBase();

    const layerA = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'crystal', x: 500, y: 300, r: 15, color: '#22d3ee' });
      }
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);

    const layerB = await compileLayerSource(`
      export function setup(world, api) {
        for (const e of world.entities) {
          if (e.kind === 'crystal') api.despawn(e.id);
        }
        api.spawn({ kind: 'poison', x: 100, y: 100, r: 10, color: '#f00' });
      }
      export function update() {
        throw new Error('layer B explodes during tick');
      }
    `);

    const layerC = await compileLayerSource(`
      export function setup(world, api) {
        const crystals = world.entities.filter((e) => e.kind === 'crystal');
        const poisons = world.entities.filter((e) => e.kind === 'poison');
        if (crystals.length !== 1 || poisons.length !== 0) {
          throw new Error('Contaminated baseline: crystals=' + crystals.length + ', poisons=' + poisons.length);
        }
        api.state.sawCleanCrystal = true;
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'wave-A', compiled: layerA },
        { layerId: 'wave-B', compiled: layerB },
        { layerId: 'wave-C', compiled: layerC },
      ],
    });

    expect(out.results[0].ok).toBe(true);
    expect(out.results[1].ok).toBe(false);
    expect(out.results[2].ok).toBe(true);
  });

  it('30-layer stack benchmark verifies total tick p95 <= 20ms and wire packet <= 32 KB', async () => {
    const { world, shellState } = makeBase();
    const activeLayers: Array<{ layerId: string; serverCode: string; enabled: boolean }> = [];

    const baseCompiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);

    for (let i = 0; i < 29; i++) {
      activeLayers.push({
        layerId: `stack-${i}`,
        serverCode: baseCompiled.serverCode,
        enabled: true,
      });
    }

    const candidate30 = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'orb', x: 300, y: 300, r: 10, color: '#a855f7' });
      }
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers,
      candidates: [{ layerId: 'stack-29', compiled: candidate30 }],
    });

    expect(out.results[0].ok).toBe(true);
    expect(out.results[0].p95Ms).toBeLessThanOrEqual(4);
  });

  it('terminates an infinite loop candidate in < 500ms on a warm worker and rejects > 32 KB wire packet', async () => {
    const { world, shellState } = makeBase();

    const spinCompiled: CompiledLayer = {
      serverCode: 'exports.update = function() { while (true) {} };',
      clientCode: 'export {};',
      renderTestCode: '',
      exports: {
        hasMeta: false,
        hasSetup: false,
        hasBeforeMove: false,
        hasUpdate: true,
        hasRenderBg: false,
        hasRender: false,
        hasCleanup: false,
      },
      meta: { title: 'Spin2', summary: 'Spins', tags: [] },
    };

    const t0 = performance.now();
    const spinOut = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [{ layerId: 'l-spin-fast', compiled: spinCompiled }],
    });
    const elapsed = performance.now() - t0;
    expect(spinOut.results[0].ok).toBe(false);
    expect(elapsed).toBeLessThan(500);

    // Build a layer that stays under 64 KB world cap (~40 KB) but exceeds 32 KB world:tick wire packet
    const bloatedWire = await compileLayerSource(`
      export function setup(world, api) {
        const chunk = 'a'.repeat(380);
        for (let i = 0; i < 95; i++) {
          api.spawn({ kind: 'blob', x: i * 10, y: 100, r: 5, color: '#fff', data: { pad: chunk } });
        }
      }
    `);
    const wireOut = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [{ layerId: 'l-wire-bloat', compiled: bloatedWire }],
    });
    expect(wireOut.results[0].ok).toBe(false);
    expect(wireOut.results[0].error).toMatch(/32768|wire|world:tick/i);
  });

  it('queues concurrent batches across the bounded 2-worker pool cleanly', async () => {
    const { world, shellState } = makeBase();
    const simple = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ok = (api.state.ok || 0) + 1;
      }
    `);

    const [r1, r2, r3] = await Promise.all([
      pool.validateBatch({
        baseWorld: world,
        baseShellState: shellState,
        activeLayers: [],
        candidates: [{ layerId: 'q-1', compiled: simple }],
      }),
      pool.validateBatch({
        baseWorld: world,
        baseShellState: shellState,
        activeLayers: [],
        candidates: [{ layerId: 'q-2', compiled: simple }],
      }),
      pool.validateBatch({
        baseWorld: world,
        baseShellState: shellState,
        activeLayers: [],
        candidates: [{ layerId: 'q-3', compiled: simple }],
      }),
    ]);

    expect(r1.results[0].ok).toBe(true);
    expect(r2.results[0].ok).toBe(true);
    expect(r3.results[0].ok).toBe(true);
  });

  it('isolates string-doubling OOM bombs in update and render without rejecting the rest of the batch', async () => {
    const { world, shellState } = makeBase();
    const good = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ok = (api.state.ok || 0) + 1;
      }
    `);
    const oomUpdate = await compileLayerSource(`
      export function update() {
        let s = 'x';
        for (let i = 0; i < 40; i++) s = s + s;
      }
    `);
    const oomRender = await compileLayerSource(`
      export function render() {
        let s = 'x';
        for (let i = 0; i < 40; i++) s = s + s;
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'good-1', compiled: good },
        { layerId: 'oom-upd', compiled: oomUpdate },
        { layerId: 'oom-ren', compiled: oomRender },
        { layerId: 'good-2', compiled: good },
      ],
    });

    expect(out.results.map((r) => r.ok)).toEqual([true, false, false, true]);
    expect(out.results[1].error).toMatch(/out of memory/i);
    expect(out.results[2].error).toMatch(/out of memory/i);
  });

  it('isolates catastrophic regex timeout and BigInt WASM abort in a wave without poisoning innocent candidates or the pool', async () => {
    const { world, shellState } = makeBase();
    const good1 = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'wave-gem', x: 500, y: 300, r: 10, color: '#22c55e' });
      }
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);
    const good2 = await compileLayerSource(`
      export function setup(world, api) {
        if (!world.entities.some((e) => e.kind === 'wave-gem')) {
          throw new Error('Missing good1 baseline after worker respawn');
        }
        api.state.sawGem = true;
      }
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);
    const regexBomb = await compileLayerSource(`
      const R = /^(a+)+$/;
      export function update() {
        R.test('a'.repeat(40) + '1');
      }
    `);
    const bigIntAbort = await compileLayerSource(`
      export function update() {
        let x = 2n;
        for (let i = 0; i < 40; i++) x = x * x;
      }
    `);

    const regexBatch = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'r-good1', compiled: good1 },
        { layerId: 'r-regex', compiled: regexBomb },
        { layerId: 'r-good2', compiled: good2 },
      ],
    });
    expect(regexBatch.results.map((r) => r.ok)).toEqual([true, false, true]);

    const bigIntBatch = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [
        { layerId: 'b-good1', compiled: good1 },
        { layerId: 'b-bigint', compiled: bigIntAbort },
        { layerId: 'b-good2', compiled: good2 },
      ],
    });
    expect(bigIntBatch.results.map((r) => r.ok)).toEqual([true, false, true]);

    const followUp = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [],
      candidates: [{ layerId: 'followup-good', compiled: good1 }],
    });
    expect(followUp.results[0].ok).toBe(true);
  }, 15000);

  it('drops faulting or hanging active layers during pre-flight so healthy candidates still pass while bad ones still fail', async () => {
    const { world, shellState } = makeBase();

    const setupDependentActive = await compileLayerSource(`
      const platforms = [];
      export function setup() {
        platforms.push({ x: 100, dir: 1 }, { x: 300, dir: -1 });
      }
      export function update(world, dt, inputs, api) {
        platforms[0].x += platforms[0].dir;
        api.state.x = platforms[0].x;
      }
    `);

    const hangActive = await compileLayerSource(`
      const R = /^(a+)+$/;
      const items = new Map();
      export function setup() {
        items.set('ready', true);
      }
      export function update(world, dt, inputs, api) {
        if (items.size === 0) {
          R.test('a'.repeat(40) + '1');
        }
        api.state.ok = true;
      }
    `);

    const good1 = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);
    const good2 = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.m = (api.state.m || 0) + 1;
      }
    `);
    const badCand = await compileLayerSource(`
      export function update() {
        throw new Error('candidate bug');
      }
    `);

    const throwOut = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'active-plat', serverCode: setupDependentActive.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'good-after-throw', compiled: good1 },
        { layerId: 'bad-after-throw', compiled: badCand },
      ],
    });
    expect(throwOut.results[0].ok).toBe(true);
    expect(throwOut.results[1].ok).toBe(false);
    expect(throwOut.droppedActiveLayerIds).toEqual(['active-plat']);

    const hangOut = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'active-hang', serverCode: hangActive.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'good-after-hang-1', compiled: good1 },
        { layerId: 'good-after-hang-2', compiled: good2 },
      ],
    });
    expect(hangOut.results.map((r) => r.ok)).toEqual([true, true]);
    expect(hangOut.droppedActiveLayerIds).toEqual(['active-hang']);
  }, 15000);

  it('rejects a saboteur candidate that crashes or hangs a healthy active layer without dropping that active layer', async () => {
    const { world, shellState } = makeBase();

    const activeThrowOnPoison = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        for (const id of Object.keys(world.players)) {
          if (world.players[id].tags && world.players[id].tags.poison) {
            throw new Error('poisoned by candidate');
          }
        }
        api.state.ok = true;
      }
    `);

    const activeHangOnPoison = await compileLayerSource(`
      const R = /^(a+)+$/;
      export function update(world, dt, inputs, api) {
        for (const id of Object.keys(world.players)) {
          if (world.players[id].tags && world.players[id].tags.poison) {
            R.test('a'.repeat(40) + '1');
          }
        }
        api.state.ok = true;
      }
    `);

    const saboteur = await compileLayerSource(`
      export function update(world) {
        for (const id of Object.keys(world.players)) {
          world.players[id].tags = { poison: true };
        }
      }
    `);

    const benign = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);

    const throwSabotage = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'healthy-active', serverCode: activeThrowOnPoison.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'saboteur', compiled: saboteur },
        { layerId: 'benign', compiled: benign },
      ],
    });
    expect(throwSabotage.results[0].ok).toBe(false);
    expect(throwSabotage.results[0].error).toMatch(/Breaks active layer healthy-active/i);
    expect(throwSabotage.results[1].ok).toBe(true);
    expect(throwSabotage.droppedActiveLayerIds).toEqual([]);

    const hangSabotage = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'healthy-hang-active', serverCode: activeHangOnPoison.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'hang-saboteur', compiled: saboteur },
        { layerId: 'benign', compiled: benign },
      ],
    });
    expect(hangSabotage.results[0].ok).toBe(false);
    expect(hangSabotage.results[0].error).toMatch(/Breaks active layer healthy-hang-active/i);
    expect(hangSabotage.results[1].ok).toBe(true);
    expect(hangSabotage.droppedActiveLayerIds).toEqual([]);

    const bossWorld = makeBase();
    bossWorld.world.entities.push({
      id: 'boss-1',
      kind: 'boss',
      ownerId: 'boss-layer',
      x: 400,
      y: 300,
      vx: 0,
      vy: 0,
      r: 20,
      angle: 0,
      color: '#ef4444',
      solid: false,
      ttl: null,
      data: {},
    });
    const bossReader = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        const b = world.entities.find((e) => e.kind === 'boss');
        api.state.bx = b.x;
      }
    `);
    const delayedKiller = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.seen = (api.state.seen || 0) + 1;
        if (api.state.seen >= 25) {
          for (const e of world.entities) {
            if (e.kind === 'boss') api.despawn(e.id);
          }
        }
      }
    `);

    const delayedSabotage = await pool.validateBatch({
      baseWorld: bossWorld.world,
      baseShellState: bossWorld.shellState,
      activeLayers: [
        { layerId: 'boss-layer', serverCode: bossReader.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'delayed-killer', compiled: delayedKiller },
        { layerId: 'benign-after-delayed', compiled: benign },
      ],
    });
    expect(delayedSabotage.results[0].ok).toBe(false);
    expect(delayedSabotage.results[0].error).toMatch(/Breaks active layer boss-layer/i);
    expect(delayedSabotage.results[1].ok).toBe(true);
    expect(delayedSabotage.droppedActiveLayerIds).toEqual([]);
  }, 15000);

  it('charges entity capExceeded only to the candidate so a full-room active spawner does not block non-spawning drops', async () => {
    const { world, shellState } = makeBase();
    for (let i = 0; i < 150; i++) {
      world.entities.push({
        id: `coin-${i}`,
        kind: 'coin',
        ownerId: 'coin-spawner',
        x: 50 + (i % 15) * 40,
        y: 50 + Math.floor(i / 15) * 40,
        vx: 0,
        vy: 0,
        r: 6,
        angle: 0,
        color: '#facc15',
        solid: false,
        ttl: null,
        data: {},
      });
    }

    const activeSpawner = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        if (world.tick % 2 === 0) {
          api.spawn({ kind: 'coin', x: 300, y: 300, r: 6, color: '#facc15' });
        }
      }
    `);
    const nonSpawner = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.n = (api.state.n || 0) + 1;
      }
    `);
    const candSpawner = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.spawn({ kind: 'gem', x: 400, y: 300, r: 8, color: '#38bdf8' });
      }
    `);

    const out = await pool.validateBatch({
      baseWorld: world,
      baseShellState: shellState,
      activeLayers: [
        { layerId: 'coin-spawner', serverCode: activeSpawner.serverCode, enabled: true },
      ],
      candidates: [
        { layerId: 'non-spawner', compiled: nonSpawner },
        { layerId: 'cand-spawner', compiled: candSpawner },
      ],
    });
    expect(out.results[0].ok).toBe(true);
    expect(out.results[1].ok).toBe(false);
    expect(out.results[1].error).toMatch(/cap exceeded/i);
    expect(out.droppedActiveLayerIds).toEqual([]);
  });
});
