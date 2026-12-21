import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten';
import { CAPS, type PlayerInput, type World } from '@patchwork/shared';
import { QUICKJS_CTX_RECORDER_SOURCE } from './ctxRecorder.js';
import type { HookCommand, HookExecResult, OwnedEntityDelta, PlayerDelta } from './worldReconciler.js';

export type ServerHookName = 'setup' | 'beforeMove' | 'update' | 'cleanup';

export interface HookPlayerInput extends Partial<PlayerInput> {
  up?: boolean;
  down?: boolean;
  left?: boolean;
  right?: boolean;
  jump?: boolean;
  jumpPressed?: boolean;
  action?: boolean;
  actionPressed?: boolean;
  aimX?: number;
  aimY?: number;
}

export interface RunRenderTestResult {
  ok: boolean;
  opsCount: number;
  durationMs: number;
  error?: string;
}

const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const MAX_STACK_BYTES = 512 * 1024;

const HARDEN_EVAL_AND_FUNCTION_JS = `
(function() {
  function blocked() {
    throw new TypeError('Dynamic code evaluation is disabled in Patchwork sandbox');
  }
  const ctors = [
    typeof Function === 'function' ? Function : null,
    (function() {}).constructor,
    (async function() {}).constructor,
    (function*() {}).constructor,
    (async function*() {}).constructor,
  ];
  for (let i = 0; i < ctors.length; i++) {
    const C = ctors[i];
    if (C && C.prototype) {
      Object.defineProperty(C.prototype, 'constructor', {
        value: blocked,
        writable: false,
        configurable: false,
      });
    }
  }
  Object.defineProperty(globalThis, 'Function', {
    value: blocked,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(globalThis, 'eval', {
    value: blocked,
    writable: false,
    configurable: false,
  });
  const protos = [
    Object.prototype,
    Array.prototype,
    Function.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    RegExp.prototype,
  ];
  for (let i = 0; i < protos.length; i++) {
    Object.freeze(protos[i]);
  }
})();
`;

