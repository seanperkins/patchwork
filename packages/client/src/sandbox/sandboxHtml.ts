import { ALLOWED_DRAW_PROPS, CAPS } from '@patchwork/shared';
import type { DrawOp, LayerBundlePayload, World } from '@patchwork/shared';

export const drawArguments = {
  save: [], restore: [], translate: ['x', 'y'], rotate: ['angle'], scale: ['x', 'y'],
  beginPath: [], closePath: [], moveTo: ['x', 'y'], lineTo: ['x', 'y'],
  arc: ['x', 'y', 'r', 'start', 'end', 'ccw'],
  ellipse: ['x', 'y', 'rx', 'ry', 'rot', 'start', 'end', 'ccw'],
  rect: ['x', 'y', 'w', 'h'], roundRect: ['x', 'y', 'w', 'h', 'radii'],
  quadraticCurveTo: ['cpx', 'cpy', 'x', 'y'],
  bezierCurveTo: ['cp1x', 'cp1y', 'cp2x', 'cp2y', 'x', 'y'],
  fill: [], stroke: [], clip: [],
  fillRect: ['x', 'y', 'w', 'h'], strokeRect: ['x', 'y', 'w', 'h'], clearRect: ['x', 'y', 'w', 'h'],
  fillText: ['text', 'x', 'y', 'maxWidth'], strokeText: ['text', 'x', 'y', 'maxWidth'],
  setLineDash: ['segments'],
} satisfies Record<Exclude<DrawOp['op'], 'set'>, string[]>;

type DrawFormats = Readonly<Record<string, readonly string[]>>;

export function validateDrawOp(
  raw: unknown, formats: DrawFormats, properties: ReadonlySet<string>,
): DrawOp | undefined {
  if (!raw || typeof raw !== 'object') return;
  const command = raw as Record<string, unknown>;
  const op = command.op;
  if (typeof op !== 'string') return;
  if (op === 'set') {
    const { prop, value } = command;
    if (typeof prop !== 'string' || !properties.has(prop)) return;
    if (['globalAlpha', 'lineWidth', 'shadowBlur'].includes(prop)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      return { op, prop, value: prop === 'shadowBlur' ? Math.min(16, Math.max(0, value)) : value };
    }
    if (typeof value !== 'string' || value.length > 256) return;
    return { op, prop, value };
  }
  if (!Object.hasOwn(formats, op)) return;
  const output: Record<string, unknown> = { op };
  for (const key of formats[op]) {
    const value = command[key];
    if (value === undefined && (key === 'ccw' || key === 'maxWidth')) continue;
    if (key === 'ccw') {
      if (typeof value !== 'boolean') return;
    } else if (key === 'text') {
      if (typeof value !== 'string') return;
      output[key] = value.slice(0, 512);
      continue;
    } else if (key === 'segments' || (key === 'radii' && Array.isArray(value))) {
      if (!Array.isArray(value)) return;
      const length = value.length;
      if (key === 'radii' ? length < 1 || length > 4 : length > 32) return;
      const copy: number[] = [];
      for (let i = 0; i < length; i++) {
        const entry: unknown = value[i];
        if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) return;
        copy.push(entry);
      }
      output[key] = copy;
      continue;
    } else if (typeof value !== 'number' || !Number.isFinite(value) ||
               (['r', 'rx', 'ry', 'radii'].includes(key) && value < 0)) {
      return;
    }
    output[key] = value;
  }
  return output as DrawOp;
}

export interface RenderLocal {
  playerId: string;
  time: number;
  dt: number;
  width: number;
  height: number;
  mouseX: number;
  mouseY: number;
}

export interface RenderedLayer {
  layerId: string;
  version: number;
  bg: DrawOp[];
  fg: DrawOp[];
}

export interface LoadKey {
  connectionId: number;
  stackRevision: number;
  loadId: number;
}

