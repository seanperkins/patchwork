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
const PER_LAYER_MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
const SMALL_LOAD_THRESHOLD_BYTES = 1024 * 1024;
const GROWTH_ATTRIBUTION_THRESHOLD_BYTES = 64 * 1024;
const MAX_STACK_BYTES = 512 * 1024;

const HARDEN_REALM_JS = `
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

  const seen = new Set();
  const queue = [
    globalThis,
    blocked,
    Object.getPrototypeOf([][Symbol.iterator]()),
    Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())),
    Object.getPrototypeOf(''[Symbol.iterator]()),
    Object.getPrototypeOf((new Map())[Symbol.iterator]()),
    Object.getPrototypeOf((new Set())[Symbol.iterator]()),
    Object.getPrototypeOf((function*() {})()),
    Object.getPrototypeOf((async function*() {})()),
    Object.getPrototypeOf(Uint8Array.prototype),
    Object.getPrototypeOf(Uint8Array),
  ];
  for (let i = 0; i < ctors.length; i++) {
    if (ctors[i]) queue.push(ctors[i]);
  }

  while (queue.length > 0) {
    const obj = queue.pop();
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) continue;
    if (seen.has(obj)) continue;
    seen.add(obj);

    const proto = Object.getPrototypeOf(obj);
    if (proto) queue.push(proto);

    const names = Object.getOwnPropertyNames(obj);
    for (let i = 0; i < names.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(obj, names[i]);
      if (!desc) continue;
      if ('value' in desc) {
        const v = desc.value;
        if (v && (typeof v === 'object' || typeof v === 'function')) queue.push(v);
      }
      if (desc.get) queue.push(desc.get);
      if (desc.set) queue.push(desc.set);
    }
    const syms = Object.getOwnPropertySymbols(obj);
    for (let i = 0; i < syms.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(obj, syms[i]);
      if (!desc) continue;
      if ('value' in desc) {
        const v = desc.value;
        if (v && (typeof v === 'object' || typeof v === 'function')) queue.push(v);
      }
      if (desc.get) queue.push(desc.get);
      if (desc.set) queue.push(desc.set);
    }

    Object.freeze(obj);
  }
})();
`;