const BOOTSTRAP_HARNESS_JS = `
(function() {
  const layers = Object.create(null);
  let baseWorld = null;
  let baseSeed = 0x50415443;
  const prngStates = Object.create(null);
  let idSeq = 0;

  function hashString(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 2654435761) >>> 0;
    }
    return h || 1;
  }

  function nextRandom(layerId) {
    let a = prngStates[layerId];
    if (a === undefined) {
      a = hashString(layerId, baseSeed);
    }
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    prngStates[layerId] = a;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function cloneVal(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = cloneVal(v[i]);
      return out;
    }
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      out[k] = cloneVal(v[k]);
    }
    return out;
  }

  function checkFiniteArg(val) {
    return typeof val === 'number' && Number.isFinite(val);
  }

  function setWorld(worldJson, seedVal) {
    baseWorld = JSON.parse(worldJson);
    if (typeof seedVal === 'number') {
      baseSeed = seedVal >>> 0;
      const keys = Object.keys(prngStates);
      for (let i = 0; i < keys.length; i++) delete prngStates[keys[i]];
    }
  }

  function unloadLayer(layerId) {
    delete layers[layerId];
    delete prngStates[layerId];
  }

  function registerLayerExports(layerId, exp) {
    layers[layerId] = exp || {};
    const present = [];
    const hooks = ['setup', 'beforeMove', 'update', 'cleanup'];
    for (let i = 0; i < hooks.length; i++) {
      if (typeof layers[layerId][hooks[i]] === 'function') present.push(hooks[i]);
    }
    return JSON.stringify(present);
  }

  function runHook(layerId, hookName, dt, inputsJson) {
    const mod = layers[layerId];
    if (!mod || typeof mod[hookName] !== 'function') {
      return JSON.stringify({ ok: true, skipped: true, commands: [] });
    }
    if (!baseWorld) {
      return JSON.stringify({ ok: false, error: 'World snapshot not initialized', commands: [] });
    }

    const view = cloneVal(baseWorld);
    if (!view.state[layerId] || typeof view.state[layerId] !== 'object') {
      view.state[layerId] = {};
    }
    const origStateStr = JSON.stringify(view.state[layerId]);

    const origPlayers = Object.create(null);
    const pKeys = Object.keys(view.players);
    for (let i = 0; i < pKeys.length; i++) {
      const pid = pKeys[i];
      const p = view.players[pid];
      origPlayers[pid] = {
        x: p.x,
        y: p.y,
        vx: p.vx,
        vy: p.vy,
        facing: p.facing,
        tagsStr: JSON.stringify(p.tags || {}),
      };
    }

    const origOwned = Object.create(null);
    for (let i = 0; i < view.entities.length; i++) {
      const e = view.entities[i];
      if (e.layerId === layerId) {
        origOwned[e.id] = {
          x: e.x,
          y: e.y,
          vx: e.vx,
          vy: e.vy,
          angle: e.angle,
          color: e.color,
          dataStr: JSON.stringify(e.data || {}),
          ref: e,
        };
      }
    }

    const commands = [];
    let nonFiniteError = null;

    function flagNonFinite(msg) {
      if (!nonFiniteError) nonFiniteError = msg;
    }

    function checkOptionalFiniteObj(obj, keys, prefix) {
      if (!obj || typeof obj !== 'object') return;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = obj[k];
        if (v !== undefined && v !== null && !checkFiniteArg(v)) {
          flagNonFinite('Non-finite value for ' + prefix + '.' + k);
        }
      }
    }

    const api = {
      get state() {
        return view.state[layerId];
      },
      set state(v) {
        view.state[layerId] = v;
      },
      spawn(partial) {
        const id = 'e_' + layerId + '_' + view.tick + '_' + (++idSeq);
        checkOptionalFiniteObj(partial, ['x', 'y', 'vx', 'vy', 'r', 'w', 'h', 'angle', 'ttl'], 'spawn');
        commands.push({ cmd: 'spawn', id, entity: partial });
        return id;
      },
      despawn(entityId) {
        commands.push({ cmd: 'despawn', id: String(entityId) });
      },
      addSurface(partial) {
        const id = 's_' + layerId + '_' + view.tick + '_' + (++idSeq);
        checkOptionalFiniteObj(partial, ['x', 'y', 'w', 'h'], 'addSurface');
        commands.push({ cmd: 'addSurface', id, surface: partial });
        return id;
      },
      removeSurface(surfaceId) {
        commands.push({ cmd: 'removeSurface', id: String(surfaceId) });
      },
      setArenaMod(partial) {
        checkOptionalFiniteObj(partial, ['gravity', 'drag'], 'setArenaMod');
        commands.push({ cmd: 'setArenaMod', mod: partial });
      },
      clearArenaMod() {
        commands.push({ cmd: 'clearArenaMod' });
      },
      setPlayerMod(playerId, partial) {
        checkOptionalFiniteObj(partial, ['speedMult', 'radiusMult'], 'setPlayerMod');
        commands.push({ cmd: 'setPlayerMod', playerId: String(playerId), mod: partial });
      },
      clearPlayerMod(playerId) {
        commands.push({ cmd: 'clearPlayerMod', playerId: playerId !== undefined ? String(playerId) : undefined });
      },
      setHud(key, text, color, align) {
        commands.push({ cmd: 'setHud', key: String(key), text, color, align });
      },
      clearHud(key) {
        commands.push({ cmd: 'clearHud', key: String(key) });
      },
      emit(eventType, payload) {
        commands.push({ cmd: 'emit', eventType: String(eventType), payload });
      },
      sfx(spec) {
        commands.push({ cmd: 'sfx', spec });
      },
      particles(x, y, opts) {
        if (!checkFiniteArg(x) || !checkFiniteArg(y)) flagNonFinite('Non-finite particles coordinates');
        checkOptionalFiniteObj(opts, ['count', 'speed', 'spread', 'size', 'life'], 'particles');
        commands.push({ cmd: 'particles', x, y, opts });
      },
      shake(intensity, ms) {
        if (!checkFiniteArg(intensity) || !checkFiniteArg(ms)) flagNonFinite('Non-finite shake arguments');
        commands.push({ cmd: 'shake', intensity, ms });
      },
      banner(text, color) {
        commands.push({ cmd: 'banner', text, color });
      },
      damage(playerId, amount, sourceId) {
        if (!checkFiniteArg(amount)) flagNonFinite('Non-finite api.damage amount');
        commands.push({ cmd: 'damage', playerId: String(playerId), amount, sourceId: sourceId ?? null });
      },
      heal(playerId, amount) {
        if (!checkFiniteArg(amount)) flagNonFinite('Non-finite api.heal amount');
        commands.push({ cmd: 'heal', playerId: String(playerId), amount });
      },
      score(playerId, delta) {
        if (!checkFiniteArg(delta)) flagNonFinite('Non-finite api.score delta');
        commands.push({ cmd: 'score', playerId: String(playerId), delta });
      },
      playersInRadius(x, y, r) {
        if (!checkFiniteArg(x) || !checkFiniteArg(y) || !checkFiniteArg(r) || r < 0) return [];
        const rSq = r * r;
        const hits = [];
        const ids = Object.keys(view.players);
        for (let i = 0; i < ids.length; i++) {
          const p = view.players[ids[i]];
          if (!p || !p.alive) continue;
          const dx = p.x - x;
          const dy = p.y - y;
          if (dx * dx + dy * dy <= rSq) hits.push(p);
        }
        return hits;
      },
      random() {
        return nextRandom(layerId);
      },
    };

    const inputs = inputsJson ? JSON.parse(inputsJson) : {};
    const origInputsStr = hookName === 'beforeMove' ? JSON.stringify(inputs) : '';

    if (hookName === 'setup' || hookName === 'cleanup') {
      mod[hookName](view, api);
    } else {
      mod[hookName](view, dt, inputs, api);
    }

    if (nonFiniteError) {
      return JSON.stringify({ ok: false, nonFinite: true, error: nonFiniteError, commands: [] });
    }

    const finalState = api.state !== undefined ? api.state : view.state[layerId];
    const finalStateStr = JSON.stringify(finalState);
    const stateChanged = finalStateStr !== origStateStr;

    let playerDeltas = null;
    for (let i = 0; i < pKeys.length; i++) {
      const pid = pKeys[i];
      const p = view.players[pid];
      if (!p || typeof p !== 'object') continue;
      const orig = origPlayers[pid];
      if (!checkFiniteArg(p.x) || !checkFiniteArg(p.y) || !checkFiniteArg(p.vx) || !checkFiniteArg(p.vy) || !checkFiniteArg(p.facing)) {
        return JSON.stringify({ ok: false, nonFinite: true, error: 'Non-finite player numeric field for ' + pid, commands: [] });
      }
      const delta = {};
      let changed = false;
      if (p.x !== orig.x) { delta.x = p.x; changed = true; }
      if (p.y !== orig.y) { delta.y = p.y; changed = true; }
      if (p.vx !== orig.vx) { delta.vx = p.vx; changed = true; }
      if (p.vy !== orig.vy) { delta.vy = p.vy; changed = true; }
      if (p.facing !== orig.facing) { delta.facing = p.facing; changed = true; }
      const tagsStr = JSON.stringify(p.tags);
      if (tagsStr !== orig.tagsStr) { delta.tags = p.tags; changed = true; }
      if (changed) {
        if (!playerDeltas) playerDeltas = {};
        playerDeltas[pid] = delta;
      }
    }

    let ownedEntityDeltas = null;
    const ownedIds = Object.keys(origOwned);
    for (let i = 0; i < ownedIds.length; i++) {
      const eid = ownedIds[i];
      const orig = origOwned[eid];
      const e = orig.ref;
      if (!checkFiniteArg(e.x) || !checkFiniteArg(e.y) || !checkFiniteArg(e.vx) || !checkFiniteArg(e.vy) || !checkFiniteArg(e.angle)) {
        return JSON.stringify({ ok: false, nonFinite: true, error: 'Non-finite entity numeric field for ' + eid, commands: [] });
      }
      const delta = { id: eid };
      let changed = false;
      if (e.x !== orig.x) { delta.x = e.x; changed = true; }
      if (e.y !== orig.y) { delta.y = e.y; changed = true; }
      if (e.vx !== orig.vx) { delta.vx = e.vx; changed = true; }
      if (e.vy !== orig.vy) { delta.vy = e.vy; changed = true; }
      if (e.angle !== orig.angle) { delta.angle = e.angle; changed = true; }
      if (e.color !== orig.color) { delta.color = e.color; changed = true; }
      const dataStr = JSON.stringify(e.data);
      if (dataStr !== orig.dataStr) { delta.data = e.data; changed = true; }
      if (changed) {
        if (!ownedEntityDeltas) ownedEntityDeltas = [];
        ownedEntityDeltas.push(delta);
      }
    }

    let finalInputs = undefined;
    if (hookName === 'beforeMove') {
      const nextInputsStr = JSON.stringify(inputs);
      if (nextInputsStr !== origInputsStr) {
        // Validate finite aimX/aimY before JSON.stringify drops NaN
        const inpIds = Object.keys(inputs);
        for (let i = 0; i < inpIds.length; i++) {
          const inp = inputs[inpIds[i]];
          if (inp && typeof inp === 'object') {
            if (inp.aimX !== undefined && !checkFiniteArg(inp.aimX)) {
              return JSON.stringify({ ok: false, nonFinite: true, error: 'Non-finite inputs.aimX', commands: [] });
            }
            if (inp.aimY !== undefined && !checkFiniteArg(inp.aimY)) {
              return JSON.stringify({ ok: false, nonFinite: true, error: 'Non-finite inputs.aimY', commands: [] });
            }
          }
        }
        finalInputs = inputs;
      }
    }

    const out = {
      ok: true,
      stateChanged,
      commands,
    };
    if (stateChanged) out.state = finalState;
    if (playerDeltas) out.playerDeltas = playerDeltas;
    if (ownedEntityDeltas) out.ownedEntityDeltas = ownedEntityDeltas;
    if (finalInputs !== undefined) out.inputs = finalInputs;

    return JSON.stringify(out);
  }

  return { setWorld, unloadLayer, registerLayerExports, runHook };
})();
`;