export type RenderSource = Pick<LayerBundlePayload, 'layerId' | 'version' | 'clientCode'>;
export type LoadRequest = LoadKey & { type: 'load'; layers: RenderSource[] };
type RenderWorld = Pick<World, 'arena' | 'players' | 'entities' | 'surfaces' | 'tick' | 'time' | 'round' | 'state'>;
export type RenderRequest = LoadKey & { type: 'render'; frameId: number; world: RenderWorld; local: RenderLocal };
type WorkerRequest = LoadRequest | RenderRequest;
type SupervisorRequest = WorkerRequest | { type: 'visibility'; hidden: boolean };
type Marker = Pick<RenderSource, 'layerId' | 'version'> & { frameId: number; phase: 'import' | 'render' };
type Completion = { type: 'loaded' } | { type: 'rendered'; frameId: number; layers: RenderedLayer[] };
type Failure = Pick<RenderSource, 'layerId' | 'version'> & { type: 'layer_error'; message: string };
type WorkerReply = Completion | Failure | (Marker & { type: 'layer_start' | 'layer_end' });
export type SupervisorReply = LoadKey & (Completion | Failure | { type: 'fallback' });

export interface WorkerEndpoint {
  postMessage(message: WorkerRequest): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

// Both functions are serialized into isolated browser contexts and close over no module bindings.
export function startSandboxSupervisor(scope: Window, openWorker: () => WorkerEndpoint): void {
  let target: LoadRequest | undefined;
  let worker: WorkerEndpoint | undefined;
  let active: Marker | undefined;
  let pending: 'import' | 'render' | undefined;
  let frameId = 0;
  let retries = 0;
  let hidden = false;
  let timer: number | undefined;
  let started = 0;
  let remaining = 0;
  const quarantined = new Map<string, Set<number>>();

  function reply(message: Completion | Failure | { type: 'fallback' }) {
    if (!target) return;
    const { connectionId, stackRevision, loadId } = target;
    scope.parent.postMessage({ ...message, connectionId, stackRevision, loadId }, '*');
  }

  function pauseTimer() {
    if (timer === undefined) return;
    scope.clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, remaining - (scope.performance.now() - started));
  }

  function resumeTimer() {
    if (!pending || timer !== undefined || (pending === 'render' && hidden)) return;
    started = scope.performance.now();
    timer = scope.setTimeout(() => {
      const message = pending === 'import' ? 'Renderer import exceeded 1.5s' : 'Renderer frame exceeded 250ms';
      fail(message);
    }, remaining);
  }

  function stopOperation() {
    pauseTimer();
    pending = undefined;
    active = undefined;
  }

  function stopWorker() {
    stopOperation();
    worker?.terminate();
    worker = undefined;
  }

  function fail(message: string) {
    if (active) {
      const { layerId, version } = active;
      const versions = quarantined.get(layerId) ?? new Set<number>();
      versions.add(version);
      quarantined.set(layerId, versions);
      reply({ type: 'layer_error', layerId, version, message });
    }
    stopWorker();
    if (retries >= 2) {
      reply({ type: 'fallback' });
      return;
    }
    retries += 1;
    load();
  }

  function load() {
    if (!target) return;
    const layers = target.layers.filter(({ layerId, version }) => !quarantined.get(layerId)?.has(version));
    if (!layers.length) {
      reply({ type: 'fallback' });
      return;
    }
    try {
      const candidate = openWorker();
      worker = candidate;
      candidate.onerror = event => {
        if (worker === candidate) fail(event.message || 'Renderer worker stopped');
      };
      candidate.onmessage = ({ data }) => {
        if (worker !== candidate || !pending) return;
        switch (data.type) {
          case 'layer_start':
          case 'layer_end':
            if (data.phase !== pending || data.frameId !== frameId) return;
            active = data.type === 'layer_start' ? data : undefined;
            break;
          case 'layer_error':
            if (active?.layerId === data.layerId && active.version === data.version) fail(data.message);
            break;
          case 'loaded':
            if (pending !== 'import') return;
            stopOperation();
            reply(data);
            break;
          case 'rendered':
            if (pending !== 'render' || data.frameId !== frameId) return;
            stopOperation();
            reply(data);
            break;
        }
      };
      pending = 'import';
      frameId = 0;
      remaining = 1500;
      resumeTimer();
      candidate.postMessage({ ...target, layers });
    } catch {
      fail('Could not start renderer worker');
    }
  }