const BOOTSTRAP_HARNESS_JS = `
(function() {
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _ObjectKeys = Object.keys;
  const _ObjectCreate = Object.create;
  const _ArrayIsArray = Array.isArray;
  const _NumberIsFinite = Number.isFinite;
  const _MathImul = Math.imul;
  const _String = String;
  const _charCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);

  let modExports = {};
  let baseWorld = null;
  let prngState = undefined;
  let baseSeed = 0x50415443;
  let idSeq = 0;

  function hashString(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      h = _MathImul(h ^ _charCodeAt(str, i), 2654435761) >>> 0;
    }
    return h || 1;
  }

  function nextRandom(layerId) {
    let a = prngState;
    if (a === undefined) {
      a = hashString(layerId, baseSeed);
    }
    a = (a + 0x6d2b79f5) | 0;
    let t = _MathImul(a ^ (a >>> 15), 1 | a);
    t = (t + _MathImul(t ^ (t >>> 7), 61 | t)) ^ t;
    prngState = a;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function cloneVal(v) {
    if (v === null || typeof v !== 'object') return v;
    if (_ArrayIsArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = cloneVal(v[i]);
      return out;
    }
    const out = {};
    const keys = _ObjectKeys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      out[k] = cloneVal(v[k]);
    }
    return out;
  }

  function checkFiniteArg(val) {
    return typeof val === 'number' && _NumberIsFinite(val);
  }

  function setWorld(worldJson, seedVal) {
    baseWorld = _JSONParse(worldJson);
    if (typeof seedVal === 'number') {
      baseSeed = seedVal >>> 0;
      prngState = undefined;
    }
  }

  function registerLayerExports(exp) {
    modExports = exp || {};
    const present = [];
    const hooks = ['setup', 'beforeMove', 'update', 'cleanup'];
    for (let i = 0; i < hooks.length; i++) {
      if (typeof modExports[hooks[i]] === 'function') present[present.length] = hooks[i];
    }
    return _JSONStringify(present);
  }

  function runHook(layerId, hookName, dt, inputsJson) {
    if (!modExports || typeof modExports[hookName] !== 'function') {
      return _JSONStringify({ ok: true, skipped: true, commands: [] });
    }
    if (!baseWorld) {
      return _JSONStringify({ ok: false, error: 'World snapshot not initialized', commands: [] });
    }

    const view = cloneVal(baseWorld);
    if (!view.state[layerId] || typeof view.state[layerId] !== 'object') {
      view.state[layerId] = {};
    }
    const origStateStr = _JSONStringify(view.state[layerId]);

    const origPlayers = _ObjectCreate(null);
    const pKeys = _ObjectKeys(view.players);
    for (let i = 0; i < pKeys.length; i++) {
      const pid = pKeys[i];
      const p = view.players[pid];
      origPlayers[pid] = {
        x: p.x,
        y: p.y,
        vx: p.vx,
        vy: p.vy,
        facing: p.facing,
        tagsStr: _JSONStringify(p.tags || {}),
      };
    }

    const origOwned = _ObjectCreate(null);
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
          dataStr: _JSONStringify(e.data || {}),
          ref: e,
        };
      }
    }

    const commands = [];
    let nonFiniteError = null;

    function pushCmd(entry) {
      commands[commands.length] = entry;
    }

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
        pushCmd({ cmd: 'spawn', id, entity: partial });
        return id;
      },
      despawn(entityId) {
        pushCmd({ cmd: 'despawn', id: _String(entityId) });
      },
      addSurface(partial) {
        const id = 's_' + layerId + '_' + view.tick + '_' + (++idSeq);
        checkOptionalFiniteObj(partial, ['x', 'y', 'w', 'h'], 'addSurface');
        pushCmd({ cmd: 'addSurface', id, surface: partial });
        return id;
      },
      removeSurface(surfaceId) {
        pushCmd({ cmd: 'removeSurface', id: _String(surfaceId) });
      },
      setArenaMod(partial) {
        checkOptionalFiniteObj(partial, ['gravity', 'drag'], 'setArenaMod');
        pushCmd({ cmd: 'setArenaMod', mod: partial });
      },
      clearArenaMod() {
        pushCmd({ cmd: 'clearArenaMod' });
      },
      setPlayerMod(playerId, partial) {
        checkOptionalFiniteObj(partial, ['speedMult', 'radiusMult'], 'setPlayerMod');
        pushCmd({ cmd: 'setPlayerMod', playerId: _String(playerId), mod: partial });
      },
      clearPlayerMod(playerId) {
        pushCmd({ cmd: 'clearPlayerMod', playerId: playerId !== undefined ? _String(playerId) : undefined });
      },
      setHud(key, text, color, align) {
        pushCmd({ cmd: 'setHud', key: _String(key), text, color, align });
      },
      clearHud(key) {
        pushCmd({ cmd: 'clearHud', key: _String(key) });
      },
      emit(eventType, payload) {
        pushCmd({ cmd: 'emit', eventType: _String(eventType), payload });
      },
      sfx(spec) {
        pushCmd({ cmd: 'sfx', spec });
      },
      particles(x, y, opts) {
        if (!checkFiniteArg(x) || !checkFiniteArg(y)) flagNonFinite('Non-finite particles coordinates');
        checkOptionalFiniteObj(opts, ['count', 'speed', 'spread', 'size', 'life'], 'particles');
        pushCmd({ cmd: 'particles', x, y, opts });
      },
      shake(intensity, ms) {
        if (!checkFiniteArg(intensity) || !checkFiniteArg(ms)) flagNonFinite('Non-finite shake arguments');
        pushCmd({ cmd: 'shake', intensity, ms });
      },
      banner(text, color) {
        pushCmd({ cmd: 'banner', text, color });
      },
      damage(playerId, amount, sourceId) {
        if (!checkFiniteArg(amount)) flagNonFinite('Non-finite api.damage amount');
        pushCmd({ cmd: 'damage', playerId: _String(playerId), amount, sourceId: sourceId ?? null });
      },
      heal(playerId, amount) {
        if (!checkFiniteArg(amount)) flagNonFinite('Non-finite api.heal amount');
        pushCmd({ cmd: 'heal', playerId: _String(playerId), amount });
      },
      score(playerId, delta) {
        if (!checkFiniteArg(delta)) flagNonFinite('Non-finite api.score delta');
        pushCmd({ cmd: 'score', playerId: _String(playerId), delta });
      },
      playersInRadius(x, y, r) {
        if (!checkFiniteArg(x) || !checkFiniteArg(y) || !checkFiniteArg(r) || r < 0) return [];
        const rSq = r * r;
        const hits = [];
        const ids = _ObjectKeys(view.players);
        for (let i = 0; i < ids.length; i++) {
          const p = view.players[ids[i]];
          if (!p || !p.alive) continue;
          const dx = p.x - x;
          const dy = p.y - y;
          if (dx * dx + dy * dy <= rSq) hits[hits.length] = p;
        }
        return hits;
      },
      random() {
        return nextRandom(layerId);
      },
    };

    const inputs = inputsJson ? _JSONParse(inputsJson) : {};
    const origInputsStr = hookName === 'beforeMove' ? _JSONStringify(inputs) : '';

    if (hookName === 'setup' || hookName === 'cleanup') {
      modExports[hookName](view, api);
    } else {
      modExports[hookName](view, dt, inputs, api);
    }

    if (nonFiniteError) {
      return _JSONStringify({ ok: false, nonFinite: true, error: nonFiniteError, commands: [] });
    }

    const finalState = api.state !== undefined ? api.state : view.state[layerId];
    const finalStateStr = _JSONStringify(finalState);
    const stateChanged = finalStateStr !== origStateStr;

    let playerDeltas = null;
    for (let i = 0; i < pKeys.length; i++) {
      const pid = pKeys[i];
      const p = view.players[pid];
      if (!p || typeof p !== 'object') continue;
      const orig = origPlayers[pid];
      if (!checkFiniteArg(p.x) || !checkFiniteArg(p.y) || !checkFiniteArg(p.vx) || !checkFiniteArg(p.vy) || !checkFiniteArg(p.facing)) {
        return _JSONStringify({ ok: false, nonFinite: true, error: 'Non-finite player numeric field for ' + pid, commands: [] });
      }
      const delta = {};
      let changed = false;
      if (p.x !== orig.x) { delta.x = p.x; changed = true; }
      if (p.y !== orig.y) { delta.y = p.y; changed = true; }
      if (p.vx !== orig.vx) { delta.vx = p.vx; changed = true; }
      if (p.vy !== orig.vy) { delta.vy = p.vy; changed = true; }
      if (p.facing !== orig.facing) { delta.facing = p.facing; changed = true; }
      const tagsStr = _JSONStringify(p.tags);
      if (tagsStr !== orig.tagsStr) { delta.tags = p.tags; changed = true; }
      if (changed) {
        if (!playerDeltas) playerDeltas = {};
        playerDeltas[pid] = delta;
      }
    }

    let ownedEntityDeltas = null;
    const ownedIds = _ObjectKeys(origOwned);
    for (let i = 0; i < ownedIds.length; i++) {
      const eid = ownedIds[i];
      const orig = origOwned[eid];
      const e = orig.ref;
      if (!checkFiniteArg(e.x) || !checkFiniteArg(e.y) || !checkFiniteArg(e.vx) || !checkFiniteArg(e.vy) || !checkFiniteArg(e.angle)) {
        return _JSONStringify({ ok: false, nonFinite: true, error: 'Non-finite entity numeric field for ' + eid, commands: [] });
      }
      const delta = { id: eid };
      let changed = false;
      if (e.x !== orig.x) { delta.x = e.x; changed = true; }
      if (e.y !== orig.y) { delta.y = e.y; changed = true; }
      if (e.vx !== orig.vx) { delta.vx = e.vx; changed = true; }
      if (e.vy !== orig.vy) { delta.vy = e.vy; changed = true; }
      if (e.angle !== orig.angle) { delta.angle = e.angle; changed = true; }
      if (e.color !== orig.color) { delta.color = e.color; changed = true; }
      const dataStr = _JSONStringify(e.data);
      if (dataStr !== orig.dataStr) { delta.data = e.data; changed = true; }
      if (changed) {
        if (!ownedEntityDeltas) ownedEntityDeltas = [];
        ownedEntityDeltas[ownedEntityDeltas.length] = delta;
      }
    }

    let finalInputs = undefined;
    if (hookName === 'beforeMove') {
      const nextInputsStr = _JSONStringify(inputs);
      if (nextInputsStr !== origInputsStr) {
        const inpIds = _ObjectKeys(inputs);
        for (let i = 0; i < inpIds.length; i++) {
          const inp = inputs[inpIds[i]];
          if (inp && typeof inp === 'object') {
            if (inp.aimX !== undefined && !checkFiniteArg(inp.aimX)) {
              return _JSONStringify({ ok: false, nonFinite: true, error: 'Non-finite inputs.aimX', commands: [] });
            }
            if (inp.aimY !== undefined && !checkFiniteArg(inp.aimY)) {
              return _JSONStringify({ ok: false, nonFinite: true, error: 'Non-finite inputs.aimY', commands: [] });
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

    return _JSONStringify(out);
  }

  return { setWorld, registerLayerExports, runHook };
})();
`;

