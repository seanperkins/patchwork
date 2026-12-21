// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { CanvasShell } from '../src/engine/canvasShell';
import { WsClient } from '../src/net/wsClient';
import { SecretPromptDrawer } from '../src/ui/promptDrawer';
import { ModStack } from '../src/ui/modStack';
import { LobbyView, copyShareLink } from '../src/ui/lobbyView';
import { HudOverlay } from '../src/ui/hudOverlay';
import type { ClientMessage, LayerBundlePayload, ServerMessage, World } from '@patchwork/shared';

const markup = '<img src=x onerror=alert(1)>';
const settings = { seed: 'arena', mode: 'exquisite_corpse', revealMode: 'secret' } as const;
const layer: LayerBundlePayload = {
  stackRevision: 1, layerId: 'l', version: 1, order: 0, authorId: 'p', authorName: markup,
  title: markup, summary: markup, enabled: true, status: 'active', revealed: false,
  prompt: markup, clientCode: '',
};

const world: World = {
  arena: { width: 1200, height: 750, bg: '#000', gravity: 0, drag: 0, bounds: 'clamp', seedType: 'arena' },
  players: {}, entities: [], surfaces: [], hud: [], events: [], state: {}, tick: 0, time: 0, round: 1,
};
const joined: ServerMessage = {
  type: 'room:joined', roomCode: 'ABCD', playerId: 'p', reconnectToken: 'private', hostId: 'p',
  providerName: 'mock', settings, phase: 'plotting', turnState: { turnId: 1 },
  stackRevision: 0, timelineEpoch: 0, manifest: { stackRevision: 0, timelineEpoch: 0, effectiveTick: 0, layers: [] },
  bundles: [], world,
};

function socketFixture() {
  const sent: ClientMessage[] = [];
  const socket = Object.assign(new EventTarget(), {
    readyState: Number(WebSocket.OPEN), send: (data: string) => sent.push(JSON.parse(data)), close: vi.fn(),
  });
  const receive = (message: ServerMessage) =>
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  return { socket, sent, receive };
}

