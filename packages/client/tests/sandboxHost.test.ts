// @vitest-environment jsdom
import { MessageChannel, Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { SandboxRenderHost } from '../src/sandbox/sandboxHost';
import { renderWorkerScript, startSandboxSupervisor, type RenderedLayer, type WorkerEndpoint } from '../src/sandbox/sandboxHtml';
import type { LayerBundlePayload, World } from '@patchwork/shared';

type Packet = Record<string, unknown>;

function frame(layerId: string, version = 1): LayerBundlePayload {
  return {
    layerId, version, stackRevision: version, order: 0, enabled: true, status: 'active',
    revealed: false, authorId: 'a', authorName: 'Ada', title: 'Secret Mutation', clientCode: 'export {}',
  };
}

const world: World = {
  arena: { width: 1200, height: 750, bg: '#000', gravity: 0, drag: 0, bounds: 'clamp', seedType: 'arena' },
  players: {}, entities: [], surfaces: [], hud: [], state: {}, events: [], tick: 1, time: 0, round: 1,
};
const local = { playerId: 'a', time: 0, dt: 1 / 60, width: 1200, height: 750, mouseX: 0, mouseY: 0 };

function hostFixture() {
  const iframe = document.createElement('iframe');
  const onError = vi.fn();
  const host = new SandboxRenderHost(onError, iframe);
  const source = iframe.contentWindow!;
  const send = vi.spyOn(source, 'postMessage').mockImplementation(() => {});
  iframe.dispatchEvent(new Event('load'));
  const deliver = (data: Packet, sender = source) => window.dispatchEvent(new MessageEvent('message', { source: sender, data }));
  return { host, iframe, send, deliver, onError };
}

function supervisorFixture() {
  vi.useFakeTimers();
  const parent = { postMessage: vi.fn() };
  const scope = new EventTarget() as unknown as Window;
  Object.assign(scope, { parent, setTimeout, clearTimeout, performance });
  const workers: (WorkerEndpoint & { postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> })[] = [];
  startSandboxSupervisor(scope, () => {
    const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null };
    workers.push(worker);
    return worker;
  });
  const send = (data: Packet) => scope.dispatchEvent(new MessageEvent('message', { source: parent as unknown as Window, data }));
  const emit = (index: number, data: Packet) => workers[index].onmessage?.(new MessageEvent('message', { data }));
  const layers = [frame('first'), frame('middle'), frame('last')];
  const target = { connectionId: 1, stackRevision: 1, loadId: 1 };
  send({ type: 'load', ...target, layers });
  return { parent, workers, send, emit, target };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('mounts an opaque iframe with no network access and ignores spoofed reports', () => {
  const { host, iframe, send, deliver, onError } = hostFixture();
  expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
  expect(iframe.srcdoc).toContain("worker-src blob: data:;");
  expect(iframe.srcdoc).toContain("connect-src 'none';");
  host.stage(1, 1, [frame('a')]);
  const load = send.mock.calls.at(-1)![0];
  const error = { ...load, type: 'layer_error', layerId: 'a', version: 1, message: 'failed' };
  deliver(error, window);
  expect(onError).not.toHaveBeenCalled();
  deliver(error);
  expect(onError).toHaveBeenCalledExactlyOnceWith('a', 1, 'failed');
  host.dispose();
});

it('ignores reversed loads, replaced versions, older frames and removed renderers', () => {
  const { host, send, deliver } = hostFixture();
  host.stage(1, 1, [frame('a')]);
  const old = send.mock.calls.at(-1)![0];
  host.stage(1, 2, [frame('a', 2)]);
  const current = send.mock.calls.at(-1)![0];
  deliver({ ...current, type: 'loaded' });
  deliver({ ...old, type: 'loaded' });
  host.render(1, 1, world, local);
  expect(send.mock.calls.at(-1)![0].type).toBe('load');
  host.render(1, 2, world, local);
  const request = send.mock.calls.at(-1)![0];
  expect(request.type).toBe('render');
  const result = [{ layerId: 'a', version: 2, bg: [], fg: [{ op: 'fill' }] }];
  deliver({ ...request, type: 'rendered', layers: result, frameId: request.frameId - 1 });
  expect(host.render(1, 2, world, local)).toEqual([]);
  deliver({ ...request, type: 'rendered', layers: result });
  expect(host.render(1, 2, world, local)).toEqual(result);
  host.stage(1, 3, []);
  deliver({ ...request, type: 'rendered', layers: result });
  expect(host.render(1, 3, world, local)).toEqual([]);
  host.dispose();
});

it('terminates hung imports outside the worker and retries healthy layers at most twice', () => {
  const { workers, parent, emit, target } = supervisorFixture();
  emit(0, { type: 'layer_start', phase: 'import', frameId: 0, layerId: 'middle', version: 1 });
  vi.advanceTimersByTime(1499);
  expect(workers[0].terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: 'layer_error', layerId: 'middle', version: 1, ...target,
  }), '*');
  expect(workers[1].postMessage.mock.calls[0][0].layers.map((layer: LayerBundlePayload) => layer.layerId)).toEqual(['first', 'last']);
  vi.advanceTimersByTime(3000);
  expect(workers).toHaveLength(3);
  expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'fallback' }), '*');
});