const RENDER_HARNESS_JS = `
(function() {
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _ObjectKeys = Object.keys;
  ${QUICKJS_CTX_RECORDER_SOURCE}
  return function runRenderModule(mod, worldJson, layerId, maxOps) {
    const world = _JSONParse(worldJson);
    const layerState = world.layerState || {};
    delete world.layerState;
    const local = {
      playerId: _ObjectKeys(world.players)[0] || '',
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
    return _JSONStringify(rec.getStats());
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

interface LayerIsolate {
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  setWorldFn: QuickJSHandle;
  registerLayerFn: QuickJSHandle;
  runHookFn: QuickJSHandle;
  hooks: Set<ServerHookName>;
  syncedWorldVersion: number;
  syncedRngGeneration: number;
  lastMemoryBytes: number;
}

function formatErrorHandle(
  runtime: QuickJSRuntime,
  vm: QuickJSContext,
  errHandle: QuickJSHandle,
): string {
  try {
    if (vm.typeof(errHandle) === 'string') {
      return vm.getString(errHandle);
    }
    const { result: dumped, interrupted, memoryLimitExceeded } = withRuntimeInterrupt(
      runtime,
      25,
      () => vm.dump(errHandle),
    );
    if (interrupted) return 'QuickJS execution error (error formatting interrupted)';
    if (memoryLimitExceeded) return 'InternalError: out of memory (exceeded 32 MB memory limit)';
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

function getRuntimeMemoryBytes(runtime: QuickJSRuntime): number {
  const dump = runtime.dumpMemoryUsage();
  const match = /memory used\s+\d+\s+(\d+)/.exec(dump);
  return match !== null ? Number(match[1]) : 0;
}

function checkMemoryUsageExceeded(runtime: QuickJSRuntime, limitBytes = MEMORY_LIMIT_BYTES): boolean {
  return getRuntimeMemoryBytes(runtime) > limitBytes;
}

function withRuntimeInterrupt<T>(
  runtime: QuickJSRuntime,
  timeoutMs: number,
  fn: () => T,
  memoryLimitBytes = MEMORY_LIMIT_BYTES,
): { result: T; interrupted: boolean; memoryLimitExceeded: boolean } {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  let ticks = 0;
  let interrupted = false;
  let memoryLimitExceeded = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      interrupted = true;
      return true;
    }
    ticks += 1;
    if (ticks % 2 === 1 && checkMemoryUsageExceeded(runtime, memoryLimitBytes)) {
      memoryLimitExceeded = true;
      return true;
    }
    return false;
  });
  try {
    return { result: fn(), interrupted, memoryLimitExceeded };
  } finally {
    runtime.removeInterruptHandler();
  }
}

function disposeIsolate(iso: LayerIsolate): void {
  iso.setWorldFn.dispose();
  iso.registerLayerFn.dispose();
  iso.runHookFn.dispose();
  iso.vm.dispose();
  iso.runtime.dispose();
}

export class QuickJsSandbox {
  private readonly qjs: QuickJSWASMModule;
  private readonly isolates = new Map<string, LayerIsolate>();
  private lastWorldJson: string | null = null;
  private worldVersion = 0;
  private rngSeed: number | undefined;
  private rngGeneration = 0;
  private disposed = false;

  constructor(qjs: QuickJSWASMModule) {
    this.qjs = qjs;
  }

  static async create(): Promise<QuickJsSandbox> {
    const qjs = await getQuickJS();
    return new QuickJsSandbox(qjs);
  }

  getAggregateMemoryBytes(): number {
    let total = 0;
    for (const iso of this.isolates.values()) {
      total += iso.lastMemoryBytes;
    }
    return total;
  }

  private getOtherIsolatesMemoryBytes(excludeLayerId: string): number {
    let total = 0;
    for (const [id, iso] of this.isolates.entries()) {
      if (id !== excludeLayerId) total += iso.lastMemoryBytes;
    }
    return total;
  }

  private findLargestIsolateId(): string | null {
    let largestId: string | null = null;
    let largestBytes = -1;
    for (const [id, iso] of this.isolates.entries()) {
      if (iso.lastMemoryBytes > largestBytes) {
        largestBytes = iso.lastMemoryBytes;
        largestId = id;
      }
    }
    return largestId;
  }

  private createLayerIsolate(): LayerIsolate {
    const runtime = this.qjs.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(MAX_STACK_BYTES);
    const vm = runtime.newContext();

    let setWorldFn: QuickJSHandle | undefined;
    let registerLayerFn: QuickJSHandle | undefined;
    let runHookFn: QuickJSHandle | undefined;

    try {
      const harnessRes = vm.evalCode(BOOTSTRAP_HARNESS_JS, 'patchwork-harness.js');
      if (harnessRes.error) {
        const msg = formatErrorHandle(runtime, vm, harnessRes.error);
        harnessRes.error.dispose();
        throw new Error(`Failed to bootstrap QuickJS harness: ${msg}`);
      }
      const harnessObj = harnessRes.value;
      setWorldFn = vm.getProp(harnessObj, 'setWorld');
      registerLayerFn = vm.getProp(harnessObj, 'registerLayerExports');
      runHookFn = vm.getProp(harnessObj, 'runHook');
      harnessObj.dispose();

      const hardenRes = vm.evalCode(HARDEN_REALM_JS, 'patchwork-harden.js');
      if (hardenRes.error) {
        const msg = formatErrorHandle(runtime, vm, hardenRes.error);
        hardenRes.error.dispose();
        throw new Error(`Failed to harden QuickJS realm: ${msg}`);
      }
      hardenRes.value.dispose();

      return {
        runtime,
        vm,
        setWorldFn,
        registerLayerFn,
        runHookFn,
        hooks: new Set<ServerHookName>(),
        syncedWorldVersion: -1,
        syncedRngGeneration: -1,
        lastMemoryBytes: getRuntimeMemoryBytes(runtime),
      };
    } catch (err) {
      setWorldFn?.dispose();
      registerLayerFn?.dispose();
      runHookFn?.dispose();
      vm.dispose();
      runtime.dispose();
      throw err;
    }
  }

  loadLayer(
    layerId: string,
    serverCode: string,
    timeoutMs = 50,
    opts?: { allowEvictOther?: boolean },
  ): { evictedLayerIds: string[] } {
    if (this.disposed) throw new Error('QuickJsSandbox is disposed');
    this.unloadLayer(layerId);

    const allowEvictOther = opts?.allowEvictOther ?? false;
    const evictedLayerIds: string[] = [];

    if (allowEvictOther) {
      while (
        this.isolates.size > 0 &&
        this.getOtherIsolatesMemoryBytes(layerId) > MEMORY_LIMIT_BYTES - SMALL_LOAD_THRESHOLD_BYTES
      ) {
        const largestId = this.findLargestIsolateId();
        if (!largestId) break;
        this.unloadLayer(largestId);
        evictedLayerIds.push(largestId);
      }
    }

    const iso = this.createLayerIsolate();
    let exportsHandle: QuickJSHandle | undefined;
    try {
      let otherBytes = this.getOtherIsolatesMemoryBytes(layerId);
      const remainingBytes = Math.max(0, MEMORY_LIMIT_BYTES - otherBytes);
      const effectiveLimit = Math.min(PER_LAYER_MEMORY_LIMIT_BYTES, remainingBytes);
      iso.runtime.setMemoryLimit(Math.max(1024 * 1024, effectiveLimit));

      const wrapped = `(function() {
        const exports = {};
        const module = { exports };
        ${serverCode}
        return module.exports;
      })()`;

      const { result: evalRes, memoryLimitExceeded } = withRuntimeInterrupt(
        iso.runtime,
        timeoutMs,
        () => iso.vm.evalCode(wrapped, `layer:${layerId}.cjs`),
        effectiveLimit,
      );

      if (evalRes.error) {
        const rawMsg = formatErrorHandle(iso.runtime, iso.vm, evalRes.error);
        evalRes.error.dispose();
        throw new Error(
          memoryLimitExceeded
            ? 'InternalError: out of memory (exceeded memory limit)'
            : rawMsg,
        );
      }

      exportsHandle = evalRes.value;
      const { result: regRes } = withRuntimeInterrupt(
        iso.runtime,
        timeoutMs,
        () => iso.vm.callFunction(iso.registerLayerFn, iso.vm.undefined, exportsHandle!),
        effectiveLimit,
      );
      exportsHandle.dispose();
      exportsHandle = undefined;

      if (regRes.error) {
        const msg = formatErrorHandle(iso.runtime, iso.vm, regRes.error);
        regRes.error.dispose();
        throw new Error(msg);
      }

      const presentJson = iso.vm.getString(regRes.value);
      regRes.value.dispose();

      iso.lastMemoryBytes = getRuntimeMemoryBytes(iso.runtime);
      if (iso.lastMemoryBytes > PER_LAYER_MEMORY_LIMIT_BYTES) {
        throw new Error('InternalError: out of memory (exceeded 8 MB per-layer memory limit)');
      }
      if (otherBytes + iso.lastMemoryBytes > MEMORY_LIMIT_BYTES) {
        if (allowEvictOther && iso.lastMemoryBytes <= SMALL_LOAD_THRESHOLD_BYTES) {
          while (
            this.isolates.size > 0 &&
            otherBytes + iso.lastMemoryBytes > MEMORY_LIMIT_BYTES
          ) {
            const largestId = this.findLargestIsolateId();
            if (!largestId) break;
            this.unloadLayer(largestId);
            evictedLayerIds.push(largestId);
            otherBytes = this.getOtherIsolatesMemoryBytes(layerId);
          }
        }
        if (otherBytes + iso.lastMemoryBytes > MEMORY_LIMIT_BYTES) {
          throw new Error('InternalError: out of memory (exceeded 32 MB aggregate room memory limit)');
        }
      }

      iso.hooks = new Set(JSON.parse(presentJson) as ServerHookName[]);
      this.isolates.set(layerId, iso);
      return { evictedLayerIds };
    } catch (err) {
      exportsHandle?.dispose();
      disposeIsolate(iso);
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  hasHook(layerId: string, hook: ServerHookName): boolean {
    return this.isolates.get(layerId)?.hooks.has(hook) ?? false;
  }

  unloadLayer(layerId: string): void {
    const iso = this.isolates.get(layerId);
    if (!iso) return;
    this.isolates.delete(layerId);
    disposeIsolate(iso);
  }

  setWorldSnapshot(world: World, rngSeed?: number): void {
    if (this.disposed) throw new Error('QuickJsSandbox is disposed');
    const stripped = stripPlayerNamesForServerView(world);
    this.lastWorldJson = JSON.stringify(stripped);
    this.worldVersion += 1;
    if (rngSeed !== undefined) {
      this.rngSeed = rngSeed;
      this.rngGeneration += 1;
    }
  }

  private syncWorldIntoIsolate(iso: LayerIsolate, timeoutMs: number): void {
    if (this.lastWorldJson === null) {
      throw new Error('World snapshot not initialized');
    }
    const needsWorld = iso.syncedWorldVersion !== this.worldVersion;
    const needsSeed = this.rngSeed !== undefined && iso.syncedRngGeneration !== this.rngGeneration;
    if (!needsWorld && !needsSeed) return;

    let jsonHandle: QuickJSHandle | undefined;
    let seedHandle: QuickJSHandle | undefined;
    try {
      jsonHandle = iso.vm.newString(this.lastWorldJson);
      if (needsSeed && this.rngSeed !== undefined) {
        seedHandle = iso.vm.newNumber(this.rngSeed);
      }
      const { result: res, memoryLimitExceeded } = withRuntimeInterrupt(
        iso.runtime,
        timeoutMs,
        () =>
          iso.vm.callFunction(
            iso.setWorldFn,
            iso.vm.undefined,
            jsonHandle!,
            seedHandle ?? iso.vm.undefined,
          ),
      );
      if (res.error) {
        const rawMsg = formatErrorHandle(iso.runtime, iso.vm, res.error);
        res.error.dispose();
        throw new Error(
          memoryLimitExceeded
            ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
            : `Failed to set world snapshot: ${rawMsg}`,
        );
      }
      res.value.dispose();
      iso.syncedWorldVersion = this.worldVersion;
      if (needsSeed) iso.syncedRngGeneration = this.rngGeneration;
    } finally {
      jsonHandle?.dispose();
      seedHandle?.dispose();
    }
  }

  runHook(
    layerId: string,
    hook: ServerHookName,
    args: {
      dt?: number;
      inputs?: Record<string, HookPlayerInput>;
      timeoutMs: number;
      allowEvictOther?: boolean;
    },
  ): HookExecResult {
    if (this.disposed) {
      return { ok: false, durationMs: 0, error: 'QuickJsSandbox is disposed', commands: [] };
    }
    const iso = this.isolates.get(layerId);
    if (!iso || !iso.hooks.has(hook)) {
      return { ok: true, skipped: true, durationMs: 0, commands: [] };
    }

    const allowEvictOther = args.allowEvictOther ?? true;
    const prevMem = iso.lastMemoryBytes;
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
      const otherBytes = this.getOtherIsolatesMemoryBytes(layerId);
      const remainingBytes = Math.max(0, MEMORY_LIMIT_BYTES - otherBytes);
      const effectiveLimit = Math.min(PER_LAYER_MEMORY_LIMIT_BYTES, remainingBytes);
      iso.runtime.setMemoryLimit(Math.max(1024 * 1024, effectiveLimit));

      this.syncWorldIntoIsolate(iso, args.timeoutMs);

      idHandle = iso.vm.newString(layerId);
      hookHandle = iso.vm.newString(hook);
      dtHandle = iso.vm.newNumber(args.dt ?? 0);
      if (args.inputs) {
        inputsHandle = iso.vm.newString(JSON.stringify(args.inputs));
      }

      const { result: res, memoryLimitExceeded } = withRuntimeInterrupt(
        iso.runtime,
        args.timeoutMs,
        () =>
          iso.vm.callFunction(
            iso.runHookFn,
            iso.vm.undefined,
            idHandle!,
            hookHandle!,
            dtHandle!,
            inputsHandle ?? iso.vm.undefined,
          ),
        effectiveLimit,
      );

      const durationMs = performance.now() - t0;

      if (res.error) {
        const rawMsg = formatErrorHandle(iso.runtime, iso.vm, res.error);
        res.error.dispose();
        const isOom = memoryLimitExceeded || /out of memory/i.test(rawMsg);
        const msg = isOom
          ? 'InternalError: out of memory (exceeded memory limit)'
          : rawMsg;
        iso.lastMemoryBytes = getRuntimeMemoryBytes(iso.runtime);
        const growth = iso.lastMemoryBytes - prevMem;
        disposeLocals();
        if (isOom) {
          const largestId = this.findLargestIsolateId();
          const blameOther =
            allowEvictOther &&
            iso.lastMemoryBytes <= PER_LAYER_MEMORY_LIMIT_BYTES &&
            growth < GROWTH_ATTRIBUTION_THRESHOLD_BYTES &&
            remainingBytes < 4 * 1024 * 1024 &&
            largestId !== null &&
            largestId !== layerId;
          const culpritId = blameOther ? largestId : layerId;
          this.unloadLayer(culpritId);
          return {
            ok: false,
            durationMs,
            error: msg,
            oomEvictedLayerId: culpritId,
            commands: [],
          };
        }
        return { ok: false, durationMs, error: msg, commands: [] };
      }

      const outJson = iso.vm.getString(res.value);
      res.value.dispose();
      disposeLocals();

      iso.lastMemoryBytes = getRuntimeMemoryBytes(iso.runtime);
      const growth = iso.lastMemoryBytes - prevMem;

      if (iso.lastMemoryBytes > PER_LAYER_MEMORY_LIMIT_BYTES) {
        this.unloadLayer(layerId);
        return {
          ok: false,
          durationMs,
          error: 'InternalError: out of memory (exceeded 8 MB per-layer memory limit)',
          oomEvictedLayerId: layerId,
          commands: [],
        };
      }

      let oomEvictedLayerId: string | undefined;
      if (otherBytes + iso.lastMemoryBytes > MEMORY_LIMIT_BYTES) {
        const blameSelf = !allowEvictOther || growth >= GROWTH_ATTRIBUTION_THRESHOLD_BYTES;
        const culpritId = blameSelf ? layerId : (this.findLargestIsolateId() ?? layerId);
        this.unloadLayer(culpritId);
        if (culpritId === layerId) {
          return {
            ok: false,
            durationMs,
            error: 'InternalError: out of memory (exceeded 32 MB aggregate room memory limit)',
            oomEvictedLayerId: layerId,
            commands: [],
          };
        }
        oomEvictedLayerId = culpritId;
      }

      const parsed = JSON.parse(outJson) as RawHookPayload;
      return {
        ok: parsed.ok,
        skipped: parsed.skipped,
        nonFinite: parsed.nonFinite,
        error: parsed.error,
        oomEvictedLayerId,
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
        this.unloadLayer(layerId);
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

    const runtime = this.qjs.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(MAX_STACK_BYTES);
    const vm = runtime.newContext();

    let renderRunnerFn: QuickJSHandle | undefined;
    let modHandle: QuickJSHandle | undefined;
    let worldHandle: QuickJSHandle | undefined;
    let idHandle: QuickJSHandle | undefined;
    let maxOpsHandle: QuickJSHandle | undefined;

    try {
      const renderRes = vm.evalCode(RENDER_HARNESS_JS, 'patchwork-render-harness.js');
      if (renderRes.error) {
        const msg = formatErrorHandle(runtime, vm, renderRes.error);
        renderRes.error.dispose();
        return { ok: false, opsCount: 0, durationMs: 0, error: msg };
      }
      renderRunnerFn = renderRes.value;

      const hardenRes = vm.evalCode(HARDEN_REALM_JS, 'patchwork-harden.js');
      if (hardenRes.error) {
        const msg = formatErrorHandle(runtime, vm, hardenRes.error);
        hardenRes.error.dispose();
        return { ok: false, opsCount: 0, durationMs: 0, error: msg };
      }
      hardenRes.value.dispose();

      const wrapped = `(function() {
        const exports = {};
        const module = { exports };
        ${renderTestCode}
        return module.exports;
      })()`;

      const { result: loadRes, memoryLimitExceeded: loadOom } = withRuntimeInterrupt(
        runtime,
        timeoutMs,
        () => vm.evalCode(wrapped, `render:${layerId}.cjs`),
      );
      if (loadRes.error) {
        const rawMsg = formatErrorHandle(runtime, vm, loadRes.error);
        loadRes.error.dispose();
        const msg = loadOom
          ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
          : rawMsg;
        return { ok: false, opsCount: 0, durationMs: 0, error: msg };
      }
      modHandle = loadRes.value;

      const worldJson = JSON.stringify(buildClientRenderWorldView(world, layerId));
      worldHandle = vm.newString(worldJson);
      idHandle = vm.newString(layerId);
      maxOpsHandle = vm.newNumber(CAPS.MAX_DRAW_OPS_PER_LAYER);

      const t0 = performance.now();
      const { result: callRes, memoryLimitExceeded } = withRuntimeInterrupt(
        runtime,
        timeoutMs,
        () =>
          vm.callFunction(
            renderRunnerFn!,
            vm.undefined,
            modHandle!,
            worldHandle!,
            idHandle!,
            maxOpsHandle!,
          ),
      );
      const durationMs = performance.now() - t0;

      if (callRes.error) {
        const rawMsg = formatErrorHandle(runtime, vm, callRes.error);
        callRes.error.dispose();
        const msg = memoryLimitExceeded
          ? 'InternalError: out of memory (exceeded 32 MB memory limit)'
          : rawMsg;
        return { ok: false, opsCount: 0, durationMs, error: msg };
      }

      const statsJson = vm.getString(callRes.value);
      callRes.value.dispose();

      if (checkMemoryUsageExceeded(runtime)) {
        return {
          ok: false,
          opsCount: 0,
          durationMs,
          error: 'InternalError: out of memory (exceeded 32 MB memory limit)',
        };
      }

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
      return {
        ok: false,
        opsCount: 0,
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      modHandle?.dispose();
      worldHandle?.dispose();
      idHandle?.dispose();
      maxOpsHandle?.dispose();
      renderRunnerFn?.dispose();
      vm.dispose();
      runtime.dispose();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const iso of this.isolates.values()) {
      disposeIsolate(iso);
    }
    this.isolates.clear();
  }
}