function fixture() {
  const root = document.createElement('div');
  document.body.append(root);
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('neutrals held movement on prompt focus and keeps game keys suppressed', () => {
  const { socket, sent: messages, receive } = socketFixture();
  const ws = new WsClient(() => {}, () => {}, () => socket as unknown as WebSocket);
  ws.join('ABCD', 'Ada');
  receive(joined);
  const prompt = new SecretPromptDrawer(fixture(), {
    submit: () => {}, neutral: (focused) => ws.setPromptFocused(focused),
  });
  prompt.update('plotting', { turnId: 1, spotlightPlayerId: 'p' }, 'p');
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD' }));
  expect(messages.at(-1)).toMatchObject({ type: 'player:input', right: true });
  document.querySelector('textarea')!.focus();
  expect(messages.at(-1)).toMatchObject({
    type: 'player:input', up: false, down: false, left: false, right: false, jump: false, action: false, aimX: 0, aimY: 0,
  });
  const sent = messages.length;
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD' }));
  expect(messages).toHaveLength(sent);
  expect(sessionStorage.getItem('patchwork:token:ABCD')).toBe('private');
  ws.close();
});

it('keeps secret prompts masked until a metadata update reveals them as text', () => {
  const root = fixture();
  const stack = new ModStack(root, () => {}, () => {}, () => {});
  stack.update([layer], 'p', 'p', 'dropped', 'exquisite_corpse');
  expect(root.textContent).toContain('Secret Mutation');
  expect(root.querySelector('.layer-prompt')).toBeNull();
  stack.update([{ ...layer, revealed: true }], 'p', 'p', 'dropped', 'exquisite_corpse');
  expect(root.querySelector('.layer-prompt')?.textContent).toBe(markup);
  expect(root.querySelector('img')).toBeNull();
});

it('renders player names, HUD badges, banners and private notices as literal text', () => {
  const root = fixture();
  const lobby = new LobbyView(root, () => {}, () => {});
  lobby.joined('ABCD', 'mock', settings, true);
  lobby.players([{ id: 'p', name: markup, color: '#fff', connected: true, score: 0 }], 'p');
  const hud = new HudOverlay(root);
  hud.badges([{ id: '1', layerId: 'l', text: markup, color: '#fff', align: 'top' }]);
  hud.banner({ text: markup }, 0);
  const prompt = new SecretPromptDrawer(root, { submit: () => {}, neutral: () => {} });
  prompt.notice(markup, false);
  expect(root.querySelector('.roster')?.textContent).toContain(markup);
  expect(root.querySelector('.hud-badges')?.textContent).toContain(markup);
  expect(root.querySelector('.hud-banner')?.textContent).toBe(markup);
  expect(root.querySelector('.prompt-notice')?.textContent).toContain(markup);
  expect(root.querySelector('img')).toBeNull();
});

it('copies a plain HTTP invite when the Clipboard API is missing', async () => {
  const url = 'http://patchwork.local/?room=ABCD';
  vi.stubGlobal('navigator', {});
  const copy = vi.fn(() => document.querySelector('textarea')?.value === url);
  Object.defineProperty(document, 'execCommand', { value: copy, configurable: true });
  try {
    expect(await copyShareLink(url)).toBe(true);
    expect(copy).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  } finally {
    Reflect.deleteProperty(document, 'execCommand');
  }
});

it('auto-submits a non-empty Chaos draft once at the deadline', () => {
  const root = fixture();
  const submit = vi.fn();
  const prompt = new SecretPromptDrawer(root, { submit, neutral: () => {} });
  prompt.update('wave_plotting', { turnId: 3, deadlineMs: 1000 }, 'p');
  root.querySelector('textarea')!.value = 'Make the floor bouncy';
  prompt.tick(999);
  expect(submit).not.toHaveBeenCalled();
  prompt.tick(1000);
  prompt.tick(1001);
  expect(submit).toHaveBeenCalledExactlyOnceWith('Make the floor bouncy');
});

it('neutrals held keys on blur and reconnects with the issued seat token', () => {
  vi.useFakeTimers();
  const first = socketFixture();
  const next = socketFixture();
  const connect = vi.fn()
    .mockReturnValueOnce(first.socket as unknown as WebSocket)
    .mockReturnValueOnce(next.socket as unknown as WebSocket);
  const ws = new WsClient(() => {}, () => {}, connect);
  try {
    ws.join('ABCD', 'Ada');
    first.receive(joined);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD' }));
    expect(first.sent.at(-1)).toMatchObject({ type: 'player:input', right: true });
    window.dispatchEvent(new Event('blur'));
    expect(first.sent.at(-1)).toMatchObject({ type: 'player:input', right: false, aimX: 0, aimY: 0 });
    first.socket.readyState = WebSocket.CLOSED;
    first.socket.dispatchEvent(new Event('close'));
    vi.advanceTimersByTime(500);
    expect(next.sent[0]).toEqual({ type: 'room:join', roomCode: 'ABCD', playerName: 'Ada', reconnectToken: 'private' });
  } finally {
    ws.close();
  }
});

it('applies ticks only in order within the current keyframe epoch', () => {
  const { socket, receive } = socketFixture();
  const messages = vi.fn();
  const ws = new WsClient(messages, () => {}, () => socket as unknown as WebSocket);
  try {
    ws.join('ABCD', 'Ada');
    receive(joined);
    const tick: ServerMessage = {
      type: 'world:tick', tick: 5, time: 5 / 30, stackRevision: 0, timelineEpoch: 0,
      players: {}, entities: [], cues: { banners: [], particles: [], sfx: [] },
    };
    receive(tick);
    receive({ ...tick, tick: 4 });
    receive({ ...tick, tick: 6, timelineEpoch: 1 });
    expect(ws.snapshot?.world.tick).toBe(5);
    expect(messages.mock.calls.map(([message]) => message.type)).toEqual(['room:joined', 'world:tick']);
    receive({ type: 'world:keyframe', tick: 1, time: 1 / 30, stackRevision: 1, timelineEpoch: 1, world: { ...world, tick: 1 } });
    receive({ ...tick, tick: 2, stackRevision: 1, timelineEpoch: 1 });
    expect(ws.snapshot?.world.tick).toBe(2);
  } finally {
    ws.close();
  }
});

it('isolates unmatched restores and disallows unauthorized canvas properties', () => {
  let depth = 0;
  const depths: number[] = [];
  const drawing = {
    globalCompositeOperation: 'source-over',
    save: () => { depth++; },
    restore: () => { depth--; },
    fillRect: () => { depths.push(depth); },
    setTransform: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
  };
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(drawing as unknown as CanvasRenderingContext2D);
  new CanvasShell(canvas).draw(world, [{
    layerId: 'p', version: 1, fg: [], bg: [
      { op: 'restore' },
      { op: 'set', prop: 'globalCompositeOperation', value: 'copy' },
      { op: 'fillRect', x: 10, y: 10, w: 1, h: 1 },
    ],
  }], 'p', 0);
  expect(depths).toEqual([0, 2]);
  expect(depth).toBe(0);
  expect(drawing.globalCompositeOperation).toBe('source-over');
});