it('pauses a middle renderer watchdog in the background and resumes its remaining budget', () => {
  const { parent, workers, send, emit, target } = supervisorFixture();
  emit(0, { type: 'loaded' });
  send({ type: 'render', ...target, frameId: 9, world, local });
  emit(0, { type: 'layer_start', phase: 'render', frameId: 9, layerId: 'first', version: 1 });
  emit(0, { type: 'layer_end', phase: 'render', frameId: 9, layerId: 'first', version: 1 });
  emit(0, { type: 'layer_start', phase: 'render', frameId: 9, layerId: 'middle', version: 1 });
  vi.advanceTimersByTime(100);
  send({ type: 'visibility', hidden: true });
  vi.advanceTimersByTime(5000);
  expect(workers[0].terminate).not.toHaveBeenCalled();
  send({ type: 'visibility', hidden: false });
  vi.advanceTimersByTime(149);
  expect(workers[0].terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({
    type: 'layer_error', layerId: 'middle', version: 1, ...target,
  }), '*');
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers[1].postMessage.mock.calls[0][0].layers.map((layer: LayerBundlePayload) => layer.layerId)).toEqual(['first', 'last']);
});

it('discards messages from a terminated worker when newer revisions supersede imports', () => {
  const { parent, workers, send, emit, target } = supervisorFixture();
  const newer = { ...target, connectionId: 2, stackRevision: 2, loadId: 2 };
  send({ type: 'load', ...newer, layers: [frame('middle', 2)] });
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  emit(0, { type: 'loaded' });
  emit(1, { type: 'loaded' });
  expect(parent.postMessage.mock.calls).toEqual([[{ type: 'loaded', ...newer }, '*']]);
});

it('runs the serialized renderer with Unicode code, scoped state and a shared draw budget', async () => {
  const worker = new Worker(
    `const { parentPort } = require('node:worker_threads');
    globalThis.self = { addEventListener(_type, listener) {
      parentPort.once('message', port => listener({ ports: [port] }));
    }};
    ${renderWorkerScript()}`, { eval: true },
  );
  const { port1, port2 } = new MessageChannel();
  const result = new Promise<RenderedLayer[]>((resolve, reject) => {
    worker.once('error', reject);
    port1.on('message', packet => {
      if (packet.type === 'loaded') {
        port1.postMessage({
          type: 'render', frameId: 8, world: { ...world, state: { a: { text: '波' }, private: { text: 'secret' } } }, local,
        });
      }
      if (packet.type === 'layer_error') reject(new Error(packet.message));
      if (packet.type === 'rendered') resolve(packet.layers);
    });
  });
  try {
    worker.postMessage(port2, [port2]);
    port1.postMessage({
      type: 'load', layers: [{
        ...frame('a'), clientCode: `
          export function renderBg(ctx, world, local, api) {
            if (world.state || world.layerState !== api.state || !Object.isFrozen(api.state)) throw Error('scope');
            ctx.fillRect(Infinity, 0, 10, 10);
            ctx.fillText('🧩' + api.state.text, 12, 20);
            for (let i = 0; i < 997; i++) ctx.fillRect(0, 0, 1, 1);
          }
          export function render(ctx) {
            ctx.restore();
            ctx.fillStyle = 'red';
            ctx.fillRect(20, 30, 1, 1);
            ctx.fillRect(60, 80, 1, 1);
          }
        `,
      }],
    });
    const [layer] = await result;
    expect(layer.bg).toHaveLength(998);
    expect(layer.bg[0]).toEqual({ op: 'fillText', text: '🧩波', x: 12, y: 20 });
    expect(layer.fg).toEqual([{ op: 'set', prop: 'fillStyle', value: 'red' }, { op: 'fillRect', x: 20, y: 30, w: 1, h: 1 }]);
  } finally {
    port1.close();
    await worker.terminate();
  }
});
