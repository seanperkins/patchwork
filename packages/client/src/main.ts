import {
  DEFAULT_ARENA_HEIGHT, DEFAULT_ARENA_WIDTH, type ClientMessage, type LayerBundlePayload,
  type LayerManifest, type RoomPhase, type RoomSettings, type ServerMessage, type TickCues, type TurnState,
} from '@patchwork/shared';
import { AudioSynth } from './engine/audioSynth';
import { CanvasShell } from './engine/canvasShell';
import { SnapshotInterpolator } from './engine/interpolator';
import { WsClient } from './net/wsClient';
import { SandboxRenderHost } from './sandbox/sandboxHost';
import { HudOverlay } from './ui/hudOverlay';
import { copyShareLink, LobbyView } from './ui/lobbyView';
import { ModStack } from './ui/modStack';
import { SecretPromptDrawer } from './ui/promptDrawer';
import './styles.css';

type MetaUpdate = Extract<ServerMessage, { type: 'layer:meta_update' }>;

const lobbyScreen = document.querySelector<HTMLElement>('#lobby')!;
const gameScreen = document.querySelector<HTMLElement>('#game')!;
const connection = document.querySelector<HTMLElement>('#connection')!;
const inviteButton = document.querySelector<HTMLButtonElement>('#game-invite')!;
const canvas = new CanvasShell(document.querySelector<HTMLCanvasElement>('#arena')!);
const audio = new AudioSynth();
const interpolation = new SnapshotInterpolator();

let playerId = '';
let hostId = '';
let phase: RoomPhase = 'lobby';
let turn: TurnState = { turnId: 0 };
let settings: RoomSettings = { seed: 'arena', mode: 'exquisite_corpse', revealMode: 'secret' };
let manifest: LayerManifest | undefined;
let stackKey = '';
let previousFrame = 0;
let lastTimelineEpoch: number | undefined;
let flashRevision = -1;
let manifestFlash: LayerManifest | undefined;
const bundles = new Map<string, Map<number, LayerBundlePayload>>();
const meta = new Map<string, MetaUpdate>();

const ws = new WsClient(onMessage, state => {
  connection.dataset.state = state;
  connection.textContent = state === 'online' ? 'Connected' : state === 'connecting' ? 'Connecting' : 'Offline';
  if (state === 'connecting' && !lobbyScreen.hidden) lobby.setNotice('Connecting to the room…');
  if (state === 'offline') {
    prompt.reset();
    if (!playerId) lobby.setNotice('The server could not be reached.');
  }
});
const sandbox = new SandboxRenderHost((layerId, version, message) => {
  ws.send({ type: 'layer:client_error', layerId, version, message });
  hud.banner({ text: 'A mutation renderer glitched. The round is still live.' });
});
const lobby = new LobbyView(document.querySelector<HTMLElement>('#lobby-controls')!, send, enter);
const hud = new HudOverlay(document.querySelector<HTMLElement>('#hud')!);
const prompt = new SecretPromptDrawer(document.querySelector<HTMLElement>('#prompt')!, {
  submit: text => ws.send({ type: 'turn:submit_prompt', prompt: text }),
  neutral: focused => ws.setPromptFocused(focused),
});
const stack = new ModStack(document.querySelector<HTMLElement>('#stack')!, send, muted => audio.setMuted(muted),
  message => hud.banner({ text: message }));

let invite = '';
inviteButton.addEventListener('click', async () => {
  if (await copyShareLink(invite)) hud.banner({ text: 'Invite copied.' });
  else hud.banner({ text: invite });
});

function send(message: ClientMessage): void {
  if (ws.send(message)) return;
  const text = 'Reconnecting to the room…';
  if (gameScreen.hidden) lobby.setNotice(text);
  else hud.banner({ text });
}

function enter(message: Extract<ClientMessage, { type: 'room:create' | 'room:join' }>): void {
  if (message.type === 'room:join') ws.join(message.roomCode, message.playerName);
  else {
    const { playerName, seed, mode, revealMode } = message;
    ws.create(playerName, { seed, mode, revealMode });
  }
}

function rememberBundle(layer: LayerBundlePayload): void {
  const versions = bundles.get(layer.layerId) ?? new Map<number, LayerBundlePayload>();
  const existing = versions.get(layer.version);
  if (!existing || existing.stackRevision <= layer.stackRevision) versions.set(layer.version, layer);
  bundles.set(layer.layerId, versions);
}

