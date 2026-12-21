import { ALLOWED_DRAW_PROPS, CAPS, type DrawOp, type World } from '@patchwork/shared';
import {
  drawArguments, sandboxHtml, validateDrawOp, type LoadRequest, type RenderedLayer, type RenderLocal,
  type RenderRequest, type RenderSource, type SupervisorReply,
} from './sandboxHtml';

function validateRenderLayers(raw: unknown, expected: RenderSource[]): RenderedLayer[] {
  if (!Array.isArray(raw) || raw.length > expected.length) return [];
  const result: RenderedLayer[] = [];
  let nextIndex = 0;
  for (const layer of raw) {
    if (!layer || typeof layer !== 'object') return [];
    const { layerId, version, bg, fg } = layer;
    const index = expected.findIndex((source, index) =>
      index >= nextIndex && source.layerId === layerId && source.version === version,
    );
    if (index === -1 || !Array.isArray(bg) || !Array.isArray(fg) || bg.length + fg.length > CAPS.MAX_DRAW_OPS_PER_LAYER) return [];
    nextIndex = index + 1;
    const clean: RenderedLayer = { layerId, version, bg: [], fg: [] };
    for (const key of ['bg', 'fg'] as const) {
      const operations: unknown[] = key === 'bg' ? bg : fg;
      const output: DrawOp[] = clean[key];
      for (const rawOp of operations) {
        const op = validateDrawOp(rawOp, drawArguments, ALLOWED_DRAW_PROPS);
        if (!op) return [];
        output.push(op);
      }
    }
    result.push(clean);
  }
  return result;
}

export class SandboxRenderHost {
  private load?: LoadRequest;
  private loaded = false;
  private mounted = false;
  private loadId = 0;
  private frameId = 0;
  private pending?: number;
  private layers: RenderedLayer[] = [];

  constructor(
    private readonly onLayerError: (layerId: string, version: number, message: string) => void,
    private readonly iframe = document.createElement('iframe'),
  ) {
    iframe.hidden = true;
    iframe.title = 'Patchwork renderer';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.addEventListener('load', this.onLoad);
    window.addEventListener('message', this.onMessage);
    document.addEventListener('visibilitychange', this.onVisibility);
    iframe.srcdoc = sandboxHtml();
    document.body.append(iframe);
  }

  stage(connectionId: number, stackRevision: number, layers: RenderSource[]): void {
    this.load = { type: 'load', connectionId, stackRevision, loadId: ++this.loadId, layers };
    this.loaded = false;
    this.pending = undefined;
    this.layers = [];
    if (this.mounted) this.post(this.load);
  }

  render(connectionId: number, stackRevision: number, world: World, local: RenderLocal): RenderedLayer[] {
    const target = this.load;
    if (!target || !this.loaded || target.connectionId !== connectionId || target.stackRevision !== stackRevision) return [];
    if (this.pending === undefined && !document.hidden) {
      const { arena, players, entities, surfaces, tick, time, round, state } = world;
      this.pending = ++this.frameId;
      this.post({
        type: 'render', connectionId, stackRevision, loadId: target.loadId,
        frameId: this.pending, world: { arena, players, entities, surfaces, tick, time, round, state }, local,
      });
    }
    return this.layers;
  }

  dispose(): void {
    this.iframe.removeEventListener('load', this.onLoad);
    window.removeEventListener('message', this.onMessage);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.iframe.remove();
  }

  private post(message: LoadRequest | RenderRequest | { type: 'visibility'; hidden: boolean }): void {
    this.iframe.contentWindow?.postMessage(message, '*');
  }

  private onLoad = (): void => {
    this.mounted = true;
    this.onVisibility();
    if (this.load) this.post(this.load);
  };

  private onVisibility = (): void => {
    if (this.mounted) this.post({ type: 'visibility', hidden: document.hidden });
  };

  private onMessage = (event: MessageEvent<SupervisorReply>): void => {
    if (!this.iframe.contentWindow || event.source !== this.iframe.contentWindow || !event.data || !this.load) return;
    const data = event.data;
    if (data.loadId !== this.load.loadId || data.connectionId !== this.load.connectionId ||
        data.stackRevision !== this.load.stackRevision) return;
    switch (data.type) {
      case 'loaded':
        this.loaded = true;
        this.pending = undefined;
        break;
      case 'fallback':
        this.loaded = false;
        this.pending = undefined;
        this.layers = [];
        break;
      case 'layer_error':
        if (!this.load.layers.some(layer => layer.layerId === data.layerId && layer.version === data.version)) return;
        this.loaded = false;
        this.pending = undefined;
        this.layers = [];
        this.onLayerError(data.layerId, data.version, typeof data.message === 'string' ? data.message.slice(0, 240) : 'Renderer failed');
        break;
      case 'rendered':
        if (this.pending === undefined || data.frameId !== this.pending) return;
        this.pending = undefined;
        this.layers = validateRenderLayers(data.layers, this.load.layers);
        break;
    }
  };
}