  scope.addEventListener('message', (event: MessageEvent<SupervisorRequest>) => {
    if (event.source !== scope.parent || !event.data) return;
    const data = event.data;
    switch (data.type) {
      case 'load':
        if (target && data.loadId <= target.loadId) return;
        if (target?.connectionId !== data.connectionId) quarantined.clear();
        stopWorker();
        retries = 0;
        target = data;
        load();
        break;
      case 'visibility':
        hidden = data.hidden;
        if (pending === 'render') {
          if (hidden) pauseTimer();
          else resumeTimer();
        }
        break;
      case 'render':
        if (!worker || pending || !target || data.loadId !== target.loadId ||
            data.connectionId !== target.connectionId || data.stackRevision !== target.stackRevision) return;
        frameId = data.frameId;
        pending = 'render';
        remaining = 250;
        resumeTimer();
        worker.postMessage(data);
        break;
    }
  });
}

function startRenderWorker(
  properties: string[], formats: DrawFormats, limit: number,
  check: typeof validateDrawOp, importModule: (url: string) => Promise<unknown>,
): void {
  interface RenderModule {
    renderBg?: RenderHook;
    render?: RenderHook;
  }
  type RenderHook = (ctx: object, world: object, local: RenderLocal, api: object) => void;
  type DrawingContext = Record<keyof typeof drawArguments, (...args: unknown[]) => void> &
    { fillStyle: unknown; font: unknown; textAlign: unknown; textBaseline: unknown };
  type RenderPlayer = World['players'][string];

  const drawProperties = new Set(properties);
  const NativePromise = Promise;
  const encoder = new TextEncoder();
  const encodeBase64 = btoa;
  const addMessageListener = self.addEventListener.bind(self);
  const turn = new MessageChannel();
  const postTurn = turn.port2.postMessage;
  let resolveTurn: (() => void) | undefined;
  turn.port1.onmessage = () => resolveTurn?.();
  function nextTask(): Promise<void> {
    return new NativePromise(resolve => {
      resolveTurn = resolve;
      postTurn.call(turn.port2, null);
    });
  }

  function lockIntrinsics(): void {
    const scope = globalThis;
    const visited = new Set<object>([scope]);
    function lock(value: unknown): void {
      if (!value || (typeof value !== 'object' && typeof value !== 'function') || visited.has(value)) return;
      visited.add(value);
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        lock(descriptor?.value);
        lock(descriptor?.get);
        lock(descriptor?.set);
      }
      lock(Object.getPrototypeOf(value));
      Object.freeze(value);
    }

    const keep = new Set([
      'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
      'Math', 'JSON', 'Reflect', 'RegExp', 'Date', 'Error', 'EvalError',
      'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError',
      'Map', 'Set', 'WeakMap', 'WeakSet', 'ArrayBuffer', 'DataView',
      'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
      'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
      'NaN', 'Infinity', 'undefined', 'isFinite', 'isNaN', 'parseInt', 'parseFloat',
    ]);
    for (const name of [...keep, 'Promise', 'SharedArrayBuffer', 'TextEncoder']) {
      const descriptor = Object.getOwnPropertyDescriptor(scope, name);
      if (!descriptor) continue;
      lock(descriptor.value);
      if (keep.has(name)) Object.defineProperty(scope, name, { value: descriptor.value, writable: false, configurable: false });
    }
    // Deferred-task sources a layer could use to run code outside its own attribution window.
    for (const name of ['MessageChannel', 'MessagePort', 'MessageEvent', 'Event', 'EventTarget']) {
      lock(Object.getOwnPropertyDescriptor(scope, name)?.value);
    }
    lock(Object.getPrototypeOf(scope));
    lock(Object.getPrototypeOf(turn.port1));
    lock(Object.getPrototypeOf([][Symbol.iterator]()));
    lock(Object.getPrototypeOf(''[Symbol.iterator]()));
    lock(Object.getPrototypeOf(new Map()[Symbol.iterator]()));
    lock(Object.getPrototypeOf(new Set()[Symbol.iterator]()));

    const names = new Set<string>();
    for (let object: object | null = scope; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
      for (const name of Object.getOwnPropertyNames(object)) names.add(name);
    }
    for (const name of names) {
      if (keep.has(name)) continue;
      Reflect.deleteProperty(scope, name);
      if (name in scope) {
        try {
          Object.defineProperty(scope, name, { value: undefined, writable: false, configurable: false });
        } catch { /* a non-configurable own binding cannot be shadowed */ }
      }
    }
  }
  lockIntrinsics();

  function freeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  }

  function recorder(output: DrawOp[], budget: { count: number }): DrawingContext {
    const ctx = Object.create(null) as DrawingContext;
    const append = (op: DrawOp) => {
      if (budget.count >= limit) return;
      budget.count += 1;
      output.push(op);
    };
    const values: Record<string, string | number> = {
      fillStyle: '#000', strokeStyle: '#000', globalAlpha: 1, lineWidth: 1, lineCap: 'butt',
      lineJoin: 'miter', font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
      shadowBlur: 0, shadowColor: 'transparent',
    };
    const saved: (typeof values)[] = [];
    for (const prop of properties) {
      Object.defineProperty(ctx, prop, {
        get: () => values[prop],
        set: (value: unknown) => {
          const command = check({ op: 'set', prop, value }, formats, drawProperties);
          if (command?.op !== 'set') return;
          values[prop] = command.value;
          append(command);
        },
      });
    }
    for (const [op, keys] of Object.entries(formats)) {
      Object.defineProperty(ctx, op, { value: (...args: unknown[]) => {
        if (budget.count >= limit) return;
        const command: Record<string, unknown> = { op };
        for (let i = 0; i < keys.length; i++) command[keys[i]] = args[i];
        const valid = check(command, formats, drawProperties);
        if (!valid) return;
        if (op === 'save') saved.push({ ...values });
        if (op === 'restore') {
          const previous = saved.pop();
          if (!previous) return;
          Object.assign(values, previous);
        }
        append(valid);
      } });
    }
    return Object.freeze(ctx);
  }

  function makeApi(state: Record<string, unknown>) {
    return Object.freeze({
      state,
      drawCircle(ctx: DrawingContext, x: number, y: number, r: number, color: string) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      },
      drawRoundedRect(ctx: DrawingContext, x: number, y: number, w: number, h: number, r: number, color: string) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, r);
        ctx.fill();
      },
      drawText(ctx: DrawingContext, text: string, x: number, y: number, opts: {
        color?: string; size?: number; align?: string; baseline?: string; bold?: boolean;
      } = {}) {
        ctx.fillStyle = opts.color ?? '#fff';
        ctx.font = (opts.bold ? 'bold ' : '') + (opts.size ?? 16) + 'px sans-serif';
        ctx.textAlign = opts.align ?? 'start';
        ctx.textBaseline = opts.baseline ?? 'alphabetic';
        ctx.fillText(text, x, y);
      },
      drawAvatar(ctx: DrawingContext, player: RenderPlayer) {
        ctx.fillStyle = player.color;
        ctx.beginPath();
        ctx.arc(player.x, player.y, player.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0b0e17';
        const facing = Math.sign(player.facing) * player.r * 0.16;
        for (const offset of [-0.28, 0.28]) {
          ctx.beginPath();
          ctx.arc(player.x + facing + player.r * offset, player.y - player.r * 0.14, player.r * 0.13, 0, Math.PI * 2);
          ctx.fill();
        }
      },
    });
  }

  addMessageListener('message', (event: MessageEvent) => {
    const port = event.ports[0];
    if (!port) return;
    const send = port.postMessage.bind(port);
    let renderers: { layer: RenderSource; module: RenderModule }[] = [];
    function report(error: unknown, layer: RenderSource) {
      const detail: unknown = error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'message')?.value : error;
      const message = typeof detail === 'string' ? detail.slice(0, 240) : 'Renderer failed';
      send({ type: 'layer_error', layerId: layer.layerId, version: layer.version, message });
    }

    port.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
      if (data.type === 'load') {
        const loaded: typeof renderers = [];
        for (const layer of data.layers) {
          const marker = { frameId: 0, phase: 'import', layerId: layer.layerId, version: layer.version };
          send({ type: 'layer_start', ...marker });
          try {
            const bytes = encoder.encode(layer.clientCode);
            let binary = '';
            for (const byte of bytes) binary += String.fromCharCode(byte);
            const module = await importModule('data:text/javascript;base64,' + encodeBase64(binary)) as RenderModule;
            await nextTask();
            loaded.push({ layer, module });
          } catch (error) {
            report(error, layer);
            return;
          }
          send({ type: 'layer_end', ...marker });
        }
        renderers = loaded;
        send({ type: 'loaded' });
        return;
      }

      const { state, ...world } = data.world;
      freeze(world);
      freeze(data.local);
      const layers: RenderedLayer[] = [];
      for (const [index, { layer, module }] of renderers.entries()) {
        const { layerId, version } = layer;
        const marker = { frameId: data.frameId, phase: 'render', layerId, version };
        send({ type: 'layer_start', ...marker });
        const result: RenderedLayer = { layerId, version, bg: [], fg: [] };
        const budget = { count: 0 };
        const layerState = freeze(Object.hasOwn(state, layerId) ? state[layerId] : {});
        const view = Object.freeze({ ...world, layerState });
        const api = makeApi(layerState);
        try {
          module.renderBg?.(recorder(result.bg, budget), view, data.local, api);
          module.render?.(recorder(result.fg, budget), view, data.local, api);
          // Keep attribution until the hook's queued microtasks have drained.
          await nextTask();
          layers.push(result);
          if (index === renderers.length - 1) send({ type: 'rendered', frameId: data.frameId, layers });
        } catch (error) {
          report(error, layer);
          return;
        }
        send({ type: 'layer_end', ...marker });
      }
    };
  }, { once: true });
}