const RENDER_HARNESS_JS = `
(function() {
  ${QUICKJS_CTX_RECORDER_SOURCE}
  return function runRenderModule(mod, worldJson, layerId, maxOps) {
    const world = JSON.parse(worldJson);
    const layerState = world.layerState || {};
    delete world.layerState;
    const local = {
      playerId: Object.keys(world.players)[0] || '',
      time: world.time || 0,
      dt: 1 / 30,
      width: world.arena ? world.arena.width : 1200,
      height: world.arena ? world.arena.height : 750,
      mouseX: 600,
      mouseY: 375,
    };
    const rec = createCtxRecorder(maxOps);
    const api = createRenderApi(layerState);
    if (typeof mod.renderBg === 'function') {
      mod.renderBg(rec.ctx, world, local, api);
    }
    if (typeof mod.render === 'function') {
      mod.render(rec.ctx, world, local, api);
    }
    return JSON.stringify(rec.getStats());
  };
})();
`;

function stripPlayerNamesForServerView(world: World): Record<string, unknown> {
  const players: Record<string, Record<string, unknown>> = {};
  for (const [id, p] of Object.entries(world.players)) {
    const { name: _omitted, ...rest } = p;
    players[id] = rest;
  }
  return {
    arena: world.arena,
    players,
    entities: world.entities,
    surfaces: world.surfaces,
    hud: world.hud,
    state: world.state,
    events: world.events,
    tick: world.tick,
    time: world.time,
    round: world.round,
  };
}

