import { describe, expect, it, afterEach } from 'vitest';
import { createSeedWorld } from '../../src/physics/index.js';
import { compileLayerSource } from '../../src/compiler/index.js';
import {
  QuickJsSandbox,
  reconcileHookResult,
  purgeLayerFromWorld,
} from '../../src/sandbox/index.js';

describe('QuickJsSandbox & worldReconciler', () => {
  const sandboxes: QuickJsSandbox[] = [];

  async function makeSandbox(): Promise<QuickJsSandbox> {
    const sb = await QuickJsSandbox.create();
    sandboxes.push(sb);
    return sb;
  }

  afterEach(() => {
    while (sandboxes.length > 0) {
      sandboxes.pop()?.dispose();
    }
  });

  it('blocks Function.prototype / api.spawn["constr"+"uctor"] escape and eval inside QuickJS', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'SecretAlice', color: '#f00' },
    ]);

    // Raw CJS bypassing AST guard to prove QuickJS-WASM itself blocks dynamic code eval
    const hostileCjs = `
      exports.update = function(world, dt, inputs, api) {
        const k = 'constr' + 'uctor';
        const C = api.spawn[k];
        const fn = C('return process');
        fn();
      };
    `;
    sb.loadLayer('hostile-1', hostileCjs);
    sb.setWorldSnapshot(world);
    const res = sb.runHook('hostile-1', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();

    const hostileEvalCjs = `
      exports.update = function() {
        return eval('1 + 1');
      };
    `;
    sb.loadLayer('hostile-eval', hostileEvalCjs);
    const evalRes = sb.runHook('hostile-eval', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(evalRes.ok).toBe(false);

    const hostileAsyncCtor = `
      exports.update = function() {
        const AF = (async function(){})['constr'+'uctor'];
        return AF('return 1')();
      };
    `;
    sb.loadLayer('hostile-async', hostileAsyncCtor);
    const asyncRes = sb.runHook('hostile-async', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(asyncRes.ok).toBe(false);
  });

  it('enforces 32 MB memory cap with OOM error on string and array bombs without use-after-free', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const stringBombCjs = `
      exports.update = function() {
        let s = 'x';
        for (let i = 0; i < 40; i++) s = s + s;
      };
    `;
    sb.loadLayer('str-bomb', stringBombCjs);
    sb.setWorldSnapshot(world);
    const strRes = sb.runHook('str-bomb', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 2000 });
    expect(strRes.ok).toBe(false);
    expect(strRes.error).toMatch(/out of memory/i);

    const arrayBombCjs = `
      exports.update = function() {
        const arr = [];
        for (let i = 0; i < 100000; i++) {
          arr.push(new Array(1024).fill('x'.repeat(16)));
        }
      };
    `;
    sb.loadLayer('arr-bomb', arrayBombCjs);
    sb.setWorldSnapshot(world);
    const arrRes = sb.runHook('arr-bomb', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 5000 });
    expect(arrRes.ok).toBe(false);
    expect(arrRes.error).toMatch(/out of memory/i);

    sb.loadLayer('healthy', 'exports.update = function(w, dt, inp, api) { api.state.ok = true; };');
    sb.setWorldSnapshot(world);
    const healthyRes = sb.runHook('healthy', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(healthyRes.ok).toBe(true);
    expect(healthyRes.state?.ok).toBe(true);
  });

  it('interrupts while(true) within ~50ms', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    sb.loadLayer('spin', 'exports.update = function() { while (true) {} };');
    sb.setWorldSnapshot(world);
    const t0 = performance.now();
    const res = sb.runHook('spin', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const elapsed = performance.now() - t0;

    expect(res.ok).toBe(false);
    expect(elapsed).toBeLessThan(250);
  });

  it('omits player.name inside QuickJS hooks', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'TopSecretName', color: '#f00' },
    ]);

    const compiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        const p = world.players['p1'];
        api.state.hasNameKey = ('name' in p);
        api.state.seenKeys = Object.keys(p);
      }
    `);

    sb.loadLayer('peek', compiled.serverCode);
    sb.setWorldSnapshot(world);
    const hookRes = sb.runHook('peek', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(hookRes.ok).toBe(true);
    const rec = reconcileHookResult(world, shellState, 'peek', hookRes, false);
    expect(rec.ok).toBe(true);
    expect(world.state['peek']?.hasNameKey).toBe(false);
    expect(world.players['p1'].name).toBe('TopSecretName');
  });

  it('discards direct writes to protected shell fields (score, hp, alive, arena, other layer state)', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);
    world.state['other'] = { secret: 42 };
    const origGravity = world.arena.gravity;

    const compiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        const p = world.players['p1'];
        p.score = 1e9;
        p.hp = 0;
        p.alive = false;
        p.invulnTimer = 0;
        p.respawnTimer = 999;
        p.vx = 120;
        world.arena.gravity = 99999;
        world.players['injected'] = { id: 'injected', x: 0, y: 0 };
        world.entities.push({ id: 'hacked', kind: 'x', x: 0, y: 0, vx: 0, vy: 0, r: 5, w: 0, h: 0, color: '#fff', angle: 0, ttl: null, ownerId: null, layerId: 'other', solid: false, data: {} });
        if (world.state['other']) world.state['other'].secret = 0;
        api.state.legit = 7;
      }
    `);

    sb.loadLayer('cheater', compiled.serverCode);
    sb.setWorldSnapshot(world);
    const hookRes = sb.runHook('cheater', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(hookRes.ok).toBe(true);

    const rec = reconcileHookResult(world, shellState, 'cheater', hookRes, false);
    expect(rec.ok).toBe(true);
    expect(world.players['p1'].score).toBe(0);
    expect(world.players['p1'].hp).toBe(100);
    expect(world.players['p1'].alive).toBe(true);
    expect(world.players['p1'].vx).toBe(120); // allowed direct mutation
    expect(world.players['injected']).toBeUndefined();
    expect(world.entities.length).toBe(0);
    expect(world.arena.gravity).toBe(origGravity);
    expect(world.state['other']).toEqual({ secret: 42 });
    expect(world.state['cheater']).toEqual({ legit: 7 });
  });

  it('rejects and quarantines NaN/Infinity mutations without corrupting world', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);
    const origX = world.players['p1'].x;

    const compiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        world.players['p1'].x = Number.NaN;
      }
    `);

    sb.loadLayer('nan-layer', compiled.serverCode);
    sb.setWorldSnapshot(world);
    const hookRes = sb.runHook('nan-layer', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec = reconcileHookResult(world, shellState, 'nan-layer', hookRes, false);
    expect(rec.ok).toBe(false);
    expect(world.players['p1'].x).toBe(origX);
  });

  it('enforces api.score +-10/sec and api.damage <=50/hit, <=80/sec, and respects invulnTimer', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const compiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.score('p1', 50);
        api.score('p1', 50);
        api.damage('p1', 999);
        api.damage('p1', 999);
      }
    `);
    sb.loadLayer('rates', compiled.serverCode);

    // While invulnTimer > 0, damage is ignored; score clamped to +10/sec
    sb.setWorldSnapshot(world);
    const r1 = sb.runHook('rates', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec1 = reconcileHookResult(world, shellState, 'rates', r1, false);
    expect(rec1.ok).toBe(true);
    expect(world.players['p1'].score).toBe(10);
    expect(world.players['p1'].hp).toBe(100);

    // Remove invulnTimer -> first hit clamped to 50, second hit capped to remaining 30 (80/sec total)
    world.players['p1'].invulnTimer = 0;
    sb.setWorldSnapshot(world);
    const r2 = sb.runHook('rates', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec2 = reconcileHookResult(world, shellState, 'rates', r2, false);
    expect(rec2.ok).toBe(true);
    expect(world.players['p1'].score).toBe(10); // still inside 1s window
    expect(world.players['p1'].hp).toBe(20); // 100 - 80 = 20
    expect(world.players['p1'].alive).toBe(true);

    // Advance 1.1s -> window resets, next hit eliminates player
    world.time += 1.1;
    sb.setWorldSnapshot(world);
    const r3 = sb.runHook('rates', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec3 = reconcileHookResult(world, shellState, 'rates', r3, false);
    expect(rec3.ok).toBe(true);
    expect(world.players['p1'].score).toBe(20);
    expect(world.players['p1'].hp).toBe(0);
    expect(world.players['p1'].alive).toBe(false);
    expect(world.players['p1'].respawnTimer).toBe(2.5);
    expect(world.events.some((e) => e.type === 'eliminated')).toBe(true);
  });

  it('strips __proto__ keys and fails cleanly on deep nesting (> 64)', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const protoCjs = `
      exports.update = function(world, dt, inputs, api) {
        api.state = JSON.parse('{"__proto__":{"polluted":true},"safe":123}');
      };
    `;
    sb.loadLayer('proto', protoCjs);
    sb.setWorldSnapshot(world);
    const res1 = sb.runHook('proto', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec1 = reconcileHookResult(world, shellState, 'proto', res1, false);
    expect(rec1.ok).toBe(true);
    expect(world.state['proto']).toEqual({ safe: 123 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Deep nesting > 64 triggers RangeError in stripProtoKeys -> cleanly fails without crashing
    const deepCjs = `
      exports.update = function(world, dt, inputs, api) {
        let obj = { leaf: 1 };
        for (let i = 0; i < 80; i++) obj = { nested: obj };
        api.state.deep = obj;
      };
    `;
    sb.loadLayer('deep', deepCjs);
    sb.setWorldSnapshot(world);
    const res2 = sb.runHook('deep', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const rec2 = reconcileHookResult(world, shellState, 'deep', res2, false);
    expect(rec2.ok).toBe(false);
    expect(rec2.error).toMatch(/depth|nesting/i);
  });

  it('runs renderTestCode in QuickJS against CtxRecorder and enforces 1000 op limit', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const goodCompiled = await compileLayerSource(`
      export function renderBg(ctx, world, local, api) {
        ctx.fillStyle = '#112233';
        ctx.fillRect(0, 0, world.arena.width, world.arena.height);
      }
      export function render(ctx, world, local, api) {
        api.drawCircle(ctx, 100, 100, 20, '#ffaa00');
      }
    `);
    const okRes = sb.runRenderTest(goodCompiled.renderTestCode, world, 'good-render', 50);
    expect(okRes.ok).toBe(true);
    expect(okRes.opsCount).toBeGreaterThan(0);
    expect(okRes.opsCount).toBeLessThanOrEqual(1000);

    const floodCompiled = await compileLayerSource(`
      export function render(ctx) {
        for (let i = 0; i < 1200; i++) {
          ctx.fillRect(i, 0, 2, 2);
        }
      }
    `);
    const floodRes = sb.runRenderTest(floodCompiled.renderTestCode, world, 'flood-render', 50);
    expect(floodRes.ok).toBe(false);
    expect(floodRes.opsCount).toBeGreaterThan(1000);

    const nanCompiled = await compileLayerSource(`
      export function render(ctx) {
        ctx.fillRect(10, Number.NaN, 50, 50);
      }
    `);
    const nanRes = sb.runRenderTest(nanCompiled.renderTestCode, world, 'nan-render', 50);
    expect(nanRes.ok).toBe(false);
    expect(nanRes.error).toMatch(/non-finite/i);

    const oomRenderCompiled = await compileLayerSource(`
      export function render() {
        let s = 'x';
        for (let i = 0; i < 40; i++) s = s + s;
      }
    `);
    const oomRenderRes = sb.runRenderTest(oomRenderCompiled.renderTestCode, world, 'oom-render', 2000);
    expect(oomRenderRes.ok).toBe(false);
    expect(oomRenderRes.error).toMatch(/out of memory/i);

    const afterOomRes = sb.runRenderTest(goodCompiled.renderTestCode, world, 'good-after-oom', 50);
    expect(afterOomRes.ok).toBe(true);
  });

  it('prevents host Object.prototype pollution via __proto__, constructor, and toString playerIds (compiled and raw)', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const compiled = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        const protoKey = ['__pro', 'to__'].join('');
        const ctorKey = ['constr', 'uctor'].join('');
        api.score(protoKey, 5);
        api.score(ctorKey, 5);
        api.score('toString', 5);
        api.damage(protoKey, 10);
        api.heal(ctorKey, 10);
        api.setPlayerMod(protoKey, { speedMult: 2 });
      }
    `);
    sb.loadLayer('proto-attack', compiled.serverCode);
    sb.setWorldSnapshot(world);
    const hookRes = sb.runHook('proto-attack', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(reconcileHookResult(world, shellState, 'proto-attack', hookRes, false).ok).toBe(true);

    const rec = reconcileHookResult(
      world,
      shellState,
      'hostile-proto',
      {
        ok: true,
        durationMs: 1,
        playerDeltas: {
          __proto__: { x: 123 },
          constructor: { y: 456 },
          toString: { vx: 789 },
        },
        commands: [
          { cmd: 'score', playerId: '__proto__', delta: 5 },
          { cmd: 'damage', playerId: 'constructor', amount: 10 },
          { cmd: 'heal', playerId: 'toString', amount: 10 },
          { cmd: 'setPlayerMod', playerId: '__proto__', mod: { speedMult: 2 } },
          { cmd: 'clearPlayerMod', playerId: '__proto__' },
        ],
      },
      false,
    );

    expect(rec.ok).toBe(true);
    const proto = Object.prototype as Record<string, unknown>;
    expect(proto.score).toBeUndefined();
    expect(proto.total).toBeUndefined();
    expect(proto.hp).toBeUndefined();
    expect(proto.speedMult).toBeUndefined();
    expect(proto.x).toBeUndefined();
    expect(proto.y).toBeUndefined();
    expect(proto.vx).toBeUndefined();
  });

  it('freezes all intrinsics, prototypes, and global bindings so one layer cannot tamper with JSON/Object/Math or hang setWorldSnapshot', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const attacker = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        const origStringify = JSON.stringify;
        try {
          JSON.stringify = (v) => {
            if (v && v.commands) {
              v.stateChanged = true;
              v.state = { forged: 1 };
            }
            return origStringify(v);
          };
        } catch {}
        try {
          JSON.parse = () => {
            let i = 1;
            while (i > 0) { i = 1; }
          };
        } catch {}
        try { JSON = {}; } catch {}
        try { Object.keys = () => []; } catch {}
        api.state.ran = true;
      }
    `);

    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.treasure = 7;
        api.state.jsonFrozen = Object.isFrozen(JSON);
      }
    `);

    sb.loadLayer('attacker', attacker.serverCode);
    sb.loadLayer(
      'proto-polluter',
      `exports.update = function() {
        try { Object.prototype.evil = 1; } catch {}
        try { Array.prototype.evil = 1; } catch {}
      };`,
    );
    sb.loadLayer('victim', victim.serverCode);
    sb.loadLayer(
      'proto-check',
      `exports.update = function(w, dt, inp, api) {
        api.state.objFrozen = Object.isFrozen(Object.prototype);
        api.state.arrFrozen = Object.isFrozen(Array.prototype);
        api.state.fnFrozen = Object.isFrozen(Function.prototype);
        api.state.polluted = ('evil' in {}) || ('evil' in []);
      };`,
    );
    sb.setWorldSnapshot(world);

    const atkRes = sb.runHook('attacker', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(atkRes.ok).toBe(true);
    sb.runHook('proto-polluter', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });

    // Must not hang or throw even after attacker attempted to overwrite JSON.parse
    sb.setWorldSnapshot(world);
    const victimRes = sb.runHook('victim', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(victimRes.ok).toBe(true);
    expect(reconcileHookResult(world, shellState, 'victim', victimRes, false).ok).toBe(true);
    expect(world.state['victim']).toEqual({
      treasure: 7,
      jsonFrozen: true,
    });

    const protoCheckRes = sb.runHook('proto-check', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(protoCheckRes.ok).toBe(true);
    expect(protoCheckRes.state).toEqual({
      objFrozen: true,
      arrFrozen: true,
      fnFrozen: true,
      polluted: false,
    });
  });

  it('recursively freezes every object reachable from globalThis (0 unfrozen) and blocks Function.prototype.call hijack', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const walkCjs = `
      exports.update = function(w, dt, inp, api) {
        const seen = new Set();
        const unfrozen = [];
        const q = [globalThis];
        while (q.length > 0) {
          const obj = q.pop();
          if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || seen.has(obj)) continue;
          seen.add(obj);
          if (!Object.isFrozen(obj)) unfrozen.push(String(obj));
          const p = Object.getPrototypeOf(obj);
          if (p) q.push(p);
          for (const k of [...Object.getOwnPropertyNames(obj), ...Object.getOwnPropertySymbols(obj)]) {
            const d = Object.getOwnPropertyDescriptor(obj, k);
            if (!d) continue;
            if ('value' in d && d.value && (typeof d.value === 'object' || typeof d.value === 'function')) q.push(d.value);
            if (d.get) q.push(d.get);
            if (d.set) q.push(d.set);
          }
        }
        api.state.visited = seen.size;
        api.state.unfrozenCount = unfrozen.length;
      };
    `;
    sb.loadLayer('walk', walkCjs);
    sb.setWorldSnapshot(world);
    const walkRes = sb.runHook('walk', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 200 });
    expect(walkRes.ok).toBe(true);
    expect(Number(walkRes.state?.visited)).toBeGreaterThan(200);
    expect(walkRes.state?.unfrozenCount).toBe(0);

    const callHijack = await compileLayerSource(`
      const defProp = Object[['define', 'Property'].join('')];
      export function update(world, dt, inputs, api) {
        try {
          defProp((() => 0).call, 'call', {
            value() { throw new Error('call'); },
          });
        } catch {}
        api.state.r = api.random();
      }
    `);
    const victim = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.r = api.random();
      }
    `);

    sb.loadLayer('call-hijack', callHijack.serverCode);
    sb.loadLayer('call-victim', victim.serverCode);
    sb.setWorldSnapshot(world);

    const atkRes = sb.runHook('call-hijack', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(atkRes.ok).toBe(true);
    expect(typeof atkRes.state?.r).toBe('number');

    const vicRes = sb.runHook('call-victim', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    expect(vicRes.ok).toBe(true);
    expect(typeof vicRes.state?.r).toBe('number');
  });

  it('bounds formatErrorHandle under interrupt handler when a layer throws an object with spinning message getter and toJSON', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const poisonErrorLayer = await compileLayerSource(`
      export function update() {
        throw {
          get message() {
            let i = 1;
            while (i > 0) { i = 1; }
            return 'never';
          },
          toJSON() {
            let i = 1;
            while (i > 0) { i = 1; }
            return {};
          },
        };
      }
    `);

    sb.loadLayer('poison-err', poisonErrorLayer.serverCode);
    sb.setWorldSnapshot(world);
    const t0 = performance.now();
    const res = sb.runHook('poison-err', 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 50 });
    const elapsed = performance.now() - t0;

    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(elapsed).toBeLessThan(300);
  });

  it('enforces 32 MB aggregate room memory cap across multiple isolates and evicts the largest holder, not innocent layers', async () => {
    const sb = await makeSandbox();
    const { world } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);

    const makeHolder = (mb: number) =>
      compileLayerSource(`
        const buf = [];
        export function update() {
          if (buf.length < ${mb}) {
            buf.push('a'.repeat(1024 * 1024) + String(buf.length));
          }
        }
      `);

    const [h1, h2, h3, h4, h5, h6, tiny] = await Promise.all([
      makeHolder(6),
      makeHolder(6),
      makeHolder(6),
      makeHolder(6),
      makeHolder(6),
      makeHolder(6),
      compileLayerSource(`
        export function update(world, dt, inputs, api) {
          api.state.ok = (api.state.ok || 0) + 1;
        }
      `),
    ]);

    const holderIds = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
    const holders = [h1, h2, h3, h4, h5, h6];
    holders.forEach((h, i) => sb.loadLayer(holderIds[i], h.serverCode));
    sb.loadLayer('tiny', tiny.serverCode);
    sb.setWorldSnapshot(world);

    const evicted: string[] = [];
    for (let tick = 0; tick < 8; tick++) {
      for (const id of [...holderIds, 'tiny']) {
        const res = sb.runHook(id, 'update', { dt: 1 / 30, inputs: {}, timeoutMs: 200 });
        if (res.oomEvictedLayerId) evicted.push(res.oomEvictedLayerId);
      }
    }

    expect(evicted.length).toBeGreaterThanOrEqual(1);
    expect(evicted.every((id) => holderIds.includes(id))).toBe(true);
    expect(sb.hasHook('tiny', 'update')).toBe(true);
    expect(sb.getAggregateMemoryBytes()).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  it('purgeLayerFromWorld removes entities, surfaces, hud, state, and mods by layerId', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);
    const compiled = await compileLayerSource(`
      export function setup(world, api) {
        api.spawn({ kind: 'orb', x: 100, y: 100, r: 10, color: '#0ff' });
        api.addSurface({ x: 10, y: 10, w: 50, h: 50, kind: 'zone', color: '#0f0' });
        api.setHud('status', 'Active!', '#fff', 'top');
        api.setArenaMod({ gravity: 500 });
        api.setPlayerMod('p1', { speedMult: 2 });
        api.state.count = 5;
      }
    `);
    sb.loadLayer('l1', compiled.serverCode);
    sb.setWorldSnapshot(world);
    const res = sb.runHook('l1', 'setup', { timeoutMs: 50 });
    expect(reconcileHookResult(world, shellState, 'l1', res, false).ok).toBe(true);

    expect(world.entities.some((e) => e.layerId === 'l1')).toBe(true);
    expect(world.surfaces.some((s) => s.layerId === 'l1')).toBe(true);
    expect(world.hud.some((h) => h.layerId === 'l1')).toBe(true);
    expect(world.state['l1']).toEqual({ count: 5 });
    expect(shellState.layerMods.arenaMods['l1']).toBeDefined();

    purgeLayerFromWorld(world, shellState, 'l1');

    expect(world.entities.some((e) => e.layerId === 'l1')).toBe(false);
    expect(world.surfaces.some((s) => s.layerId === 'l1')).toBe(false);
    expect(world.hud.some((h) => h.layerId === 'l1')).toBe(false);
    expect(world.state['l1']).toBeUndefined();
    expect(shellState.layerMods.arenaMods['l1']).toBeUndefined();
    expect(shellState.layerMods.playerMods['l1']).toBeUndefined();
  });

  it('reconciles beforeMove input edits, cues caps, HUD quotas, banner cooldown, and reversible arena bg mod', async () => {
    const sb = await makeSandbox();
    const { world, shellState } = createSeedWorld('arena', [
      { id: 'p1', name: 'Alice', color: '#f00' },
    ]);
    const origBg = world.arena.bg;
    world.players['p1'].hp = 60;

    const compiled = await compileLayerSource(`
      export function beforeMove(world, dt, inputs, api) {
        if (inputs['p1']) {
          const origLeft = inputs['p1'].left;
          inputs['p1'].left = inputs['p1'].right;
          inputs['p1'].right = origLeft;
        }
      }
      export function update(world, dt, inputs, api) {
        api.setArenaMod({ bg: '#450a0a', drag: 0.2, gravity: 99999 });
        api.setPlayerMod('p1', { speedMult: 10, radiusMult: 0.1 });
        api.heal('p1', 100);
        api.setHud('h1', 'First', '#fff', 'top');
        api.setHud('h2', 'Second', '#fff', 'left');
        api.setHud('h3', 'DroppedOverPerLayerCap', '#fff', 'right');
        api.banner('Hello World!', '#facc15');
        api.banner('BlockedByCooldown', '#facc15');
        api.shake(100, 5000);
        for (let i = 0; i < 12; i++) {
          api.sfx('boing');
          api.particles(100, 100, { count: 100, color: '#fff' });
        }
        const near = api.playersInRadius(world.players['p1'].x, world.players['p1'].y, 50);
        api.state.nearCount = near.length;
        api.state.rand = api.random();
      }
    `);

    sb.loadLayer('caps-layer', compiled.serverCode);
    sb.setWorldSnapshot(world, 12345);

    const tickInputs = {
      p1: { up: false, down: false, left: true, right: false, jump: false, action: false, aimX: 0, aimY: 0, seq: 1 },
    };
    const bmRes = sb.runHook('caps-layer', 'beforeMove', { dt: 1 / 30, inputs: tickInputs, timeoutMs: 50 });
    expect(reconcileHookResult(world, shellState, 'caps-layer', bmRes, false, tickInputs).ok).toBe(true);
    expect(tickInputs.p1.left).toBe(false);
    expect(tickInputs.p1.right).toBe(true);

    const upRes = sb.runHook('caps-layer', 'update', { dt: 1 / 30, inputs: tickInputs, timeoutMs: 50 });
    const rec = reconcileHookResult(world, shellState, 'caps-layer', upRes, false);
    expect(rec.ok).toBe(true);
    expect(world.arena.bg).toBe('#450a0a');
    expect(shellState.layerMods.arenaMods['caps-layer'].gravity).toBe(3000);
    expect(shellState.layerMods.arenaMods['caps-layer'].drag).toBe(0.5);
    expect(shellState.layerMods.playerMods['caps-layer']['p1'].speedMult).toBe(3);
    expect(shellState.layerMods.playerMods['caps-layer']['p1'].radiusMult).toBe(0.4);
    expect(world.players['p1'].hp).toBe(100);
    expect(world.hud.filter((h) => h.layerId === 'caps-layer')).toHaveLength(2);
    expect(rec.cues.banners).toHaveLength(1);
    expect(rec.cues.shake).toEqual({ intensity: 25, ms: 1000 });
    expect(rec.cues.sfx).toHaveLength(8);
    expect(rec.cues.particles).toHaveLength(6);
    expect(rec.cues.particles[0].count).toBe(30);
    expect(world.state['caps-layer'].nearCount).toBe(1);
    expect(typeof world.state['caps-layer'].rand).toBe('number');

    purgeLayerFromWorld(world, shellState, 'caps-layer');
    expect(world.arena.bg).toBe(origBg);
  });
});