function openBrowserWorker(script: string): WorkerEndpoint {
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  let worker: Worker;
  try {
    // Chrome can load a classic Blob worker from an opaque iframe.
    worker = new Worker(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  const { port1, port2 } = new MessageChannel();
  const endpoint: WorkerEndpoint = {
    postMessage: message => port1.postMessage(message),
    terminate() {
      port1.close();
      worker.terminate();
      URL.revokeObjectURL(url);
    },
    onmessage: null,
    onerror: null,
  };
  port1.onmessage = event => endpoint.onmessage?.(event);
  port1.onmessageerror = () => endpoint.onerror?.(new ErrorEvent('error', { message: 'Invalid renderer response' }));
  worker.onerror = event => endpoint.onerror?.(event);
  worker.postMessage(null, [port2]);
  return endpoint;
}

export function renderWorkerScript(): string {
  return '(' + startRenderWorker.toString() + ')(' +
    JSON.stringify([...ALLOWED_DRAW_PROPS]) + ',' + JSON.stringify(drawArguments) + ',' +
    CAPS.MAX_DRAW_OPS_PER_LAYER + ',(' + validateDrawOp.toString() + '), url => import(url));';
}

export function sandboxHtml(): string {
  const supervisor = '(' + startSandboxSupervisor.toString() + ')(window, () => (' +
    openBrowserWorker.toString() + ')(' + JSON.stringify(renderWorkerScript()) + '));';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob: data:; worker-src blob: data:; img-src data: blob:; connect-src 'none';">
</head><body><script>${supervisor}</script></body></html>`;
}