function refreshStack(): void {
  if (!manifest) return;
  const { layers, stackRevision } = manifest;
  const ordered = [...layers].sort((a, b) => a.order - b.order);
  const selected = ordered.map(entry => {
    const bundle = bundles.get(entry.layerId)?.get(entry.version);
    const update = meta.get(entry.layerId);
    const currentMeta = update?.stackRevision === stackRevision ? update : undefined;
    const revealed = currentMeta?.revealed ?? entry.revealed;
    return {
      ...entry, stackRevision, revealed,
      status: currentMeta?.status ?? entry.status,
      enabled: currentMeta?.enabled ?? entry.enabled,
      authorId: bundle?.authorId ?? '',
      authorName: bundle?.authorName ?? '',
      title: revealed ? currentMeta?.title ?? bundle?.title ?? 'Mutation' : 'Secret Mutation',
      summary: revealed ? currentMeta?.summary ?? bundle?.summary : undefined,
      prompt: revealed ? currentMeta?.prompt ?? bundle?.prompt : undefined,
      clientCode: bundle?.clientCode,
    };
  });
  stack.update(selected, playerId, hostId, phase, settings.mode);

  const enabled = selected.filter(layer => layer.enabled && layer.status === 'active');
  const ready = enabled.every(layer => layer.clientCode !== undefined);
  const signature = JSON.stringify([ws.connectionId, stackRevision, ready, enabled.map(layer => [layer.layerId, layer.version])]);
  if (stackKey === signature) return;
  stackKey = signature;
  sandbox.stage(ws.connectionId, stackRevision, ready ? enabled.map(layer => ({
    layerId: layer.layerId, version: layer.version, clientCode: layer.clientCode!,
  })) : []);
}

function applyManifest(next: LayerManifest): void {
  if (manifest && next.stackRevision < manifest.stackRevision) return;
  manifest = next;
  const active = new Map(next.layers.map(layer => [layer.layerId, layer.version]));
  for (const [id, versions] of bundles) {
    for (const [version, bundle] of versions) {
      if (bundle.stackRevision <= next.stackRevision && active.get(id) !== version) versions.delete(version);
    }
    if (versions.size === 0) bundles.delete(id);
  }
  for (const [id, update] of meta) {
    if (update.stackRevision < next.stackRevision || !active.has(id) && update.stackRevision === next.stackRevision) meta.delete(id);
  }
  if (next.settings) {
    settings = next.settings;
    lobby.updateSettings(settings);
  }
  if (next.dropFlash) manifestFlash = next;
  refreshStack();
}

function showPhase(): void {
  const active = phase !== 'lobby';
  lobbyScreen.hidden = active;
  gameScreen.hidden = !active;
  inviteButton.hidden = !active;
  const spotlightId = turn.spotlightPlayerId;
  const spotlight = spotlightId ? ws.snapshot?.world.players[spotlightId]?.name ?? '' : '';
  const actions: { label: string; click: () => void }[] = [];
  if (playerId && playerId === hostId) {
    if (phase === 'plotting' || phase === 'cooking') actions.push({ label: 'Skip Turn', click: () => send({ type: 'turn:skip' }) });
    if (phase === 'wave_plotting') actions.push({ label: 'Force Drop', click: () => send({ type: 'turn:force_drop' }) });
    if (phase === 'dropped' || phase === 'wave_dropped') actions.push({ label: 'Next Turn', click: () => send({ type: 'turn:next' }) });
  }
  prompt.update(phase, turn, playerId);
  hud.phase(phase, turn, spotlight, actions);
  refreshStack();
}

function cueFlash(revision: number): void {
  if (revision === flashRevision) return;
  flashRevision = revision;
  canvas.flash();
}

function applyCues(cues: TickCues, revision: number): void {
  for (const spec of cues.sfx) audio.play(spec);
  const banner = cues.banners.at(-1);
  if (banner) hud.banner(banner);
  if (cues.dropFlash) cueFlash(revision);
  canvas.cues({ ...cues, dropFlash: false });
}

