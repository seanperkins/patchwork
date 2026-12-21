import { randomBytes, timingSafeEqual } from 'node:crypto';
import type WebSocket from 'ws';
import {
  CAPS,
  encodeEntityTuple,
  type BannerCue,
  type LayerBundlePayload,
  type LayerManifest,
  type LayerManifestEntry,
  type LayerStatus,
  type MonsterSnapshot,
  type PlayerInput,
  type PlayerSummary,
  type PromptMode,
  type RevealMode,
  type RoomSettings,
  type SeedType,
  type ServerMessage,
  type TickCues,
  type World,
} from '@patchwork/shared';
import { compileLayerSource, type CompiledLayer } from '../compiler/index.js';
import {
  preScreenPrompt,
  type GenerationContext,
  type LayerGenerator,
} from '../generators/index.js';
import { PreFlightPool, type PreFlightActiveLayer } from '../preflight/index.js';
import {
  SimHost,
  type SimCheckpoint,
  type SimHostOptions,
  type SimPlayerInfo,
  type SimQuarantineEvent,
  type SimRecoveredEvent,
  type SimTickEvent,
} from '../sim/index.js';
import {
  buildMonsterSnapshot,
  isValidMode,
  isValidRevealMode,
  isValidSeed,
  measureExportEnvelopeBytes,
  validateAndCompileMonsterImport,
  validateMonsterSnapshotSchema,
} from './monsterIo.js';
import {
  TurnMachine,
  type TurnTimerConfig,
  type WaveSubmission,
} from './turnMachine.js';

const MAX_CHECKPOINTS = 10;
const MAX_REPAIRS = 2;
const BACKPRESSURE_THRESHOLD_BYTES = 64 * 1024;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // readable uppercase A-Z
const PLAYER_COLORS = [
  '#f43f5e',
  '#38bdf8',
  '#a3e635',
  '#fb923c',
  '#c084fc',
  '#2dd4bf',
  '#facc15',
  '#f472b6',
  '#60a5fa',
  '#4ade80',
  '#fb7185',
  '#e879f9',
  '#22d3ee',
  '#f59e0b',
  '#818cf8',
  '#34d399',
];

const NEUTRAL_INPUT: PlayerInput = {
  up: false,
  down: false,
  left: false,
  right: false,
  jump: false,
  action: false,
  aimX: 0,
  aimY: 0,
  seq: 0,
};

export interface ClientConnection {
  ws: WebSocket;
  playerId: string;
  roomCode: string;
  lastArenaRev: number;
  lastSurfacesRev: number;
  lastHudRev: number;
  lastLayerStatesRev: number;
  lastEpoch: number;
  pendingDropFlash: boolean;
}

interface PlayerSeat {
  id: string;
  name: string;
  color: string;
  reconnectToken: string;
  joinedAt: number;
  connected: boolean;
  disconnectedAt: number | null;
  conn: ClientConnection | null;
  spotlightGraceTimer: NodeJS.Timeout | null;
  hostGraceTimer: NodeJS.Timeout | null;
  seatHoldTimer: NodeJS.Timeout | null;
}

interface StoredLayer {
  layerId: string;
  version: number;
  order: number;
  authorId: string;
  authorName: string;
  title: string;
  summary: string;
  prompt: string;
  source: string;
  serverCode: string;
  clientCode: string;
  enabled: boolean;
  status: LayerStatus;
  revealed: boolean;
  batchId: string;
  clientErrorReporters: Set<string>;
}

type StoredLayerSnapshot = Omit<StoredLayer, 'clientErrorReporters'>;

interface RoomCheckpoint {
  simCheckpoint: SimCheckpoint;
  layersSnapshot: StoredLayerSnapshot[];
}

interface PublishRevisionOptions {
  stackRevision: number;
  timelineEpoch: number;
  effectiveTick: number;
  bundleLayerIds?: string[];
  includeSettings?: boolean;
  dropFlash?: boolean;
  sendKeyframe?: boolean;
  removedLayerId?: string;
  metaUpdateLayerIds?: string[];
  recoveredMessage?: { message: string; quarantinedLayerId?: string };
}

type CookSingleResult =
  | { status: 'ok'; source: string; compiled: CompiledLayer; validatedStackRev: number }
  | { status: 'rejected'; reason: string }
  | { status: 'fizzled'; reason: string };

class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(maxConcurrency: number) {
    this.available = Math.max(1, maxConcurrency);
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Aborted while waiting for LLM slot'));
    }
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('Aborted while waiting for LLM slot'));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.waiters.push(waiter);
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      if (waiter.signal?.aborted) continue;
      waiter.resolve();
      return;
    }
    this.available += 1;
  }
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === 1 /* OPEN */) {
    ws.send(JSON.stringify(msg));
  }
}

function sendRaw(ws: WebSocket, raw: string): void {
  if (ws.readyState === 1 /* OPEN */) {
    ws.send(raw);
  }
}

function sanitizePlayerName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
  return trimmed.length > 0 ? trimmed : null;
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function cloneLayerSnapshot(layers: StoredLayer[]): StoredLayerSnapshot[] {
  return layers.map((l) => ({
    layerId: l.layerId,
    version: l.version,
    order: l.order,
    authorId: l.authorId,
    authorName: l.authorName,
    title: l.title,
    summary: l.summary,
    prompt: l.prompt,
    source: l.source,
    serverCode: l.serverCode,
    clientCode: l.clientCode,
    enabled: l.enabled,
    status: l.status,
    revealed: l.revealed,
    batchId: l.batchId,
  }));
}

export interface RoomManagerOptions {
  generator: LayerGenerator;
  timers?: Partial<TurnTimerConfig>;
  simHostOptions?: SimHostOptions;
}

export class Room {
  readonly code: string;
  readonly simHost: SimHost;
  readonly turnMachine: TurnMachine;
  settings: RoomSettings;
  hostId: string;

  private readonly manager: RoomManager;
  private readonly seats = new Map<string, PlayerSeat>();
  private readonly layers: StoredLayer[] = [];
  private readonly checkpoints: RoomCheckpoint[] = [];
  private readonly pendingBanners: BannerCue[] = [];
  private readonly heldCommits: Array<{
    turnId: number;
    abortController: AbortController;
    allowAbortedSignal?: boolean;
    run: () => Promise<void>;
    onError: (err: unknown) => void;
  }> = [];
  private readonly activeRetryLayerIds = new Set<string>();

  private mutationQueue: Promise<void> = Promise.resolve();
  private activeCookAbort: AbortController | null = null;
  private emptyRoomTimer: NodeJS.Timeout | null = null;
  private simPaused = false;
  private destroyed = false;

  private nextPlayerSeq = 1;
  private nextLayerSeq = 1;
  private nextBatchSeq = 1;
  private nextAttemptSeq = 1;
  private joinOrderSeq = 1;

  private stackRevision = 0;
  private timelineEpoch = 0;
  private lastEffectiveTick = 0;
  private lastDropBatchId = '';

  private arenaRev = 1;
  private surfacesRev = 1;
  private hudRev = 1;
  private layerStatesRev = 1;
  private lastArenaJson = '';
  private lastSurfacesJson = '';
  private lastHudJson = '';
  private lastLayerStatesJson = '';

  constructor(
    code: string,
    settings: RoomSettings,
    manager: RoomManager,
    timers?: Partial<TurnTimerConfig>,
    simHostOptions?: SimHostOptions,
  ) {
    this.code = code;
    this.settings = { ...settings };
    this.hostId = '';
    this.manager = manager;
    this.turnMachine = new TurnMachine(timers);
    this.simHost = new SimHost(simHostOptions);
  }