function buildClientRenderWorldView(world: World, layerId: string): Record<string, unknown> {
  return {
    arena: world.arena,
    players: world.players,
    entities: world.entities,
    surfaces: world.surfaces,
    tick: world.tick,
    time: world.time,
    round: world.round,
    layerState: world.state[layerId] ?? {},
  };
}

interface RawHookPayload {
  ok: boolean;
  skipped?: boolean;
  nonFinite?: boolean;
  error?: string;
  state?: Record<string, unknown>;
  stateChanged?: boolean;
  playerDeltas?: Record<string, PlayerDelta>;
  ownedEntityDeltas?: OwnedEntityDelta[];
  inputs?: Record<string, Partial<PlayerInput>>;
  commands?: HookCommand[];
}

export class QuickJsSandbox {
  private readonly qjs: QuickJSWASMModule;
  private runtime!: QuickJSRuntime;
  private vm!: QuickJSContext;
  private setWorldFn!: QuickJSHandle;
  private unloadLayerFn!: QuickJSHandle;
  private registerLayerFn!: QuickJSHandle;
  private runHookFn!: QuickJSHandle;
  private renderRunnerFn!: QuickJSHandle;

  private readonly loadedSources = new Map<string, string>();
  private readonly layerHooks = new Map<string, Set<ServerHookName>>();
  private lastWorldJson: string | null = null;
  private lastRngSeed: number | undefined;
  private disposed = false;

