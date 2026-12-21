import {
  decodeEntityTuple,
  type ClientMessage, type PlayerInput, type RoomSettings, type ServerMessage,
} from '@patchwork/shared';
import type { Snapshot } from '../engine/interpolator';

const keyMap: Record<string, 'up' | 'down' | 'left' | 'right' | 'jump' | 'action'> = {
  ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down',
  ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
  Space: 'jump', KeyX: 'action', KeyJ: 'action',
};
const emptyInput = { up: false, down: false, left: false, right: false, jump: false, action: false, aimX: 0, aimY: 0 };
const tokenKey = (code: string) => 'patchwork:token:' + code;

function saved(key: string): string | undefined {
  try { return sessionStorage.getItem(key) ?? undefined; }
  catch { return undefined; }
}

function remember(key: string, value: string): void {
  try { sessionStorage.setItem(key, value); }
  catch { /* The room still works with storage disabled. */ }
}

type Admission = Extract<ClientMessage, { type: 'room:join' | 'room:create' }>;
type ConnectionState = 'connecting' | 'online' | 'offline';

export class WsClient {
  private socket?: WebSocket;
  private admission?: Admission;
  private retryTimer?: number;
  private retries = 0;
  private joined = false;
  private seq = 0;
  private promptFocused = false;
  private aimX = 0;
  private aimY = 0;
  private lastAimSent = -Infinity;
  private readonly held = new Set<string>();
  private latest?: Snapshot;
  connectionId = 0;

  constructor(
    private readonly receive: (message: ServerMessage) => void,
    private readonly onConnection: (state: ConnectionState) => void,
    private readonly openSocket: (url: string) => WebSocket = url => new WebSocket(url),
  ) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.neutral);
    window.addEventListener('pagehide', this.neutral);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  get snapshot(): Snapshot | undefined {
    return this.latest;
  }

  create(name: string, settings: RoomSettings): void {
    this.connect({ type: 'room:create', playerName: name, ...settings });
  }

  join(code: string, name: string): void {
    const roomCode = code.trim().toUpperCase();
    this.connect({ type: 'room:join', roomCode, playerName: name, reconnectToken: saved(tokenKey(roomCode)) });
  }

  rejoinFromUrl(code: string): boolean {
    const name = saved('patchwork:playerName');
    if (!code || !name || !saved(tokenKey(code))) return false;
    this.join(code, name);
    return true;
  }

  send(message: ClientMessage): boolean {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  setPromptFocused(focused: boolean): void {
    this.promptFocused = focused;
    if (focused) this.neutral();
  }

  setAim(x: number, y: number): void {
    if (this.promptFocused) return;
    this.aimX = x;
    this.aimY = y;
    const now = performance.now();
    if (now - this.lastAimSent >= 1000 / 30) {
      this.lastAimSent = now;
      this.sendInput();
    }
  }

  close(): void {
    this.disconnect();
    this.admission = undefined;
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.neutral);
    window.removeEventListener('pagehide', this.neutral);
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private disconnect(): void {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.neutral();
    const socket = this.socket;
    this.socket = undefined;
    this.joined = false;
    this.latest = undefined;
    socket?.close();
  }

  private connect(admission: Admission): void {
    this.disconnect();
    this.admission = admission;
    this.retries = 0;
    this.open();
  }

  private open(): void {
    const admission = this.admission;
    if (!admission) return;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connectionId = ++this.connectionId;
    this.onConnection('connecting');

    let socket: WebSocket;
    try {
      socket = this.openSocket(scheme + '//' + location.host + '/ws');
    } catch {
      this.onConnection('offline');
      return;
    }
    this.socket = socket;
    const admit = () => {
      if (this.socket === socket) this.send(admission);
    };
    socket.addEventListener('open', admit, { once: true });
    socket.addEventListener('message', event => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      let message: ServerMessage;
      try { message = JSON.parse(event.data) as ServerMessage; }
      catch { return; }
      if (!message || typeof message !== 'object') return;
      if (this.apply(message)) this.receive(message);
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket || this.connectionId !== connectionId) return;
      this.neutral();
      this.joined = false;
      this.socket = undefined;
      this.latest = undefined;
      this.onConnection('offline');
      if (this.admission?.type === 'room:join' && this.admission.reconnectToken && this.retries < 5) {
        this.retryTimer = window.setTimeout(() => this.open(), Math.min(4000, 500 * 2 ** this.retries++));
      }
    }, { once: true });
    if (socket.readyState === WebSocket.OPEN) admit();
  }

  private apply(message: ServerMessage): boolean {
    switch (message.type) {
      case 'room:joined':
        if (!this.admission) return false;
        this.retries = 0;
        remember(tokenKey(message.roomCode), message.reconnectToken);
        remember('patchwork:playerName', this.admission.playerName);
        this.admission = {
          type: 'room:join', playerName: this.admission.playerName, roomCode: message.roomCode,
          reconnectToken: message.reconnectToken,
        };
        this.seq = 0;
        this.joined = true;
        this.neutral();
        this.onConnection('online');
        this.latest = { world: message.world, stackRevision: message.stackRevision, timelineEpoch: message.timelineEpoch };
        break;
      case 'room:error':
        if (!this.joined) {
          this.admission = undefined;
          this.onConnection('offline');
        }
        break;
      case 'world:keyframe':
        if (!this.joined) return false;
        this.latest = { world: message.world, stackRevision: message.stackRevision, timelineEpoch: message.timelineEpoch };
        break;
      case 'world:tick': {
        const last = this.latest;
        if (!this.joined || !last || message.timelineEpoch !== last.timelineEpoch || message.tick <= last.world.tick) return false;
        const { tick, time, stackRevision, timelineEpoch } = message;
        const previous = last.world;
        this.latest = { stackRevision, timelineEpoch, world: {
          ...previous, tick, time, players: message.players, entities: message.entities.map(decodeEntityTuple),
          arena: message.arena ?? previous.arena, surfaces: message.surfaces ?? previous.surfaces,
          hud: message.hud ?? previous.hud, state: message.layerStates ?? previous.state,
        } };
        break;
      }
    }
    return true;
  }

  private sendInput(): void {
    if (!this.joined || this.promptFocused) return;
    const input: PlayerInput = { ...emptyInput, seq: ++this.seq, aimX: this.aimX, aimY: this.aimY };
    for (const key of this.held) input[keyMap[key]] = true;
    this.send({ type: 'player:input', ...input });
  }

  private neutral = (): void => {
    this.held.clear();
    this.aimX = this.aimY = 0;
    this.lastAimSent = -Infinity;
    if (this.joined) this.send({ type: 'player:input', ...emptyInput, seq: ++this.seq });
  };

  private onVisibility = (): void => {
    if (document.hidden) this.neutral();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!this.joined || this.promptFocused || !Object.hasOwn(keyMap, event.code) ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('input, textarea, select, button, a, summary'))) return;
    event.preventDefault();
    if (this.held.has(event.code)) return;
    this.held.add(event.code);
    this.sendInput();
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    if (!this.held.delete(event.code)) return;
    this.sendInput();
  };
}