  async init(creatorWs: WebSocket, creatorName: string): Promise<ClientConnection> {
    const seat = this.createSeat(creatorName);
    this.hostId = seat.id;

    await this.simHost.start(this.settings.seed, [
      { id: seat.id, name: seat.name, color: seat.color },
    ]);

    const snap = this.simHost.getSnapshot();
    this.stackRevision = snap.stackRevision;
    this.timelineEpoch = snap.timelineEpoch;
    this.lastEffectiveTick = snap.world.tick;
    this.syncStaticJson(snap.world);

    this.simHost.onTick((ev) => this.handleSimTick(ev));
    this.simHost.onLayerQuarantined((ev) => this.handleSimQuarantine(ev));
    this.simHost.onRecovered((ev) => this.handleSimRecovered(ev));

    const conn = this.attachConnection(seat, creatorWs);
    this.sendJoinedSnapshot(conn, seat);
    this.broadcastPlayers();
    return conn;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  getConnectedPlayerIds(): string[] {
    const ids: string[] = [];
    for (const s of this.seats.values()) {
      if (s.connected) ids.push(s.id);
    }
    return ids;
  }

  getConnectionForTest(playerId: string): ClientConnection | undefined {
    return this.seats.get(playerId)?.conn ?? undefined;
  }

  private getConnectedCount(): number {
    let count = 0;
    for (const s of this.seats.values()) {
      if (s.connected) count += 1;
    }
    return count;
  }

  private getActiveRosterInfo(): SimPlayerInfo[] {
    const out: SimPlayerInfo[] = [];
    for (const s of this.seats.values()) {
      out.push({ id: s.id, name: s.name, color: s.color });
    }
    return out;
  }

  private createSeat(name: string): PlayerSeat {
    const seq = this.nextPlayerSeq++;
    const color = PLAYER_COLORS[(seq - 1) % PLAYER_COLORS.length];
    const seat: PlayerSeat = {
      id: `p_${seq}`,
      name,
      color,
      reconnectToken: randomHex(16),
      joinedAt: this.joinOrderSeq++,
      connected: false,
      disconnectedAt: null,
      conn: null,
      spotlightGraceTimer: null,
      hostGraceTimer: null,
      seatHoldTimer: null,
    };
    this.seats.set(seat.id, seat);
    return seat;
  }

  private clearSeatTimers(seat: PlayerSeat): void {
    if (seat.spotlightGraceTimer) {
      clearTimeout(seat.spotlightGraceTimer);
      seat.spotlightGraceTimer = null;
    }
    if (seat.hostGraceTimer) {
      clearTimeout(seat.hostGraceTimer);
      seat.hostGraceTimer = null;
    }
    if (seat.seatHoldTimer) {
      clearTimeout(seat.seatHoldTimer);
      seat.seatHoldTimer = null;
    }
  }

  private attachConnection(seat: PlayerSeat, ws: WebSocket): ClientConnection {
    if (seat.conn && seat.conn.ws !== ws) {
      const oldWs = seat.conn.ws;
      seat.conn = null;
      if (oldWs.readyState === 1) {
        oldWs.close(4001, 'Replaced by reconnect');
      }
    }
    const conn: ClientConnection = {
      ws,
      playerId: seat.id,
      roomCode: this.code,
      lastArenaRev: this.arenaRev,
      lastSurfacesRev: this.surfacesRev,
      lastHudRev: this.hudRev,
      lastLayerStatesRev: this.layerStatesRev,
      lastEpoch: this.timelineEpoch,
      pendingDropFlash: false,
    };
    seat.connected = true;
    seat.disconnectedAt = null;
    seat.conn = conn;
    return conn;
  }

  private enqueueSafeMutation(
    fn: () => Promise<void>,
    onError?: (err: unknown) => void,
  ): void {
    void this.enqueueMutation(fn).catch((err) => {
      onError?.(err);
    });
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private syncStaticJson(world: World): void {
    const arenaJson = JSON.stringify(world.arena);
    if (arenaJson !== this.lastArenaJson) {
      this.lastArenaJson = arenaJson;
      this.arenaRev += 1;
    }
    const surfacesJson = JSON.stringify(world.surfaces);
    if (surfacesJson !== this.lastSurfacesJson) {
      this.lastSurfacesJson = surfacesJson;
      this.surfacesRev += 1;
    }
    const hudJson = JSON.stringify(world.hud);
    if (hudJson !== this.lastHudJson) {
      this.lastHudJson = hudJson;
      this.hudRev += 1;
    }
    const stateJson = JSON.stringify(world.state);
    if (stateJson !== this.lastLayerStatesJson) {
      this.lastLayerStatesJson = stateJson;
      this.layerStatesRev += 1;
    }
  }

  private buildManifest(
    stackRevision: number,
    timelineEpoch: number,
    effectiveTick: number,
    opts?: { includeSettings?: boolean; dropFlash?: boolean },
  ): LayerManifest {
    const entries: LayerManifestEntry[] = this.layers.map((l) => ({
      layerId: l.layerId,
      version: l.version,
      order: l.order,
      enabled: l.enabled,
      status: l.status,
      revealed: l.revealed,
    }));
    const manifest: LayerManifest = {
      stackRevision,
      timelineEpoch,
      effectiveTick,
      layers: entries,
    };
    if (opts?.includeSettings) {
      manifest.settings = { ...this.settings };
    }
    if (opts?.dropFlash) {
      manifest.dropFlash = true;
    }
    return manifest;
  }

  private buildBundle(layer: StoredLayer, stackRevision: number): LayerBundlePayload {
    const payload: LayerBundlePayload = {
      stackRevision,
      layerId: layer.layerId,
      version: layer.version,
      order: layer.order,
      authorId: layer.authorId,
      authorName: layer.authorName,
      title: layer.revealed ? layer.title : 'Secret Mutation',
      enabled: layer.enabled,
      status: layer.status,
      revealed: layer.revealed,
      clientCode: layer.clientCode,
    };
    if (layer.revealed) {
      payload.summary = layer.summary;
      payload.prompt = layer.prompt;
    }
    return payload;
  }

  private sendJoinedSnapshot(conn: ClientConnection, seat: PlayerSeat): void {
    const snap = this.simHost.getSnapshot();
    this.syncStaticJson(snap.world);
    conn.lastArenaRev = this.arenaRev;
    conn.lastSurfacesRev = this.surfacesRev;
    conn.lastHudRev = this.hudRev;
    conn.lastLayerStatesRev = this.layerStatesRev;
    conn.lastEpoch = snap.timelineEpoch;
    conn.pendingDropFlash = false;

    const manifest = this.buildManifest(
      snap.stackRevision,
      snap.timelineEpoch,
      this.lastEffectiveTick,
      { includeSettings: true },
    );
    const bundles = this.layers.map((l) => this.buildBundle(l, snap.stackRevision));

    sendJson(conn.ws, {
      type: 'room:joined',
      roomCode: this.code,
      playerId: seat.id,
      reconnectToken: seat.reconnectToken,
      hostId: this.hostId,
      providerName: this.manager.generator.name,
      settings: { ...this.settings },
      phase: this.turnMachine.phase,
      turnState: this.turnMachine.getTurnState(this.getConnectedPlayerIds()),
      stackRevision: snap.stackRevision,
      timelineEpoch: snap.timelineEpoch,
      manifest,
      bundles,
      world: snap.world,
    });
  }

  private broadcast(msg: ServerMessage): void {
    const raw = JSON.stringify(msg);
    for (const seat of this.seats.values()) {
      if (seat.connected && seat.conn) {
        sendRaw(seat.conn.ws, raw);
      }
    }
  }

  private sendToPlayer(playerId: string, msg: ServerMessage): void {
    const seat = this.seats.get(playerId);
    if (seat?.connected && seat.conn) {
      sendJson(seat.conn.ws, msg);
    }
  }

  private broadcastPlayers(): void {
    const snap = this.simHost.getSnapshot();
    const players: PlayerSummary[] = [];
    for (const seat of this.seats.values()) {
      const worldPlayer = snap.world.players[seat.id];
      players.push({
        id: seat.id,
        name: seat.name,
        color: seat.color,
        score: worldPlayer?.score ?? 0,
        connected: seat.connected,
      });
    }
    this.broadcast({
      type: 'room:players',
      players,
      hostId: this.hostId,
    });
  }

  private broadcastPhase(): void {
    this.broadcast({
      type: 'room:phase',
      phase: this.turnMachine.phase,
      turnState: this.turnMachine.getTurnState(this.getConnectedPlayerIds()),
    });
  }

  private pushBanner(text: string, color?: string): void {
    this.pendingBanners.push({ text: text.slice(0, 100), color });
  }

  private publishRevision(opts: PublishRevisionOptions): void {
    this.stackRevision = opts.stackRevision;
    this.timelineEpoch = opts.timelineEpoch;
    this.lastEffectiveTick = opts.effectiveTick;

    if (opts.bundleLayerIds && opts.bundleLayerIds.length > 0) {
      const byId = new Map(this.layers.map((l) => [l.layerId, l]));
      for (const lid of opts.bundleLayerIds) {
        const layer = byId.get(lid);
        if (!layer) continue;
        this.broadcast({
          type: 'layer:bundle',
          ...this.buildBundle(layer, opts.stackRevision),
        });
      }
    }

    const manifest = this.buildManifest(
      opts.stackRevision,
      opts.timelineEpoch,
      opts.effectiveTick,
      {
        includeSettings: opts.includeSettings,
        dropFlash: opts.dropFlash,
      },
    );
    this.broadcast({ type: 'layer:manifest', ...manifest });

    if (opts.removedLayerId) {
      this.broadcast({
        type: 'layer:removed',
        stackRevision: opts.stackRevision,
        layerId: opts.removedLayerId,
      });
    }

    if (opts.metaUpdateLayerIds && opts.metaUpdateLayerIds.length > 0) {
      const byId = new Map(this.layers.map((l) => [l.layerId, l]));
      for (const lid of opts.metaUpdateLayerIds) {
        const layer = byId.get(lid);
        if (!layer) continue;
        this.broadcast({
          type: 'layer:meta_update',
          stackRevision: opts.stackRevision,
          layerId: layer.layerId,
          enabled: layer.enabled,
          status: layer.status,
          revealed: layer.revealed,
          ...(layer.revealed
            ? {
                title: layer.title,
                summary: layer.summary,
                prompt: layer.prompt,
              }
            : {}),
        });
      }
    }

    if (opts.recoveredMessage) {
      this.broadcast({
        type: 'room:recovered',
        stackRevision: opts.stackRevision,
        timelineEpoch: opts.timelineEpoch,
        message: opts.recoveredMessage.message,
        quarantinedLayerId: opts.recoveredMessage.quarantinedLayerId,
      });
    }

    if (opts.dropFlash) {
      for (const seat of this.seats.values()) {
        if (seat.conn) seat.conn.pendingDropFlash = true;
      }
    }

    if (opts.sendKeyframe) {
      const snap = this.simHost.getSnapshot();
      this.syncStaticJson(snap.world);
      const cues = this.drainPendingBannersAsCues();
      const kfMsg: ServerMessage = {
        type: 'world:keyframe',
        tick: snap.world.tick,
        time: snap.world.time,
        stackRevision: opts.stackRevision,
        timelineEpoch: opts.timelineEpoch,
        world: snap.world,
        ...(cues ? { cues } : {}),
      };
      const raw = JSON.stringify(kfMsg);
      for (const seat of this.seats.values()) {
        if (seat.connected && seat.conn) {
          sendRaw(seat.conn.ws, raw);
          seat.conn.lastArenaRev = this.arenaRev;
          seat.conn.lastSurfacesRev = this.surfacesRev;
          seat.conn.lastHudRev = this.hudRev;
          seat.conn.lastLayerStatesRev = this.layerStatesRev;
          seat.conn.lastEpoch = opts.timelineEpoch;
          seat.conn.pendingDropFlash = false;
        }
      }
    }
  }

  private drainPendingBannersAsCues(): TickCues | undefined {
    if (this.pendingBanners.length === 0) return undefined;
    const banners = this.pendingBanners.splice(0);
    return { sfx: [], particles: [], banners };
  }

  private handleSimTick(ev: SimTickEvent): void {
    if (this.destroyed) return;
    this.syncStaticJson(ev.world);

    const extraBanners = this.pendingBanners.splice(0);
    const baseCues: TickCues =
      extraBanners.length > 0
        ? {
            ...ev.cues,
            banners: [...ev.cues.banners, ...extraBanners],
          }
        : ev.cues;

    const encodedEntities = ev.world.entities.map(encodeEntityTuple);
    let cachedKeyframeRaw: string | null = null;

    for (const seat of this.seats.values()) {
      const conn = seat.conn;
      if (!seat.connected || !conn) continue;

      if (baseCues.dropFlash) {
        conn.pendingDropFlash = true;
      }

      if (conn.ws.bufferedAmount > BACKPRESSURE_THRESHOLD_BYTES) {
        continue;
      }

      const clientCues: TickCues = conn.pendingDropFlash
        ? { ...baseCues, dropFlash: true }
        : baseCues;

      const epochChanged = conn.lastEpoch !== ev.timelineEpoch;
      if (!epochChanged) {
        const tickMsg: Extract<ServerMessage, { type: 'world:tick' }> = {
          type: 'world:tick',
          tick: ev.world.tick,
          time: ev.world.time,
          stackRevision: ev.stackRevision,
          timelineEpoch: ev.timelineEpoch,
          players: ev.world.players,
          entities: encodedEntities,
          cues: clientCues,
        };
        if (conn.lastArenaRev < this.arenaRev) tickMsg.arena = ev.world.arena;
        if (conn.lastSurfacesRev < this.surfacesRev) tickMsg.surfaces = ev.world.surfaces;
        if (conn.lastHudRev < this.hudRev) tickMsg.hud = ev.world.hud;
        if (conn.lastLayerStatesRev < this.layerStatesRev) tickMsg.layerStates = ev.world.state;

        const tickRaw = JSON.stringify(tickMsg);
        if (Buffer.byteLength(tickRaw, 'utf8') <= CAPS.MAX_TICK_WIRE_BYTES) {
          sendRaw(conn.ws, tickRaw);
          conn.lastArenaRev = this.arenaRev;
          conn.lastSurfacesRev = this.surfacesRev;
          conn.lastHudRev = this.hudRev;
          conn.lastLayerStatesRev = this.layerStatesRev;
          conn.lastEpoch = ev.timelineEpoch;
          conn.pendingDropFlash = false;
          continue;
        }
      }

      if (!cachedKeyframeRaw || conn.pendingDropFlash) {
        const kfRaw = JSON.stringify({
          type: 'world:keyframe',
          tick: ev.world.tick,
          time: ev.world.time,
          stackRevision: ev.stackRevision,
          timelineEpoch: ev.timelineEpoch,
          world: ev.world,
          cues: clientCues,
        } satisfies ServerMessage);
        if (!conn.pendingDropFlash) cachedKeyframeRaw = kfRaw;
        sendRaw(conn.ws, kfRaw);
      } else {
        sendRaw(conn.ws, cachedKeyframeRaw);
      }

      conn.lastArenaRev = this.arenaRev;
      conn.lastSurfacesRev = this.surfacesRev;
      conn.lastHudRev = this.hudRev;
      conn.lastLayerStatesRev = this.layerStatesRev;
      conn.lastEpoch = ev.timelineEpoch;
      conn.pendingDropFlash = false;
    }
  }

  private handleSimQuarantine(ev: SimQuarantineEvent): void {
    if (this.destroyed) return;
    const layer = this.layers.find((l) => l.layerId === ev.layerId);
    if (!layer) return;
    layer.enabled = false;
    layer.status = 'quarantined';
    this.pushBanner(`Turn #${layer.order + 1} glitched out and was quarantined!`, '#f43f5e');
    this.publishRevision({
      stackRevision: ev.stackRevision,
      timelineEpoch: this.timelineEpoch,
      effectiveTick: ev.world.tick,
      metaUpdateLayerIds: [ev.layerId],
    });
  }

  private handleSimRecovered(ev: SimRecoveredEvent): void {
    if (this.destroyed) return;
    const snap = this.simHost.getSnapshot();
    const statusById = new Map(snap.layers.map((l) => [l.layerId, l]));
    for (const l of this.layers) {
      const s = statusById.get(l.layerId);
      if (s) {
        l.enabled = s.enabled;
        l.status = s.status;
      }
    }
    this.publishRevision({
      stackRevision: ev.stackRevision,
      timelineEpoch: ev.timelineEpoch,
      effectiveTick: ev.world.tick,
      sendKeyframe: true,
      metaUpdateLayerIds: ev.quarantinedLayerId ? [ev.quarantinedLayerId] : undefined,
      recoveredMessage: {
        message: ev.message,
        quarantinedLayerId: ev.quarantinedLayerId,
      },
    });
  }

  private armDisconnectTimersForSeat(seat: PlayerSeat): void {
    if (this.destroyed || seat.connected) return;
    const elapsedMs = seat.disconnectedAt !== null ? Math.max(0, Date.now() - seat.disconnectedAt) : 0;

    if (
      !seat.spotlightGraceTimer &&
      this.turnMachine.phase === 'plotting' &&
      this.turnMachine.spotlightPlayerId === seat.id
    ) {
      const expectedTurnId = this.turnMachine.turnId;
      const delayMs = Math.max(0, this.turnMachine.timers.spotlightGraceMs - elapsedMs);
      seat.spotlightGraceTimer = setTimeout(() => {
        seat.spotlightGraceTimer = null;
        if (
          this.destroyed ||
          seat.connected ||
          this.turnMachine.phase !== 'plotting' ||
          this.turnMachine.turnId !== expectedTurnId ||
          this.turnMachine.spotlightPlayerId !== seat.id
        ) {
          return;
        }
        this.startNextPlottingTurn(true);
      }, delayMs);
    }

    if (!seat.hostGraceTimer && this.hostId === seat.id) {
      const delayMs = Math.max(0, this.turnMachine.timers.hostGraceMs - elapsedMs);
      seat.hostGraceTimer = setTimeout(() => {
        seat.hostGraceTimer = null;
        if (this.destroyed || seat.connected || this.hostId !== seat.id) return;
        const connectedSeats = [...this.seats.values()]
          .filter((s) => s.connected)
          .sort((a, b) => a.joinedAt - b.joinedAt);
        if (connectedSeats.length > 0) {
          this.hostId = connectedSeats[0].id;
          this.broadcastPlayers();
        }
      }, delayMs);
    }

    if (!seat.seatHoldTimer) {
      const delayMs = Math.max(0, this.turnMachine.timers.seatHoldMs - elapsedMs);
      seat.seatHoldTimer = setTimeout(() => {
        seat.seatHoldTimer = null;
        if (this.destroyed || seat.connected) return;
        this.clearSeatTimers(seat);
        this.seats.delete(seat.id);
        if (this.hostId === seat.id) {
          const connectedSeats = [...this.seats.values()]
            .filter((s) => s.connected)
            .sort((a, b) => a.joinedAt - b.joinedAt);
          if (connectedSeats.length > 0) {
            this.hostId = connectedSeats[0].id;
          }
        }
        this.enqueueSafeMutation(async () => {
          if (this.destroyed) return;
          await this.simHost.removePlayer(seat.id);
          this.broadcastPlayers();
        });
      }, delayMs);
    }
  }

  private scheduleEmptyRoomPause(): void {
    this.turnMachine.pause();
    if (this.emptyRoomTimer) clearTimeout(this.emptyRoomTimer);
    this.emptyRoomTimer = setTimeout(() => {
      this.emptyRoomTimer = null;
      if (this.getConnectedCount() === 0 && !this.destroyed) {
        void this.manager.destroyRoom(this.code);
      }
    }, this.turnMachine.timers.emptyRoomExpiryMs);

    this.enqueueSafeMutation(async () => {
      if (this.destroyed || this.getConnectedCount() > 0) return;
      if (!this.simPaused) {
        await this.simHost.pause();
        this.simPaused = true;
      }
    });
  }

  async joinPlayer(
    ws: WebSocket,
    rawName: string,
    reconnectToken?: string,
  ): Promise<ClientConnection | null> {
    if (this.destroyed) {
      sendJson(ws, { type: 'room:error', message: 'Room no longer exists.' });
      return null;
    }

    const name = sanitizePlayerName(rawName);
    if (!name) {
      sendJson(ws, { type: 'room:error', message: 'Display name is required.' });
      return null;
    }

    let seat: PlayerSeat | undefined;
    if (typeof reconnectToken === 'string' && reconnectToken.length > 0) {
      for (const candidate of this.seats.values()) {
        if (tokensEqual(candidate.reconnectToken, reconnectToken)) {
          seat = candidate;
          break;
        }
      }
    }

    const isReconnect = seat !== undefined;

    if (!seat) {
      if (this.seats.size >= CAPS.MAX_PLAYERS_PER_ROOM) {
        sendJson(ws, { type: 'room:error', message: 'Room is full.' });
        return null;
      }
      seat = this.createSeat(name);
    } else {
      this.clearSeatTimers(seat);
    }

    // Cancel empty-room expiry only after validation succeeds
    if (this.emptyRoomTimer) {
      clearTimeout(this.emptyRoomTimer);
      this.emptyRoomTimer = null;
    }

    if (!this.seats.has(this.hostId)) {
      this.hostId = seat.id;
    }

    const conn = this.attachConnection(seat, ws);
    let joinOk = false;

    try {
      await this.enqueueMutation(async () => {
        if (this.destroyed) return;
        if (this.simPaused) {
          await this.simHost.resume();
          this.simPaused = false;
        }
        const wasTurnPaused = this.turnMachine.isPaused;
        if (wasTurnPaused && this.getConnectedCount() > 0) {
          this.turnMachine.resume();
        }
        if (!isReconnect) {
          await this.simHost.addPlayer({ id: seat.id, name: seat.name, color: seat.color });
        } else {
          this.simHost.setInput(seat.id, NEUTRAL_INPUT);
        }

        // Re-arm grace/hold timers for any other disconnected seats (e.g. solo host who left earlier)
        for (const other of this.seats.values()) {
          if (!other.connected) {
            this.armDisconnectTimersForSeat(other);
          }
        }

        if (this.turnMachine.phase === 'plotting' && !this.turnMachine.spotlightPlayerId) {
          this.startNextPlottingTurn(false);
        }

        joinOk = true;
        this.sendJoinedSnapshot(conn, seat);
        this.broadcastPlayers();
        if (wasTurnPaused && this.turnMachine.phase !== 'lobby') {
          this.broadcastPhase();
        }
      });
    } catch (err) {
      if (!joinOk) {
        if (seat.conn === conn) {
          seat.connected = false;
          seat.conn = null;
        }
        if (!isReconnect) {
          this.clearSeatTimers(seat);
          this.seats.delete(seat.id);
          if (this.hostId === seat.id) {
            const nextHost = [...this.seats.values()]
              .filter((s) => s.connected)
              .sort((a, b) => a.joinedAt - b.joinedAt)[0];
            this.hostId = nextHost?.id ?? '';
          }
        } else if (this.getConnectedCount() > 0) {
          this.armDisconnectTimersForSeat(seat);
        }
        if (this.getConnectedCount() === 0 && !this.destroyed) {
          this.scheduleEmptyRoomPause();
        }
        sendJson(ws, {
          type: 'room:error',
          message: err instanceof Error ? err.message : 'Failed to join room.',
        });
        return null;
      }
    }

    if (joinOk && this.heldCommits.length > 0 && !this.destroyed) {
      this.enqueueSafeMutation(() => this.drainHeldCommits());
    }

    return joinOk ? conn : null;
  }

  handleDisconnect(conn: ClientConnection): void {
    if (this.destroyed) return;
    const seat = this.seats.get(conn.playerId);
    if (!seat || seat.conn !== conn) return;

    seat.connected = false;
    seat.disconnectedAt = Date.now();
    seat.conn = null;
    this.simHost.setInput(seat.id, NEUTRAL_INPUT);

    const remainingConnected = this.getConnectedCount();

    if (remainingConnected === 0) {
      // Empty room: clear grace timers that have no target, pause turn timers & SimHost after committing settles
      for (const s of this.seats.values()) {
        this.clearSeatTimers(s);
      }
      this.scheduleEmptyRoomPause();
      return;
    }

    this.broadcastPlayers();
    this.armDisconnectTimersForSeat(seat);
  }

  handleInput(conn: ClientConnection, input: PlayerInput): void {
    if (this.destroyed || this.simPaused) return;
    const seat = this.seats.get(conn.playerId);
    if (!seat || seat.conn !== conn) return;
    this.simHost.setInput(conn.playerId, input);
  }

  handleUpdateSettings(
    conn: ClientConnection,
    patch: { seed?: unknown; mode?: unknown; revealMode?: unknown },
  ): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can change room settings.' });
      return;
    }
    if (this.turnMachine.phase !== 'lobby') {
      sendJson(conn.ws, { type: 'room:error', message: 'Settings can only be changed in the lobby.' });
      return;
    }

    const nextSeed = patch.seed !== undefined ? patch.seed : this.settings.seed;
    const nextMode = patch.mode !== undefined ? patch.mode : this.settings.mode;
    const nextReveal = patch.revealMode !== undefined ? patch.revealMode : this.settings.revealMode;
    if (!isValidSeed(nextSeed) || !isValidMode(nextMode) || !isValidRevealMode(nextReveal)) {
      sendJson(conn.ws, { type: 'room:error', message: 'Invalid room settings.' });
      return;
    }

    const seedChanged = nextSeed !== this.settings.seed;
    this.settings = { seed: nextSeed, mode: nextMode, revealMode: nextReveal };

    this.enqueueSafeMutation(async () => {
      if (this.destroyed) return;
      if (seedChanged) {
        const { stackRevision, timelineEpoch } = await this.simHost.resetRound(
          this.settings.seed,
          this.getActiveRosterInfo(),
        );
        const snap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision,
          timelineEpoch,
          effectiveTick: snap.world.tick,
          includeSettings: true,
          sendKeyframe: true,
        });
      } else {
        const snap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision: snap.stackRevision,
          timelineEpoch: snap.timelineEpoch,
          effectiveTick: snap.world.tick,
          includeSettings: true,
        });
      }
    }, (err) => {
      sendJson(conn.ws, {
        type: 'room:error',
        message: err instanceof Error ? err.message : 'Failed to update settings.',
      });
    });
  }

  handleStart(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can start the match.' });
      return;
    }
    if (this.turnMachine.phase !== 'lobby') {
      return;
    }
    if (this.getConnectedCount() < 1) {
      sendJson(conn.ws, { type: 'room:error', message: 'Need at least 1 player to start.' });
      return;
    }

    this.enterNextActivePhase(true);
  }

  private enterNextActivePhase(bumpTurn = true): void {
    if (this.destroyed) return;
    if (this.layers.length >= CAPS.MAX_STORED_LAYERS) {
      this.turnMachine.enterCapReached(this.settings.mode);
      this.broadcastPhase();
      return;
    }
    if (this.settings.mode === 'chaos_code') {
      this.startWavePlotting(bumpTurn);
    } else {
      this.startNextPlottingTurn(bumpTurn);
    }
  }

  private startNextPlottingTurn(bumpTurn = true): void {
    if (this.destroyed) return;
    if (this.layers.length >= CAPS.MAX_STORED_LAYERS) {
      this.turnMachine.enterCapReached(this.settings.mode);
      this.broadcastPhase();
      return;
    }
    const connected = this.getConnectedPlayerIds();
    const spotlight = this.turnMachine.pickNextSpotlight(connected);
    this.turnMachine.enterPlotting(
      spotlight,
      this.turnMachine.timers.plotTimeoutMs,
      () => {
        if (!this.destroyed && this.turnMachine.phase === 'plotting') {
          this.startNextPlottingTurn(true);
        }
      },
      bumpTurn,
    );
    this.broadcastPhase();
  }

  private startWavePlotting(bumpTurn = true): void {
    if (this.destroyed) return;
    if (this.layers.length >= CAPS.MAX_STORED_LAYERS) {
      this.turnMachine.enterCapReached(this.settings.mode);
      this.broadcastPhase();
      return;
    }
    const connected = this.getConnectedPlayerIds();
    this.turnMachine.enterWavePlotting(
      connected,
      () => this.onWavePlotClose(),
      bumpTurn,
    );
    this.broadcastPhase();
  }

  private abortActiveCook(): void {
    if (this.activeCookAbort) {
      this.activeCookAbort.abort();
      this.activeCookAbort = null;
    }
    this.heldCommits.length = 0;
  }

  private async drainHeldCommits(): Promise<void> {
    while (this.heldCommits.length > 0 && !this.simPaused && !this.destroyed) {
      const next = this.heldCommits.shift()!;
      if (next.turnId !== this.turnMachine.turnId) continue;
      if (next.abortController !== this.activeCookAbort) continue;
      if (!next.allowAbortedSignal && next.abortController.signal.aborted) continue;
      try {
        await next.run();
      } catch (err) {
        next.onError(err);
      }
    }
  }

  handleSubmitPrompt(conn: ClientConnection, rawPrompt: unknown): void {
    if (this.destroyed) return;
    if (typeof rawPrompt !== 'string') {
      sendJson(conn.ws, { type: 'room:error', message: 'Prompt must be a string.' });
      return;
    }
    const trimmed = rawPrompt.trim();
    if (!trimmed) {
      sendJson(conn.ws, { type: 'room:error', message: 'Prompt cannot be empty.' });
      return;
    }
    if (trimmed.length > CAPS.MAX_PROMPT_CHARS) {
      sendJson(conn.ws, {
        type: 'room:error',
        message: `Prompt exceeds ${CAPS.MAX_PROMPT_CHARS} characters.`,
      });
      return;
    }

    const phase = this.turnMachine.phase;
    if (phase === 'plotting') {
      if (this.turnMachine.spotlightPlayerId !== conn.playerId) {
        sendJson(conn.ws, { type: 'room:error', message: 'It is not your turn to plot.' });
        return;
      }
      const pre = preScreenPrompt(trimmed);
      if (!pre.ok) {
        this.handleExquisiteRejection(conn.playerId, pre.reason, this.turnMachine.turnId);
        return;
      }
      this.beginExquisiteCook(conn.playerId, pre.sanitized);
      return;
    }

    if (phase === 'wave_plotting') {
      const seat = this.seats.get(conn.playerId);
      if (!seat) return;
      const pre = preScreenPrompt(trimmed);
      if (!pre.ok) {
        sendJson(conn.ws, { type: 'turn:rejected', reason: pre.reason });
        return;
      }
      const attemptId = `att_${this.nextAttemptSeq++}`;
      const added = this.turnMachine.addWaveSubmission({
        playerId: seat.id,
        authorName: seat.name,
        prompt: pre.sanitized,
        attemptId,
        submittedAt: Date.now(),
      });
      if (!added) {
        sendJson(conn.ws, { type: 'room:error', message: 'You already submitted for this wave.' });
        return;
      }
      this.broadcastPhase();
      if (this.turnMachine.allWaveEligibleSubmitted(this.getConnectedPlayerIds())) {
        this.onWavePlotClose();
      }
      return;
    }

    sendJson(conn.ws, { type: 'room:error', message: 'Prompts are not open right now.' });
  }

  private handleExquisiteRejection(authorId: string, reason: string, expectedTurnId: number): void {
    if (this.destroyed || this.turnMachine.turnId !== expectedTurnId) return;
    this.sendToPlayer(authorId, { type: 'turn:rejected', reason });
    this.turnMachine.rejectionsThisTurn += 1;
    const seat = this.seats.get(authorId);
    if (!seat?.connected || this.turnMachine.rejectionsThisTurn >= 3) {
      this.startNextPlottingTurn(true);
      return;
    }
    this.turnMachine.enterPlotting(
      authorId,
      this.turnMachine.timers.plotTimeoutMs,
      () => {
        if (!this.destroyed && this.turnMachine.phase === 'plotting') {
          this.startNextPlottingTurn(true);
        }
      },
      false,
    );
    this.broadcastPhase();
  }

  private handleExquisiteFizzle(
    authorId: string,
    attemptId: string,
    reason: string,
    expectedTurnId: number,
    layerId?: string,
  ): void {
    if (this.destroyed || this.turnMachine.turnId !== expectedTurnId) return;
    this.sendToPlayer(authorId, { type: 'turn:fizzled', attemptId, layerId, reason });
    const seat = this.seats.get(authorId);
    if (!seat?.connected) {
      this.startNextPlottingTurn(true);
      return;
    }
    this.turnMachine.enterPlotting(
      authorId,
      this.turnMachine.timers.fizzleGraceMs,
      () => {
        if (!this.destroyed && this.turnMachine.phase === 'plotting') {
          this.startNextPlottingTurn(true);
        }
      },
      false,
    );
    this.broadcastPhase();
  }

  private buildGenerationContext(prompt: string, excludeLayerId?: string): GenerationContext {
    const active = this.layers.filter(
      (l) => l.enabled && l.status === 'active' && l.layerId !== excludeLayerId,
    );
    const sourceCutoff = Math.max(0, active.length - 6);
    return {
      seedType: this.settings.seed,
      playerCount: Math.max(1, this.getConnectedCount()),
      activeLayers: active.map((l, idx) => ({
        id: l.layerId,
        title: l.title,
        summary: l.summary,
        ...(idx >= sourceCutoff ? { source: l.source } : {}),
      })),
      prompt,
    };
  }

  private getActivePreFlightLayers(excludeLayerId?: string): PreFlightActiveLayer[] {
    return this.layers
      .filter((l) => l.enabled && l.status === 'active' && l.layerId !== excludeLayerId)
      .map((l) => ({
        layerId: l.layerId,
        serverCode: l.serverCode,
        enabled: true,
      }));
  }

  private fitsExportEnvelope(additionalLayers: Array<{
    title: string;
    summary: string;
    prompt: string;
    source: string;
    enabled: boolean;
  }>, replaceLayerId?: string): boolean {
    const combined = this.layers
      .filter((l) => l.layerId !== replaceLayerId)
      .map((l) => ({
        title: l.title,
        summary: l.summary,
        prompt: l.prompt,
        source: l.source,
        enabled: l.enabled,
      }))
      .concat(additionalLayers);
    const snap = buildMonsterSnapshot(this.settings.seed, this.settings, combined);
    return measureExportEnvelopeBytes(snap) <= CAPS.MAX_WS_PAYLOAD_BYTES;
  }

  private async cookSinglePrompt(
    prompt: string,
    layerId: string,
    signal: AbortSignal,
    opts?: { excludeLayerId?: string; skipGate2?: boolean },
  ): Promise<CookSingleResult> {
    let lastSource = '';
    let lastError = '';

    for (let attempt = 0; attempt <= MAX_REPAIRS; attempt++) {
      if (signal.aborted || this.destroyed) {
        return { status: 'fizzled', reason: 'Turn cancelled.' };
      }

      let outcome;
      try {
        await this.manager.llmSemaphore.acquire(signal);
        try {
          const ctx = this.buildGenerationContext(prompt, opts?.excludeLayerId);
          outcome =
            attempt === 0
              ? await this.manager.generator.generate(ctx, signal)
              : await this.manager.generator.repair(ctx, lastSource, lastError, signal);
        } finally {
          this.manager.llmSemaphore.release();
        }
      } catch (err) {
        if (signal.aborted) {
          return { status: 'fizzled', reason: 'Cooking deadline reached.' };
        }
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt === MAX_REPAIRS) {
          return { status: 'fizzled', reason: lastError };
        }
        continue;
      }

      if (signal.aborted || this.destroyed) {
        return { status: 'fizzled', reason: 'Turn cancelled.' };
      }

      if (outcome.status === 'rejected') {
        return { status: 'rejected', reason: outcome.reason };
      }

      lastSource = outcome.source;

      let compiled: CompiledLayer;
      try {
        compiled = await compileLayerSource(outcome.source);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt === MAX_REPAIRS) {
          return { status: 'fizzled', reason: lastError };
        }
        continue;
      }

      if (signal.aborted || this.destroyed) {
        return { status: 'fizzled', reason: 'Turn cancelled.' };
      }

      if (
        !this.fitsExportEnvelope(
          [
            {
              title: compiled.meta.title,
              summary: compiled.meta.summary,
              prompt,
              source: outcome.source,
              enabled: true,
            },
          ],
          opts?.excludeLayerId,
        )
      ) {
        lastError = 'Room .patchwork.json export envelope would exceed 1 MB limit.';
        if (attempt === MAX_REPAIRS) {
          return { status: 'fizzled', reason: lastError };
        }
        continue;
      }

      if (opts?.skipGate2) {
        return { status: 'ok', source: outcome.source, compiled, validatedStackRev: this.stackRevision };
      }

      // Gate 2: Isolated Pre-Flight Worker (re-runs against updated stack if stackRevision changed mid-cook!)
      let gate2Passed = false;
      let validatedRev = this.stackRevision;
      for (let recheck = 0; recheck < 3; recheck++) {
        if (signal.aborted || this.destroyed) {
          return { status: 'fizzled', reason: 'Turn cancelled.' };
        }
        validatedRev = this.stackRevision;
        const snap = this.simHost.getSnapshot();
        const activeLayers = this.getActivePreFlightLayers(opts?.excludeLayerId);
        let preRes;
        try {
          preRes = await this.manager.preFlightPool.validateBatch({
            baseWorld: snap.world,
            baseShellState: snap.shellState,
            activeLayers,
            candidates: [{ layerId, compiled }],
          });
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          gate2Passed = false;
          break;
        }
        if (signal.aborted || this.destroyed) {
          return { status: 'fizzled', reason: 'Turn cancelled.' };
        }
        // IMPORTANT: Do NOT quarantine from preRes.droppedActiveLayerIds!
        const candRes = preRes.results[0];
        if (!candRes || !candRes.ok) {
          lastError = candRes?.error ?? 'Pre-flight validation failed.';
          gate2Passed = false;
          break;
        }
        if (this.stackRevision === validatedRev) {
          gate2Passed = true;
          break;
        }
        // Stack mutated mid-cook (layer:toggle / layer:remove): re-run Gate 2 on already-generated source!
      }

      if (signal.aborted || this.destroyed) {
        return { status: 'fizzled', reason: 'Turn cancelled.' };
      }

      if (gate2Passed) {
        return { status: 'ok', source: outcome.source, compiled, validatedStackRev: validatedRev };
      }
      if (attempt === MAX_REPAIRS) {
        return { status: 'fizzled', reason: lastError };
      }
    }

    return { status: 'fizzled', reason: lastError || 'Mutation failed validation.' };
  }

  private beginExquisiteCook(authorId: string, sanitizedPrompt: string): void {
    const seat = this.seats.get(authorId);
    const authorName = seat?.name ?? 'Player';
    const expectedTurnId = this.turnMachine.turnId;
    const attemptId = `att_${this.nextAttemptSeq++}`;
    const layerId = `layer_${this.nextLayerSeq++}`;

    this.abortActiveCook();
    const ac = new AbortController();
    this.activeCookAbort = ac;

    this.turnMachine.enterCooking(() => {
      if (this.turnMachine.turnId === expectedTurnId && this.turnMachine.phase === 'cooking') {
        ac.abort();
        this.handleExquisiteFizzle(
          authorId,
          attemptId,
          'Cooking timed out.',
          expectedTurnId,
        );
      }
    });
    this.broadcastPhase();

    void (async () => {
      try {
        const result = await this.cookSinglePrompt(sanitizedPrompt, layerId, ac.signal);
        if (
          this.destroyed ||
          this.activeCookAbort !== ac ||
          ac.signal.aborted ||
          this.turnMachine.turnId !== expectedTurnId ||
          this.turnMachine.phase !== 'cooking'
        ) {
          return;
        }

        if (result.status === 'rejected') {
          this.handleExquisiteRejection(authorId, result.reason, expectedTurnId);
          return;
        }
        if (result.status === 'fizzled') {
          this.handleExquisiteFizzle(authorId, attemptId, result.reason, expectedTurnId);
          return;
        }

        const stageAction = async () => {
          if (
            this.destroyed ||
            this.activeCookAbort !== ac ||
            ac.signal.aborted ||
            this.turnMachine.turnId !== expectedTurnId ||
            this.turnMachine.phase !== 'cooking'
          ) {
            return;
          }

          // If stack mutated since Gate 2 completed, re-verify already-generated code against updated stack
          if (this.stackRevision !== result.validatedStackRev) {
            const snap = this.simHost.getSnapshot();
            const recheck = await this.manager.preFlightPool.validateBatch({
              baseWorld: snap.world,
              baseShellState: snap.shellState,
              activeLayers: this.getActivePreFlightLayers(),
              candidates: [{ layerId, compiled: result.compiled }],
            });
            if (
              this.destroyed ||
              this.activeCookAbort !== ac ||
              ac.signal.aborted ||
              this.turnMachine.turnId !== expectedTurnId ||
              this.turnMachine.phase !== 'cooking'
            ) {
              return;
            }
            if (!recheck.results[0]?.ok) {
              this.handleExquisiteFizzle(
                authorId,
                attemptId,
                recheck.results[0]?.error ?? 'Pre-flight re-check failed after stack change.',
                expectedTurnId,
              );
              return;
            }
          }

          if (this.layers.length >= CAPS.MAX_STORED_LAYERS) {
            this.turnMachine.enterCapReached(this.settings.mode);
            this.broadcastPhase();
            return;
          }

          const batchId = `batch_${this.nextBatchSeq++}`;
          const preLayersSnapshot = cloneLayerSnapshot(this.layers);

          this.turnMachine.enterCommitting();
          this.broadcastPhase();

          const stageRes = await this.simHost.stageBatch({
            batchId,
            layers: [
              {
                layerId,
                version: 1,
                serverCode: result.compiled.serverCode,
              },
            ],
          });

          if (
            this.destroyed ||
            this.activeCookAbort !== ac ||
            this.turnMachine.turnId !== expectedTurnId
          ) {
            return;
          }

          if (!stageRes.ok) {
            this.handleExquisiteFizzle(
              authorId,
              attemptId,
              stageRes.error,
              expectedTurnId,
              layerId,
            );
            return;
          }

          this.pushCheckpoint(stageRes.checkpoint, preLayersSnapshot);

          const revealed = this.settings.revealMode === 'open';
          const stored: StoredLayer = {
            layerId,
            version: 1,
            order: this.layers.length,
            authorId,
            authorName,
            title: result.compiled.meta.title || `Mutation #${this.layers.length + 1}`,
            summary: result.compiled.meta.summary || '',
            prompt: sanitizedPrompt,
            source: result.source,
            serverCode: result.compiled.serverCode,
            clientCode: result.compiled.clientCode,
            enabled: true,
            status: 'active',
            revealed,
            batchId,
            clientErrorReporters: new Set(),
          };
          this.layers.push(stored);
          this.lastDropBatchId = batchId;

          const snap = this.simHost.getSnapshot();
          this.publishRevision({
            stackRevision: stageRes.stackRevision,
            timelineEpoch: snap.timelineEpoch,
            effectiveTick: stageRes.effectiveTick,
            bundleLayerIds: [layerId],
            dropFlash: true,
          });

          this.turnMachine.enterDropped(this.settings.revealMode, () => {
            if (this.destroyed || this.turnMachine.phase !== 'dropped') return;
            this.revealLayerInternal(layerId, false);
            this.enterNextActivePhase(true);
          });
          this.broadcastPhase();
        };

        const onStageError = (err: unknown) => {
          if (
            !this.destroyed &&
            this.activeCookAbort === ac &&
            this.turnMachine.turnId === expectedTurnId &&
            (this.turnMachine.phase === 'cooking' || this.turnMachine.phase === 'committing')
          ) {
            this.handleExquisiteFizzle(
              authorId,
              attemptId,
              err instanceof Error ? err.message : 'Mutation failed.',
              expectedTurnId,
              layerId,
            );
          }
        };

        if (this.simPaused || this.getConnectedCount() === 0) {
          this.heldCommits.push({
            turnId: expectedTurnId,
            abortController: ac,
            run: stageAction,
            onError: onStageError,
          });
        } else {
          await this.enqueueMutation(async () => {
            if (
              this.destroyed ||
              this.activeCookAbort !== ac ||
              ac.signal.aborted ||
              this.turnMachine.turnId !== expectedTurnId
            ) {
              return;
            }
            if (this.simPaused || this.getConnectedCount() === 0) {
              this.heldCommits.push({
                turnId: expectedTurnId,
                abortController: ac,
                run: stageAction,
                onError: onStageError,
              });
              return;
            }
            await stageAction();
          });
        }
      } catch (err) {
        if (
          !this.destroyed &&
          this.activeCookAbort === ac &&
          this.turnMachine.turnId === expectedTurnId &&
          (this.turnMachine.phase === 'cooking' || this.turnMachine.phase === 'committing')
        ) {
          this.handleExquisiteFizzle(
            authorId,
            attemptId,
            err instanceof Error ? err.message : 'Mutation failed.',
            expectedTurnId,
            layerId,
          );
        }
      }
    })();
  }

  private onWavePlotClose(): void {
    if (this.destroyed || this.turnMachine.phase !== 'wave_plotting') return;
    const frozen = this.turnMachine.getFrozenWaveSubmissions();
    if (frozen.length === 0) {
      this.startWavePlotting(false);
      return;
    }

    const budget = Math.max(0, CAPS.MAX_STORED_LAYERS - this.layers.length);
    if (budget === 0) {
      this.turnMachine.enterCapReached(this.settings.mode);
      this.broadcastPhase();
      return;
    }

    const acceptedSubs = frozen.slice(0, budget);
    const excessSubs = frozen.slice(budget);
    for (const ex of excessSubs) {
      this.sendToPlayer(ex.playerId, {
        type: 'turn:fizzled',
        attemptId: ex.attemptId,
        reason: 'Room reached the 30-layer cap for this wave.',
      });
    }

    this.beginWaveCook(acceptedSubs);
  }

  private beginWaveCook(submissions: WaveSubmission[]): void {
    const expectedTurnId = this.turnMachine.turnId;
    this.abortActiveCook();
    const ac = new AbortController();
    this.activeCookAbort = ac;

    interface WaveCandidateSlot {
      sub: WaveSubmission;
      layerId: string;
      status: 'pending' | 'ok' | 'rejected' | 'fizzled';
      source?: string;
      compiled?: CompiledLayer;
      reason?: string;
    }

    const slots: WaveCandidateSlot[] = submissions.map((sub) => ({
      sub,
      layerId: `layer_${this.nextLayerSeq++}`,
      status: 'pending',
    }));

    let finalized = false;

    const finalizeWave = async (fromDeadline: boolean) => {
      if (finalized) return;
      finalized = true;
      if (fromDeadline) {
        ac.abort();
      }
      if (
        this.destroyed ||
        this.activeCookAbort !== ac ||
        this.turnMachine.turnId !== expectedTurnId ||
        this.turnMachine.phase !== 'wave_cooking'
      ) {
        return;
      }

      for (const slot of slots) {
        if (slot.status === 'rejected') {
          this.sendToPlayer(slot.sub.playerId, {
            type: 'turn:rejected',
            reason: slot.reason ?? 'Prompt rejected.',
          });
        } else if (slot.status === 'fizzled') {
          this.sendToPlayer(slot.sub.playerId, {
            type: 'turn:fizzled',
            attemptId: slot.sub.attemptId,
            reason: slot.reason ?? 'Mutation fizzled.',
          });
        } else if (slot.status === 'pending') {
          this.sendToPlayer(slot.sub.playerId, {
            type: 'turn:fizzled',
            attemptId: slot.sub.attemptId,
            reason: 'Chaos Wave cooking deadline reached.',
          });
        }
      }

      const readySlots = slots.filter(
        (s): s is WaveCandidateSlot & { source: string; compiled: CompiledLayer } =>
          s.status === 'ok' && s.source !== undefined && s.compiled !== undefined,
      );

      if (readySlots.length === 0) {
        this.pushBanner('Chaos Wave fizzled!', '#f43f5e');
        this.startWavePlotting(true);
        return;
      }

      const stageWaveAction = async () => {
        if (
          this.destroyed ||
          this.activeCookAbort !== ac ||
          this.turnMachine.turnId !== expectedTurnId ||
          this.turnMachine.phase !== 'wave_cooking'
        ) {
          return;
        }

        const snap = this.simHost.getSnapshot();
        const batchRes = await this.manager.preFlightPool.validateBatch({
          baseWorld: snap.world,
          baseShellState: snap.shellState,
          activeLayers: this.getActivePreFlightLayers(),
          candidates: readySlots.map((s) => ({ layerId: s.layerId, compiled: s.compiled })),
        });

        if (
          this.destroyed ||
          this.activeCookAbort !== ac ||
          this.turnMachine.turnId !== expectedTurnId ||
          this.turnMachine.phase !== 'wave_cooking'
        ) {
          return;
        }

        const survivors: Array<WaveCandidateSlot & { source: string; compiled: CompiledLayer }> = [];
        for (let i = 0; i < readySlots.length; i++) {
          const slot = readySlots[i];
          const res = batchRes.results[i];
          if (!res || !res.ok) {
            this.sendToPlayer(slot.sub.playerId, {
              type: 'turn:fizzled',
              attemptId: slot.sub.attemptId,
              reason: res?.error ?? 'Failed stacked wave pre-flight.',
            });
            continue;
          }
          if (this.layers.length + survivors.length >= CAPS.MAX_STORED_LAYERS) {
            this.sendToPlayer(slot.sub.playerId, {
              type: 'turn:fizzled',
              attemptId: slot.sub.attemptId,
              reason: '30-layer cap reached.',
            });
            continue;
          }
          const candidateSnapshotLayers = survivors.concat(slot).map((x) => ({
            title: x.compiled.meta.title,
            summary: x.compiled.meta.summary,
            prompt: x.sub.prompt,
            source: x.source,
            enabled: true,
          }));
          if (!this.fitsExportEnvelope(candidateSnapshotLayers)) {
            this.sendToPlayer(slot.sub.playerId, {
              type: 'turn:fizzled',
              attemptId: slot.sub.attemptId,
              reason: 'Room .patchwork.json export envelope would exceed 1 MB limit.',
            });
            continue;
          }
          survivors.push(slot);
        }

        if (survivors.length === 0) {
          this.pushBanner('Chaos Wave fizzled!', '#f43f5e');
          this.startWavePlotting(true);
          return;
        }

        const batchId = `batch_${this.nextBatchSeq++}`;
        const preLayersSnapshot = cloneLayerSnapshot(this.layers);

        this.turnMachine.enterCommitting();
        this.broadcastPhase();

        const stageRes = await this.simHost.stageBatch({
          batchId,
          layers: survivors.map((s) => ({
            layerId: s.layerId,
            version: 1,
            serverCode: s.compiled.serverCode,
          })),
        });

        if (this.destroyed || this.turnMachine.turnId !== expectedTurnId) return;

        if (!stageRes.ok) {
          this.pushBanner('Chaos Wave failed live staging!', '#f43f5e');
          for (const s of survivors) {
            this.sendToPlayer(s.sub.playerId, {
              type: 'turn:fizzled',
              attemptId: s.sub.attemptId,
              layerId: s.layerId,
              reason: stageRes.error,
            });
          }
          this.startWavePlotting(true);
          return;
        }

        this.pushCheckpoint(stageRes.checkpoint, preLayersSnapshot);

        const revealed = this.settings.revealMode === 'open';
        const addedIds: string[] = [];
        for (const s of survivors) {
          this.layers.push({
            layerId: s.layerId,
            version: 1,
            order: this.layers.length,
            authorId: s.sub.playerId,
            authorName: s.sub.authorName,
            title: s.compiled.meta.title || `Mutation #${this.layers.length + 1}`,
            summary: s.compiled.meta.summary || '',
            prompt: s.sub.prompt,
            source: s.source,
            serverCode: s.compiled.serverCode,
            clientCode: s.compiled.clientCode,
            enabled: true,
            status: 'active',
            revealed,
            batchId,
            clientErrorReporters: new Set(),
          });
          addedIds.push(s.layerId);
        }
        this.lastDropBatchId = batchId;

        const postSnap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision: stageRes.stackRevision,
          timelineEpoch: postSnap.timelineEpoch,
          effectiveTick: stageRes.effectiveTick,
          bundleLayerIds: addedIds,
          dropFlash: true,
        });

        this.turnMachine.enterWaveDropped(() => {
          if (this.destroyed || this.turnMachine.phase !== 'wave_dropped') return;
          this.revealWaveInternal(false);
          this.enterNextActivePhase(true);
        });
        this.broadcastPhase();
      };

      const onWaveStageError = () => {
        if (
          !this.destroyed &&
          this.activeCookAbort === ac &&
          this.turnMachine.turnId === expectedTurnId
        ) {
          this.pushBanner('Chaos Wave failed live staging!', '#f43f5e');
          this.startWavePlotting(true);
        }
      };

      if (this.simPaused || this.getConnectedCount() === 0) {
        this.heldCommits.push({
          turnId: expectedTurnId,
          abortController: ac,
          allowAbortedSignal: true,
          run: stageWaveAction,
          onError: onWaveStageError,
        });
      } else {
        this.enqueueSafeMutation(
          async () => {
            if (
              this.destroyed ||
              this.activeCookAbort !== ac ||
              this.turnMachine.turnId !== expectedTurnId
            ) {
              return;
            }
            if (this.simPaused || this.getConnectedCount() === 0) {
              this.heldCommits.push({
                turnId: expectedTurnId,
                abortController: ac,
                allowAbortedSignal: true,
                run: stageWaveAction,
                onError: onWaveStageError,
              });
              return;
            }
            await stageWaveAction();
          },
          onWaveStageError,
        );
      }
    };

    this.turnMachine.enterWaveCooking(() => {
      void finalizeWave(true).catch(() => undefined);
    });
    this.broadcastPhase();

    const tasks = slots.map(async (slot) => {
      const res = await this.cookSinglePrompt(slot.sub.prompt, slot.layerId, ac.signal);
      if (finalized || ac.signal.aborted) return;
      if (res.status === 'ok') {
        slot.status = 'ok';
        slot.source = res.source;
        slot.compiled = res.compiled;
      } else if (res.status === 'rejected') {
        slot.status = 'rejected';
        slot.reason = res.reason;
      } else {
        slot.status = 'fizzled';
        slot.reason = res.reason;
      }
    });

    void Promise.allSettled(tasks).then(() => {
      if (!finalized) {
        void finalizeWave(false).catch(() => undefined);
      }
    });
  }

  private pushCheckpoint(simCheckpoint: SimCheckpoint, preLayersSnapshot: StoredLayerSnapshot[]): void {
    this.checkpoints.push({
      simCheckpoint,
      layersSnapshot: preLayersSnapshot,
    });
    while (this.checkpoints.length > MAX_CHECKPOINTS) {
      this.checkpoints.shift();
    }
  }

  handleSkip(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can skip turns.' });
      return;
    }
    if (this.turnMachine.phase === 'committing') {
      sendJson(conn.ws, {
        type: 'room:error',
        message: 'Cannot skip while a mutation batch is committing.',
      });
      return;
    }
    if (this.turnMachine.phase !== 'plotting' && this.turnMachine.phase !== 'cooking') {
      return;
    }
    this.abortActiveCook();
    this.startNextPlottingTurn(true);
  }

  handleNext(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can advance the turn.' });
      return;
    }
    if (this.turnMachine.phase === 'dropped') {
      const lastLayer = this.layers[this.layers.length - 1];
      if (lastLayer) this.revealLayerInternal(lastLayer.layerId, false);
      this.enterNextActivePhase(true);
    } else if (this.turnMachine.phase === 'wave_dropped') {
      this.revealWaveInternal(false);
      this.enterNextActivePhase(true);
    }
  }

  handleForceDrop(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can force drop a wave.' });
      return;
    }
    if (this.turnMachine.phase !== 'wave_plotting') return;
    this.onWavePlotClose();
  }

  handleReveal(conn: ClientConnection, layerId: string): void {
    const layer = this.layers.find((l) => l.layerId === layerId);
    if (!layer) return;
    if (conn.playerId !== this.hostId && conn.playerId !== layer.authorId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the author or host can reveal this layer.' });
      return;
    }
    this.revealLayerInternal(layerId, true);
  }

  private revealLayerInternal(layerId: string, clampTimer: boolean): void {
    const layer = this.layers.find((l) => l.layerId === layerId);
    if (!layer || layer.revealed) return;
    layer.revealed = true;
    this.broadcast({
      type: 'layer:meta_update',
      stackRevision: this.stackRevision,
      layerId: layer.layerId,
      enabled: layer.enabled,
      status: layer.status,
      revealed: true,
      title: layer.title,
      summary: layer.summary,
      prompt: layer.prompt,
    });
    if (clampTimer && this.turnMachine.phase === 'dropped') {
      this.turnMachine.clampDropBeat();
      this.broadcastPhase();
    }
  }

  handleRevealWave(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can reveal the wave.' });
      return;
    }
    this.revealWaveInternal(true);
  }

  private revealWaveInternal(clampTimer: boolean): void {
    let anyRevealed = false;
    for (const layer of this.layers) {
      if (!layer.revealed && (layer.batchId === this.lastDropBatchId || !this.lastDropBatchId)) {
        layer.revealed = true;
        anyRevealed = true;
        this.broadcast({
          type: 'layer:meta_update',
          stackRevision: this.stackRevision,
          layerId: layer.layerId,
          enabled: layer.enabled,
          status: layer.status,
          revealed: true,
          title: layer.title,
          summary: layer.summary,
          prompt: layer.prompt,
        });
      }
    }
    if (anyRevealed && clampTimer && this.turnMachine.phase === 'wave_dropped') {
      this.turnMachine.clampDropBeat();
      this.broadcastPhase();
    }
  }

  handleToggleLayer(conn: ClientConnection, layerId: string, enabled: boolean): void {
    if (conn.playerId !== this.hostId && this.settings.mode !== 'chaos_code') {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can toggle layers.' });
      return;
    }
    this.enqueueSafeMutation(
      async () => {
        if (this.destroyed) return;
        const layer = this.layers.find((l) => l.layerId === layerId);
        if (!layer) return;
        if (layer.status === 'quarantined' && enabled) {
          sendJson(conn.ws, {
            type: 'room:error',
            message: 'Quarantined layers must be retried before enabling.',
          });
          return;
        }
        const res = await this.simHost.toggleLayer(layerId, enabled);
        if (!res.ok) {
          sendJson(conn.ws, { type: 'room:error', message: res.error ?? 'Failed to toggle layer.' });
          return;
        }
        layer.enabled = enabled;
        const snap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision: res.stackRevision,
          timelineEpoch: snap.timelineEpoch,
          effectiveTick: snap.world.tick,
          metaUpdateLayerIds: [layerId],
        });
      },
      (err) => {
        sendJson(conn.ws, {
          type: 'room:error',
          message: err instanceof Error ? err.message : 'Failed to toggle layer.',
        });
      },
    );
  }

  handleRemoveLayer(conn: ClientConnection, layerId: string): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can remove layers.' });
      return;
    }
    this.enqueueSafeMutation(
      async () => {
        if (this.destroyed) return;
        const idx = this.layers.findIndex((l) => l.layerId === layerId);
        if (idx < 0) return;

        const res = await this.simHost.removeLayer(layerId);
        this.layers.splice(idx, 1);
        for (let i = 0; i < this.layers.length; i++) {
          this.layers[i].order = i;
        }
        const snap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision: res.stackRevision,
          timelineEpoch: snap.timelineEpoch,
          effectiveTick: snap.world.tick,
          removedLayerId: layerId,
        });

        if (this.turnMachine.phase === 'cap_reached' && this.layers.length < CAPS.MAX_STORED_LAYERS) {
          this.enterNextActivePhase(true);
        }
      },
      (err) => {
        sendJson(conn.ws, {
          type: 'room:error',
          message: err instanceof Error ? err.message : 'Failed to remove layer.',
        });
      },
    );
  }

  handleRetryLayer(conn: ClientConnection, layerId: string): void {
    const existing = this.layers.find((l) => l.layerId === layerId);
    if (!existing) return;
    if (conn.playerId !== this.hostId && conn.playerId !== existing.authorId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host or author can retry this layer.' });
      return;
    }
    if (this.activeRetryLayerIds.has(layerId)) return;

    const pre = preScreenPrompt(existing.prompt);
    if (!pre.ok) {
      sendJson(conn.ws, { type: 'turn:rejected', reason: pre.reason });
      return;
    }

    this.activeRetryLayerIds.add(layerId);

    const attemptId = `att_${this.nextAttemptSeq++}`;
    const storedPrompt = pre.sanitized;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.turnMachine.timers.cookTimeoutMs);

    void (async () => {
      try {
        const result = await this.cookSinglePrompt(storedPrompt, layerId, ac.signal, {
          excludeLayerId: layerId,
        });
        if (this.destroyed) return;
        if (result.status !== 'ok') {
          this.sendToPlayer(conn.playerId, {
            type: 'turn:fizzled',
            attemptId,
            layerId,
            reason: result.reason,
          });
          return;
        }

        await this.enqueueMutation(async () => {
          if (this.destroyed) return;
          const target = this.layers.find((l) => l.layerId === layerId);
          if (!target) return;

          const nextVersion = target.version + 1;
          const res = await this.simHost.replaceLayer(
            layerId,
            nextVersion,
            result.compiled.serverCode,
          );
          if (!res.ok) {
            this.sendToPlayer(conn.playerId, {
              type: 'turn:fizzled',
              attemptId,
              layerId,
              reason: res.error ?? 'Failed to replace layer in live simulation.',
            });
            return;
          }

          target.version = nextVersion;
          target.title = result.compiled.meta.title || target.title;
          target.summary = result.compiled.meta.summary || target.summary;
          target.source = result.source;
          target.serverCode = result.compiled.serverCode;
          target.clientCode = result.compiled.clientCode;
          target.status = 'active';
          target.enabled = true;
          target.clientErrorReporters.clear();

          const snap = this.simHost.getSnapshot();
          this.publishRevision({
            stackRevision: res.stackRevision,
            timelineEpoch: snap.timelineEpoch,
            effectiveTick: snap.world.tick,
            bundleLayerIds: [layerId],
            metaUpdateLayerIds: [layerId],
          });
        });
      } catch (err) {
        if (!this.destroyed) {
          this.sendToPlayer(conn.playerId, {
            type: 'turn:fizzled',
            attemptId,
            layerId,
            reason: err instanceof Error ? err.message : 'Layer retry failed.',
          });
        }
      } finally {
        clearTimeout(timer);
        this.activeRetryLayerIds.delete(layerId);
      }
    })();
  }

  private countConnectedClientErrorReporters(layer: StoredLayer): number {
    let count = 0;
    for (const pid of layer.clientErrorReporters) {
      if (this.seats.get(pid)?.connected) {
        count += 1;
      } else {
        layer.clientErrorReporters.delete(pid);
      }
    }
    return count;
  }

  handleClientError(conn: ClientConnection, layerId: string, version: number): void {
    const layer = this.layers.find((l) => l.layerId === layerId);
    if (!layer || layer.version !== version || layer.status !== 'active') return;
    if (!this.seats.get(conn.playerId)?.connected) return;

    layer.clientErrorReporters.add(conn.playerId);
    const connectedCount = Math.max(1, this.getConnectedCount());
    const activeReporters = this.countConnectedClientErrorReporters(layer);
    if (activeReporters * 2 < connectedCount) return;

    // >= 50% of connected clients reported render failure for this (layerId, version) -> room quarantine
    this.enqueueSafeMutation(async () => {
      if (this.destroyed) return;
      const target = this.layers.find((l) => l.layerId === layerId);
      if (!target || target.version !== version || target.status !== 'active') return;
      const liveConnected = Math.max(1, this.getConnectedCount());
      const liveReporters = this.countConnectedClientErrorReporters(target);
      if (liveReporters * 2 < liveConnected) return;

      const res = await this.simHost.toggleLayer(layerId, false);
      target.enabled = false;
      target.status = 'quarantined';
      this.pushBanner(
        `Turn #${target.order + 1} renderer glitched across clients and was quarantined!`,
        '#f43f5e',
      );
      const snap = this.simHost.getSnapshot();
      this.publishRevision({
        stackRevision: res.stackRevision,
        timelineEpoch: snap.timelineEpoch,
        effectiveTick: snap.world.tick,
        metaUpdateLayerIds: [layerId],
      });
    });
  }

  handleUndo(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can undo.' });
      return;
    }
    let poppedCheckpoint: RoomCheckpoint | undefined;
    let abortedCook = false;
    this.enqueueSafeMutation(
      async () => {
        if (this.destroyed) return;
        const cp = this.checkpoints.pop();
        if (!cp) {
          return;
        }
        poppedCheckpoint = cp;

        this.abortActiveCook();
        this.turnMachine.nextTurnId();
        abortedCook = true;

        const activeRosterInfo = this.getActiveRosterInfo();
        const activeRosterIds = activeRosterInfo.map((p) => p.id);
        const { stackRevision, timelineEpoch } = await this.simHost.restoreCheckpoint(
          cp.simCheckpoint,
          activeRosterIds,
          activeRosterInfo,
        );
        poppedCheckpoint = undefined;

        this.layers.length = 0;
        for (let i = 0; i < cp.layersSnapshot.length; i++) {
          const s = cp.layersSnapshot[i];
          this.layers.push({
            ...s,
            order: i,
            clientErrorReporters: new Set(),
          });
        }

        const snap = this.simHost.getSnapshot();
        this.publishRevision({
          stackRevision,
          timelineEpoch,
          effectiveTick: snap.world.tick,
          bundleLayerIds: this.layers.map((l) => l.layerId),
          sendKeyframe: true,
        });

        if (this.turnMachine.phase !== 'lobby') {
          this.enterNextActivePhase(false);
        }
      },
      (err) => {
        if (poppedCheckpoint) {
          this.checkpoints.push(poppedCheckpoint);
          poppedCheckpoint = undefined;
        }
        if (abortedCook && !this.destroyed && this.turnMachine.phase !== 'lobby') {
          this.enterNextActivePhase(false);
        }
        sendJson(conn.ws, {
          type: 'room:error',
          message: err instanceof Error ? err.message : 'Undo failed.',
        });
      },
    );
  }

  handleResetRound(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can reset the round.' });
      return;
    }
    let abortedCook = false;
    this.enqueueSafeMutation(
      async () => {
        if (this.destroyed) return;
        this.abortActiveCook();
        this.turnMachine.nextTurnId();
        abortedCook = true;

        const { stackRevision, timelineEpoch } = await this.simHost.resetRound(
          this.settings.seed,
          this.getActiveRosterInfo(),
        );
        this.checkpoints.length = 0;
        const snap = this.simHost.getSnapshot();

        this.publishRevision({
          stackRevision,
          timelineEpoch,
          effectiveTick: snap.world.tick,
          sendKeyframe: true,
        });

        if (this.turnMachine.phase !== 'lobby') {
          this.enterNextActivePhase(false);
        }
      },
      (err) => {
        if (abortedCook && !this.destroyed && this.turnMachine.phase !== 'lobby') {
          this.enterNextActivePhase(false);
        }
        sendJson(conn.ws, {
          type: 'room:error',
          message: err instanceof Error ? err.message : 'Reset round failed.',
        });
      },
    );
  }

  handleExportMonster(conn: ClientConnection): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can export the monster.' });
      return;
    }
    const snapshot = buildMonsterSnapshot(this.settings.seed, this.settings, this.layers);
    sendJson(conn.ws, { type: 'room:monster_exported', snapshot });
  }

  handleImportMonster(conn: ClientConnection, rawSnapshot: unknown): void {
    if (conn.playerId !== this.hostId) {
      sendJson(conn.ws, { type: 'room:error', message: 'Only the host can import a monster.' });
      return;
    }

    const schemaRes = validateMonsterSnapshotSchema(rawSnapshot);
    if (!schemaRes.ok) {
      sendJson(conn.ws, { type: 'room:error', message: schemaRes.error });
      return;
    }
    const snapshot: MonsterSnapshot = schemaRes.snapshot;

    // Validate Gate 1 + Gate 2 in isolation FIRST without touching the live room or active turn!
    void (async () => {
      let abortedCook = false;
      try {
        const compiledRes = await validateAndCompileMonsterImport(
          snapshot,
          this.manager.preFlightPool,
        );
        if (this.destroyed) return;
        if (!compiledRes.ok) {
          this.sendToPlayer(conn.playerId, { type: 'room:error', message: compiledRes.error });
          return;
        }

        await this.enqueueMutation(async () => {
          if (this.destroyed) return;
          this.abortActiveCook();
          this.turnMachine.nextTurnId();
          abortedCook = true;

          const importBatchId = `import_${this.nextBatchSeq++}`;
          const hostName = this.seats.get(this.hostId)?.name ?? 'Host';

          const newLayers: StoredLayer[] = compiledRes.compiledLayers.map((item, idx) => ({
            layerId: `layer_${this.nextLayerSeq++}`,
            version: 1,
            order: idx,
            authorId: this.hostId,
            authorName: hostName,
            title: item.title,
            summary: item.summary,
            prompt: item.prompt,
            source: item.source,
            serverCode: item.compiled.serverCode,
            clientCode: item.compiled.clientCode,
            enabled: item.enabled,
            status: 'active',
            revealed: true,
            batchId: importBatchId,
            clientErrorReporters: new Set(),
          }));

          const { stackRevision, timelineEpoch } = await this.simHost.replaceMatch(
            snapshot.seed,
            newLayers.map((l) => ({
              layerId: l.layerId,
              version: l.version,
              serverCode: l.serverCode,
              enabled: l.enabled,
            })),
            this.getActiveRosterInfo(),
          );

          this.checkpoints.length = 0;
          this.settings = { ...snapshot.settings, seed: snapshot.seed };
          this.layers.length = 0;
          this.layers.push(...newLayers);

          const snap = this.simHost.getSnapshot();
          this.publishRevision({
            stackRevision,
            timelineEpoch,
            effectiveTick: snap.world.tick,
            bundleLayerIds: this.layers.map((l) => l.layerId),
            includeSettings: true,
            sendKeyframe: true,
          });

          this.enterNextActivePhase(false);
        });
      } catch (err) {
        if (!this.destroyed) {
          if (abortedCook && this.turnMachine.phase !== 'lobby') {
            this.enterNextActivePhase(false);
          }
          this.sendToPlayer(conn.playerId, {
            type: 'room:error',
            message: err instanceof Error ? err.message : 'Import failed.',
          });
        }
      }
    })();
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortActiveCook();
    if (this.emptyRoomTimer) {
      clearTimeout(this.emptyRoomTimer);
      this.emptyRoomTimer = null;
    }
    this.turnMachine.dispose();
    for (const seat of this.seats.values()) {
      this.clearSeatTimers(seat);
      if (seat.conn) {
        if (seat.conn.ws.readyState === 1) {
          seat.conn.ws.close(1001, 'Room closed');
        }
        seat.conn = null;
      }
    }
    this.seats.clear();
    await this.simHost.terminate();
  }
}

