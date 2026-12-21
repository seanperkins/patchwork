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
            retries = 0;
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
  properties: string[], formats: typeof drawArguments, limit: number, importModule: (url: string) => Promise<unknown>,
): void {
  interface RenderModule {
    renderBg?: RenderHook;
    render?: RenderHook;
  }
  type RenderHook = (ctx: object, world: object, local: RenderLocal, api: object) => void;
  type DrawingContext = Record<keyof typeof drawArguments, (...args: unknown[]) => void> &
    { fillStyle: unknown; font: unknown; textAlign: unknown; textBaseline: unknown };
  type RenderPlayer = World['players'][string];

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
          if (typeof value !== typeof values[prop]) return;
          if (typeof value === 'string' && value.length <= 256 || typeof value === 'number' && Number.isFinite(value)) {
            values[prop] = value;
            append({ op: 'set', prop, value });
          }
        },
      });
    }
    for (const [op, keys] of Object.entries(formats)) {
      Object.defineProperty(ctx, op, { value: (...args: unknown[]) => {
        if (budget.count >= limit) return;
        const command: Record<string, unknown> = { op };
        for (const [index, key] of keys.entries()) {
          const value = args[index];
          if (value === undefined && (key === 'maxWidth' || key === 'ccw')) continue;
          if (key === 'ccw') {
            if (typeof value !== 'boolean') return;
          } else if (key === 'text') {
            if (typeof value !== 'string') return;
            command[key] = value.slice(0, 512);
            continue;
          } else if (key === 'segments' || (key === 'radii' && Array.isArray(value))) {
            if (!Array.isArray(value) || value.length > (key === 'radii' ? 4 : 32) ||
                (key === 'radii' && !value.length) ||
                Array.from(value).some((entry) => !Number.isFinite(entry) || entry < 0)) return;
            command[key] = value.slice();
            continue;
          } else if (typeof value !== 'number' || !Number.isFinite(value) ||
                     (['r', 'rx', 'ry', 'radii'].includes(key) && value < 0)) {
            return;
          }
          command[key] = value;
        }
        if (op === 'save') saved.push({ ...values });
        if (op === 'restore') {
          const previous = saved.pop();
          if (!previous) return;
          Object.assign(values, previous);
        }
        append(command as DrawOp);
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

  self.addEventListener('message', (event: MessageEvent) => {
    const port = event.ports[0];
    if (!port) return;
    const send = port.postMessage.bind(port);
    let renderers: { layer: RenderSource; module: RenderModule }[] = [];
    function report(error: unknown, layer: RenderSource) {
      send({
        type: 'layer_error', layerId: layer.layerId, version: layer.version,
        message: (error instanceof Error ? error.message : 'Renderer failed').slice(0, 240),
      });
    }

    port.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
      if (data.type === 'load') {
        const loaded: typeof renderers = [];
        for (const layer of data.layers) {
          const marker = { frameId: 0, phase: 'import', layerId: layer.layerId, version: layer.version };
          send({ type: 'layer_start', ...marker });
          try {
            const bytes = new TextEncoder().encode(layer.clientCode);
            let binary = '';
            for (const byte of bytes) binary += String.fromCharCode(byte);
            const module = await importModule('data:text/javascript;base64,' + btoa(binary)) as RenderModule;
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
      for (const { layer, module } of renderers) {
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
        } catch (error) {
          report(error, layer);
          return;
        }
        layers.push(result);
        send({ type: 'layer_end', ...marker });
      }
      send({ type: 'rendered', frameId: data.frameId, layers });
    };
  }, { once: true });
}

function openBrowserWorker(script: string): WorkerEndpoint {
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
  let worker: Worker;
  try {
    worker = new Worker(url, { type: 'module' });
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
    CAPS.MAX_DRAW_OPS_PER_LAYER + ', url => import(url));';
}

export function sandboxHtml(): string {
  const supervisor = '(' + startSandboxSupervisor.toString() + ')(window, () => (' +
    openBrowserWorker.toString() + ')(' + JSON.stringify(renderWorkerScript()) + '));';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob: data:; worker-src blob: data:; img-src data: blob:; connect-src 'none';">
</head><body><script>${supervisor}</script></body></html>`;
}