function onMessage(message: ServerMessage): void {
  switch (message.type) {
    case 'room:joined': {
      ({ playerId, hostId, phase, settings } = message);
      turn = message.turnState;
      invite = new URL('/?room=' + encodeURIComponent(message.roomCode), location.href).href;
      history.replaceState(null, '', invite);
      lobby.joined(message.roomCode, message.providerName, settings, playerId === hostId);
      const roster = Object.values(message.world.players).map(player => ({ ...player, connected: true }));
      if (roster.length === 0) {
        lobby.players([{ id: playerId, name: 'You', color: '#d9ff85', score: 0, connected: true }], hostId);
      } else lobby.players(roster, hostId);
      canvas.reset();
      interpolation.flush();
      lastTimelineEpoch = message.timelineEpoch;
      interpolation.push(ws.snapshot!);
      prompt.reset();
      flashRevision = -1;
      manifestFlash = manifest = undefined;
      bundles.clear();
      meta.clear();
      for (const layer of message.bundles) rememberBundle(layer);
      applyManifest(message.manifest);
      showPhase();
      break;
    }
    case 'room:players':
      hostId = message.hostId;
      lobby.setHost(playerId === hostId);
      lobby.players(message.players, hostId);
      showPhase();
      break;
    case 'room:phase':
      phase = message.phase;
      turn = message.turnState;
      showPhase();
      break;
    case 'world:keyframe':
    case 'world:tick': {
      const snapshot = ws.snapshot;
      if (!snapshot || snapshot.timelineEpoch !== message.timelineEpoch || snapshot.world.tick !== message.tick) return;
      if (lastTimelineEpoch !== snapshot.timelineEpoch) {
        lastTimelineEpoch = snapshot.timelineEpoch;
        canvas.reset();
      }
      interpolation.push(snapshot);
      if (message.cues) applyCues(message.cues, message.stackRevision);
      break;
    }
    case 'layer:bundle':
      if (!manifest || message.stackRevision >= manifest.stackRevision) {
        rememberBundle(message);
        refreshStack();
      }
      break;
    case 'layer:manifest':
      applyManifest(message);
      break;
    case 'layer:meta_update': {
      if (manifest && message.stackRevision < manifest.stackRevision) break;
      meta.set(message.layerId, message);
      const entry = manifest?.layers.find(layer => layer.layerId === message.layerId);
      const bundle = entry && bundles.get(entry.layerId)?.get(entry.version);
      if (bundle && manifest?.stackRevision === message.stackRevision && message.revealed) {
        rememberBundle({ ...bundle, title: message.title ?? bundle.title, prompt: message.prompt ?? bundle.prompt,
          summary: message.summary ?? bundle.summary, revealed: true });
      }
      refreshStack();
      break;
    }
    case 'layer:removed':
      if (manifest?.stackRevision === message.stackRevision) {
        applyManifest({ ...manifest, layers: manifest.layers.filter(layer => layer.layerId !== message.layerId) });
      }
      break;
    case 'turn:rejected':
    case 'turn:fizzled':
      prompt.notice(message.reason, message.type === 'turn:fizzled');
      break;
    case 'room:recovered':
      hud.banner({ text: message.message });
      break;
    case 'room:error':
      if (!ws.snapshot) {
        playerId = hostId = '';
        phase = 'lobby';
        turn = { turnId: 0 };
        manifestFlash = manifest = undefined;
        sandbox.stage(ws.connectionId, 0, []);
        interpolation.flush();
        lobby.awaitingRoom();
        showPhase();
      }
      if (gameScreen.hidden) lobby.setNotice(message.message);
      else hud.banner({ text: message.message });
      break;
    case 'room:monster_exported': {
      const url = URL.createObjectURL(new Blob([JSON.stringify(message.snapshot, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'monster.patchwork.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      break;
    }
  }
}

let mouseX = 0;
let mouseY = 0;
canvas.element.addEventListener('pointermove', event => {
  const bounds = canvas.element.getBoundingClientRect();
  mouseX = (event.clientX - bounds.left) / bounds.width * DEFAULT_ARENA_WIDTH;
  mouseY = (event.clientY - bounds.top) / bounds.height * DEFAULT_ARENA_HEIGHT;
  ws.setAim(mouseX, mouseY);
});

function frame(now: number): void {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - (previousFrame || now)) / 1000);
  previousFrame = now;
  if (!gameScreen.hidden) {
    const clock = Date.now();
    prompt.tick(clock);
    hud.tick(clock, now);
    const snapshot = interpolation.sample(now);
    if (snapshot) {
      const { world, stackRevision, timelineEpoch } = snapshot;
      if (manifestFlash && manifestFlash.timelineEpoch === timelineEpoch && manifestFlash.stackRevision === stackRevision &&
          world.tick >= manifestFlash.effectiveTick) {
        cueFlash(stackRevision);
        manifestFlash = undefined;
      }
      const layers = manifest?.stackRevision === stackRevision && world.tick >= manifest.effectiveTick
        ? sandbox.render(ws.connectionId, stackRevision, world, {
          playerId, time: world.time, dt, width: DEFAULT_ARENA_WIDTH, height: DEFAULT_ARENA_HEIGHT, mouseX, mouseY,
        })
        : [];
      canvas.draw(world, layers, playerId, dt);
      hud.badges(world.hud);
    }
  }
}

window.addEventListener('pointerdown', () => void audio.unlock(), { once: true });
window.addEventListener('keydown', () => void audio.unlock(), { once: true });
requestAnimationFrame(frame);
ws.rejoinFromUrl(new URL(location.href).searchParams.get('room')?.trim().toUpperCase() ?? '');