export class RoomManager {
  readonly generator: LayerGenerator;
  readonly preFlightPool: PreFlightPool;
  readonly llmSemaphore: AsyncSemaphore;

  private readonly rooms = new Map<string, Room>();
  private readonly timers?: Partial<TurnTimerConfig>;
  private readonly simHostOptions?: SimHostOptions;

  constructor(opts: RoomManagerOptions) {
    this.generator = opts.generator;
    this.timers = opts.timers;
    this.simHostOptions = opts.simHostOptions;
    this.preFlightPool = new PreFlightPool(CAPS.MAX_PREFLIGHT_WORKERS);
    this.llmSemaphore = new AsyncSemaphore(CAPS.MAX_CONCURRENT_LLM);
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  getRoom(code: string): Room | undefined {
    return this.rooms.get(code.toUpperCase());
  }

  private generateRoomCode(): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      const bytes = randomBytes(4);
      for (let i = 0; i < 4; i++) {
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Failed to allocate unique room code.');
  }

  async createRoom(
    ws: WebSocket,
    opts: { playerName: unknown; seed: unknown; mode: unknown; revealMode: unknown },
  ): Promise<ClientConnection | null> {
    if (this.rooms.size >= CAPS.MAX_ROOMS) {
      sendJson(ws, { type: 'room:error', message: 'Server room capacity reached.' });
      return null;
    }
    const playerName = sanitizePlayerName(opts.playerName);
    if (!playerName) {
      sendJson(ws, { type: 'room:error', message: 'Display name is required.' });
      return null;
    }
    const seed: SeedType = isValidSeed(opts.seed) ? opts.seed : 'arena';
    const mode: PromptMode = isValidMode(opts.mode) ? opts.mode : 'exquisite_corpse';
    const revealMode: RevealMode = isValidRevealMode(opts.revealMode) ? opts.revealMode : 'secret';

    const code = this.generateRoomCode();
    const room = new Room(
      code,
      { seed, mode, revealMode },
      this,
      this.timers,
      this.simHostOptions,
    );
    this.rooms.set(code, room);
    try {
      return await room.init(ws, playerName);
    } catch (err) {
      this.rooms.delete(code);
      await room.destroy().catch(() => undefined);
      sendJson(ws, {
        type: 'room:error',
        message: err instanceof Error ? err.message : 'Failed to create room.',
      });
      return null;
    }
  }

  async joinRoom(
    ws: WebSocket,
    opts: { roomCode: unknown; playerName: unknown; reconnectToken?: unknown },
  ): Promise<ClientConnection | null> {
    if (typeof opts.roomCode !== 'string') {
      sendJson(ws, { type: 'room:error', message: 'Room code is required.' });
      return null;
    }
    const code = opts.roomCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      sendJson(ws, { type: 'room:error', message: `Room '${code}' not found.` });
      return null;
    }
    const token = typeof opts.reconnectToken === 'string' ? opts.reconnectToken : undefined;
    return room.joinPlayer(ws, typeof opts.playerName === 'string' ? opts.playerName : '', token);
  }

  async destroyRoom(code: string): Promise<void> {
    const upper = code.toUpperCase();
    const room = this.rooms.get(upper);
    if (!room) return;
    this.rooms.delete(upper);
    await room.destroy();
  }

  async close(): Promise<void> {
    const list = [...this.rooms.values()];
    this.rooms.clear();
    await Promise.allSettled(list.map((r) => r.destroy()));
    await this.preFlightPool.terminate();
  }
}