  constructor(qjs: QuickJSWASMModule) {
    this.qjs = qjs;
    this.initRuntime();
  }

  static async create(): Promise<QuickJsSandbox> {
    const qjs = await getQuickJS();
    return new QuickJsSandbox(qjs);
  }

  private initRuntime(): void {
    this.runtime = this.qjs.newRuntime();
    this.runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    this.runtime.setMaxStackSize(MAX_STACK_BYTES);
    this.vm = this.runtime.newContext();

    // 1. Bootstrap server harness and render harness BEFORE locking down eval/Function
    const harnessRes = this.vm.evalCode(BOOTSTRAP_HARNESS_JS, 'patchwork-harness.js');
    if (harnessRes.error) {
      const msg = this.formatErrorHandle(harnessRes.error);
      harnessRes.error.dispose();
      throw new Error(`Failed to bootstrap QuickJS harness: ${msg}`);
    }
    const harnessObj = harnessRes.value;
    this.setWorldFn = this.vm.getProp(harnessObj, 'setWorld');
    this.unloadLayerFn = this.vm.getProp(harnessObj, 'unloadLayer');
    this.registerLayerFn = this.vm.getProp(harnessObj, 'registerLayerExports');
    this.runHookFn = this.vm.getProp(harnessObj, 'runHook');
    harnessObj.dispose();

    const renderRes = this.vm.evalCode(RENDER_HARNESS_JS, 'patchwork-render-harness.js');
    if (renderRes.error) {
      const msg = this.formatErrorHandle(renderRes.error);
      renderRes.error.dispose();
      throw new Error(`Failed to bootstrap QuickJS render harness: ${msg}`);
    }
    this.renderRunnerFn = renderRes.value;

    // 2. Hardening: disable Function, eval, and all Function prototype constructors before ANY layer code runs
    const hardenRes = this.vm.evalCode(HARDEN_EVAL_AND_FUNCTION_JS, 'patchwork-harden.js');
    if (hardenRes.error) {
      const msg = this.formatErrorHandle(hardenRes.error);
      hardenRes.error.dispose();
      throw new Error(`Failed to harden QuickJS context: ${msg}`);
    }
    hardenRes.value.dispose();
  }

  private disposeRuntimeHandles(): void {
    this.setWorldFn?.dispose();
    this.unloadLayerFn?.dispose();
    this.registerLayerFn?.dispose();
    this.runHookFn?.dispose();
    this.renderRunnerFn?.dispose();
    this.vm?.dispose();
    this.runtime?.dispose();
  }

  private rebuildAfterFatal(excludeLayerId?: string): void {
    this.disposeRuntimeHandles();
    this.initRuntime();
    if (excludeLayerId) {
      this.loadedSources.delete(excludeLayerId);
      this.layerHooks.delete(excludeLayerId);
    }
    for (const [id, code] of this.loadedSources.entries()) {
      try {
        this.evalAndRegisterLayer(id, code, 50);
      } catch {
        this.loadedSources.delete(id);
        this.layerHooks.delete(id);
      }
    }
    if (this.lastWorldJson !== null) {
      this.injectWorldJson(this.lastWorldJson, this.lastRngSeed);
    }
  }

