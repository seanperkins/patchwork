// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { WsClient } from '../src/net/wsClient';
import { SecretPromptDrawer } from '../src/ui/promptDrawer';
import { ModStack } from '../src/ui/modStack';
import { LobbyView, copyShareLink } from '../src/ui/lobbyView';
import { HudOverlay } from '../src/ui/hudOverlay';
import type { LayerBundlePayload, ServerMessage } from '@patchwork/shared';

const markup = '<img src=x onerror=alert(1)>';
const settings = { seed: 'arena', mode: 'exquisite_corpse', revealMode: 'secret' } as const;
const layer: LayerBundlePayload = {
  stackRevision: 1, layerId: 'l', version: 1, order: 0, authorId: 'p', authorName: markup,
  title: markup, summary: markup, enabled: true, status: 'active', revealed: false,
  prompt: markup, clientCode: '',
};

function fixture() {
  const root = document.createElement('div');
  document.body.append(root);
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('neutrals held movement on prompt focus and keeps game keys suppressed', () => {
  const messages: { type: string; right?: boolean }[] = [];
  const socket = new EventTarget() as unknown as WebSocket;
  Object.assign(socket, { readyState: 1, send: (data: string) => messages.push(JSON.parse(data)), close: vi.fn() });
  const ws = new WsClient(() => {}, () => {}, () => socket);
  ws.join('ABCD', 'Ada');
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
    type: 'room:joined', roomCode: 'ABCD', playerId: 'p', reconnectToken: 'private', hostId: 'p',
    providerName: 'mock', settings, phase: 'plotting', turnState: { turnId: 1 },
    stackRevision: 0, timelineEpoch: 0, manifest: { stackRevision: 0, timelineEpoch: 0, effectiveTick: 0, layers: [] },
    bundles: [], world: { arena: {}, players: {}, entities: [], surfaces: [], hud: [], state: {}, events: [], tick: 0, time: 0, round: 1 },
  } satisfies ServerMessage) }));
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