  private formatErrorHandle(errHandle: QuickJSHandle): string {
    try {
      const dumped = this.vm.dump(errHandle);
      if (dumped && typeof dumped === 'object' && 'message' in dumped) {
        const name = 'name' in dumped ? String((dumped as { name?: unknown }).name) : 'Error';
        const message = String((dumped as { message?: unknown }).message);
        return `${name}: ${message}`;
      }
      return String(dumped);
    } catch {
      return 'QuickJS execution error';
    }
  }

  private checkMemoryUsageExceeded(): boolean {
    const dump = this.runtime.dumpMemoryUsage();
    const match = /memory used\s+\d+\s+(\d+)/.exec(dump);
    return match !== null && Number(match[1]) > MEMORY_LIMIT_BYTES;
  }

  private withInterrupt<T>(
    timeoutMs: number,
    fn: () => T,
  ): { result: T; memoryLimitExceeded: boolean } {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    let ticks = 0;
    let memoryLimitExceeded = false;
    this.runtime.setInterruptHandler(() => {
      if (Date.now() > deadline) return true;
      ticks += 1;
      if (ticks % 2 === 1 && this.checkMemoryUsageExceeded()) {
        memoryLimitExceeded = true;
        return true;
      }
      return false;
    });
    try {
      return { result: fn(), memoryLimitExceeded };
    } finally {
      this.runtime.removeInterruptHandler();
    }
  }

  private evalAndRegisterLayer(layerId: string, serverCode: string, timeoutMs: number): void {
    const wrapped = `(function() {
      const exports = {};
      const module = { exports };
      ${serverCode}
      return module.exports;
    })()`;

    const { result: evalRes, memoryLimitExceeded } = this.withInterrupt(timeoutMs, () =>
      this.vm.evalCode(wrapped, `layer:${layerId}.cjs`),
    );

    if (evalRes.error) {
      const rawMsg = this.formatErrorHandle(evalRes.error);
      evalRes.error.dispose();
      const msg = memoryLimitExceeded
        ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
        : rawMsg;
      throw new Error(msg);
    }

    const exportsHandle = evalRes.value;
    let idHandle: QuickJSHandle | undefined;
    try {
      idHandle = this.vm.newString(layerId);
      const regRes = this.vm.callFunction(
        this.registerLayerFn,
        this.vm.undefined,
        idHandle,
        exportsHandle,
      );
      idHandle.dispose();
      idHandle = undefined;
      exportsHandle.dispose();

      if (regRes.error) {
        const msg = this.formatErrorHandle(regRes.error);
        regRes.error.dispose();
        throw new Error(msg);
      }

      const presentJson = this.vm.getString(regRes.value);
      regRes.value.dispose();
      const present = JSON.parse(presentJson) as ServerHookName[];
      this.layerHooks.set(layerId, new Set(present));
    } catch (err) {
      if (idHandle) {
        idHandle.dispose();
        exportsHandle.dispose();
      }
      throw err;
    }
  }

  loadLayer(layerId: string, serverCode: string, timeoutMs = 50): void {
    if (this.disposed) throw new Error('QuickJsSandbox is disposed');
    try {
      this.evalAndRegisterLayer(layerId, serverCode, timeoutMs);
      this.loadedSources.set(layerId, serverCode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/out of memory|memory/i.test(msg)) {
        this.rebuildAfterFatal(layerId);
      }
      throw new Error(msg);
    }
  }

  hasHook(layerId: string, hook: ServerHookName): boolean {
    return this.layerHooks.get(layerId)?.has(hook) ?? false;
  }

  unloadLayer(layerId: string): void {
    if (this.disposed) return;
    this.loadedSources.delete(layerId);
    this.layerHooks.delete(layerId);
    const idHandle = this.vm.newString(layerId);
    const res = this.vm.callFunction(this.unloadLayerFn, this.vm.undefined, idHandle);
    idHandle.dispose();
    if (res.error) res.error.dispose();
    else res.value.dispose();
  }

  private injectWorldJson(worldJson: string, rngSeed?: number): void {
    const jsonHandle = this.vm.newString(worldJson);
    const seedHandle = rngSeed !== undefined ? this.vm.newNumber(rngSeed) : this.vm.undefined;
    const res = this.vm.callFunction(this.setWorldFn, this.vm.undefined, jsonHandle, seedHandle);
    jsonHandle.dispose();
    if (rngSeed !== undefined) seedHandle.dispose();
    if (res.error) {
      const msg = this.formatErrorHandle(res.error);
      res.error.dispose();
      throw new Error(`Failed to set world snapshot: ${msg}`);
    }
    res.value.dispose();
  }

  setWorldSnapshot(world: World, rngSeed?: number): void {
    if (this.disposed) throw new Error('QuickJsSandbox is disposed');
    const stripped = stripPlayerNamesForServerView(world);
    const worldJson = JSON.stringify(stripped);
    this.lastWorldJson = worldJson;
    if (rngSeed !== undefined) this.lastRngSeed = rngSeed;
    this.injectWorldJson(worldJson, rngSeed);
  }

  runHook(
    layerId: string,
    hook: ServerHookName,
    args: { dt?: number; inputs?: Record<string, HookPlayerInput>; timeoutMs: number },
  ): HookExecResult {
    if (this.disposed) {
      return { ok: false, durationMs: 0, error: 'QuickJsSandbox is disposed', commands: [] };
    }
    if (!this.hasHook(layerId, hook)) {
      return { ok: true, skipped: true, durationMs: 0, commands: [] };
    }

    const t0 = performance.now();
    let idHandle: QuickJSHandle | undefined;
    let hookHandle: QuickJSHandle | undefined;
    let dtHandle: QuickJSHandle | undefined;
    let inputsHandle: QuickJSHandle | undefined;

    const disposeLocals = (): void => {
      if (idHandle) {
        idHandle.dispose();
        idHandle = undefined;
      }
      if (hookHandle) {
        hookHandle.dispose();
        hookHandle = undefined;
      }
      if (dtHandle) {
        dtHandle.dispose();
        dtHandle = undefined;
      }
      if (inputsHandle) {
        inputsHandle.dispose();
        inputsHandle = undefined;
      }
    };

    try {
      idHandle = this.vm.newString(layerId);
      hookHandle = this.vm.newString(hook);
      dtHandle = this.vm.newNumber(args.dt ?? 0);
      if (args.inputs) {
        inputsHandle = this.vm.newString(JSON.stringify(args.inputs));
      }

      const { result: res, memoryLimitExceeded } = this.withInterrupt(args.timeoutMs, () =>
        this.vm.callFunction(
          this.runHookFn,
          this.vm.undefined,
          idHandle!,
          hookHandle!,
          dtHandle!,
          inputsHandle ?? this.vm.undefined,
        ),
      );

      const durationMs = performance.now() - t0;

      if (res.error) {
        const rawMsg = this.formatErrorHandle(res.error);
        res.error.dispose();
        const msg = memoryLimitExceeded
          ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
          : rawMsg;
        disposeLocals();
        if (memoryLimitExceeded || /out of memory/i.test(msg)) {
          this.rebuildAfterFatal(layerId);
        }
        return { ok: false, durationMs, error: msg, commands: [] };
      }

      const outJson = this.vm.getString(res.value);
      res.value.dispose();
      disposeLocals();
      const parsed = JSON.parse(outJson) as RawHookPayload;

      return {
        ok: parsed.ok,
        skipped: parsed.skipped,
        nonFinite: parsed.nonFinite,
        error: parsed.error,
        durationMs,
        state: parsed.state,
        stateChanged: parsed.stateChanged,
        playerDeltas: parsed.playerDeltas,
        ownedEntityDeltas: parsed.ownedEntityDeltas,
        inputs: parsed.inputs,
        commands: parsed.commands ?? [],
      };
    } catch (err) {
      const durationMs = performance.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      disposeLocals();
      if (/out of memory|memory/i.test(msg)) {
        this.rebuildAfterFatal(layerId);
      }
      return { ok: false, durationMs, error: msg, commands: [] };
    } finally {
      disposeLocals();
    }
  }

  runRenderTest(
    renderTestCode: string,
    world: World,
    layerId: string,
    timeoutMs: number,
  ): RunRenderTestResult {
    if (this.disposed) {
      return { ok: false, opsCount: 0, durationMs: 0, error: 'QuickJsSandbox is disposed' };
    }
    if (!renderTestCode || renderTestCode.trim().length === 0) {
      return { ok: true, opsCount: 0, durationMs: 0 };
    }

    const wrapped = `(function() {
      const exports = {};
      const module = { exports };
      ${renderTestCode}
      return module.exports;
    })()`;

    const { result: loadRes, memoryLimitExceeded: loadOom } = this.withInterrupt(timeoutMs, () =>
      this.vm.evalCode(wrapped, `render:${layerId}.cjs`),
    );
    if (loadRes.error) {
      const rawMsg = this.formatErrorHandle(loadRes.error);
      loadRes.error.dispose();
      const msg = loadOom
        ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
        : rawMsg;
      if (loadOom || /out of memory/i.test(msg)) this.rebuildAfterFatal();
      return { ok: false, opsCount: 0, durationMs: 0, error: msg };
    }

    let modHandle: QuickJSHandle | undefined = loadRes.value;
    let worldHandle: QuickJSHandle | undefined;
    let idHandle: QuickJSHandle | undefined;
    let maxOpsHandle: QuickJSHandle | undefined;

    const disposeLocals = (): void => {
      if (modHandle) {
        modHandle.dispose();
        modHandle = undefined;
      }
      if (worldHandle) {
        worldHandle.dispose();
        worldHandle = undefined;
      }
      if (idHandle) {
        idHandle.dispose();
        idHandle = undefined;
      }
      if (maxOpsHandle) {
        maxOpsHandle.dispose();
        maxOpsHandle = undefined;
      }
    };

    const t0 = performance.now();
    try {
      const worldJson = JSON.stringify(buildClientRenderWorldView(world, layerId));
      worldHandle = this.vm.newString(worldJson);
      idHandle = this.vm.newString(layerId);
      maxOpsHandle = this.vm.newNumber(CAPS.MAX_DRAW_OPS_PER_LAYER);

      const { result: callRes, memoryLimitExceeded } = this.withInterrupt(timeoutMs, () =>
        this.vm.callFunction(
          this.renderRunnerFn,
          this.vm.undefined,
          modHandle!,
          worldHandle!,
          idHandle!,
          maxOpsHandle!,
        ),
      );
      const durationMs = performance.now() - t0;

      if (callRes.error) {
        const rawMsg = this.formatErrorHandle(callRes.error);
        callRes.error.dispose();
        const msg = memoryLimitExceeded
          ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
          : rawMsg;
        disposeLocals();
        if (memoryLimitExceeded || /out of memory/i.test(msg)) this.rebuildAfterFatal();
        return { ok: false, opsCount: 0, durationMs, error: msg };
      }

      const statsJson = this.vm.getString(callRes.value);
      callRes.value.dispose();
      disposeLocals();
      const stats = JSON.parse(statsJson) as {
        totalOps: number;
        overflow: boolean;
        nonFinite: boolean;
        nonFiniteReason: string | null;
      };

      if (stats.nonFinite) {
        return {
          ok: false,
          opsCount: stats.totalOps,
          durationMs,
          error: stats.nonFiniteReason ?? 'Non-finite draw coordinate in render hook',
        };
      }
      if (stats.overflow || stats.totalOps > CAPS.MAX_DRAW_OPS_PER_LAYER) {
        return {
          ok: false,
          opsCount: stats.totalOps,
          durationMs,
          error: `Render draw ops exceeded ${CAPS.MAX_DRAW_OPS_PER_LAYER} (${stats.totalOps})`,
        };
      }
      return { ok: true, opsCount: stats.totalOps, durationMs };
    } catch (err) {
      const durationMs = performance.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      disposeLocals();
      if (/out of memory|memory/i.test(msg)) this.rebuildAfterFatal();
      return { ok: false, opsCount: 0, durationMs, error: msg };
    } finally {
      disposeLocals();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeRuntimeHandles();
    this.loadedSources.clear();
    this.layerHooks.clear();
  }
}
