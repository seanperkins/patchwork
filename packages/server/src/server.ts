import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CAPS,
  sanitizePlayerInput,
  stripProtoKeys,
  type ServerMessage,
} from '@patchwork/shared';
import { createGeneratorFromEnv, type LayerGenerator } from './generators/index.js';
import {
  RoomManager,
  type ClientConnection,
  type TurnTimerConfig,
} from './rooms/index.js';
import type { SimHostOptions } from './sim/index.js';

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export interface RateLimitConfig {
  createPerMin: number;
  joinPerMin: number;
  promptPerMin: number;
  inputPerSec: number;
}

const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  createPerMin: 20,
  joinPerMin: 60,
  promptPerMin: 40,
  inputPerSec: 45,
};

class SlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  allow(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const cutoff = now - windowMs;
    if (this.buckets.size > 512) {
      for (const [k, list] of this.buckets) {
        while (list.length > 0 && list[0] <= cutoff) list.shift();
        if (list.length === 0) this.buckets.delete(k);
      }
    }
    let stamps = this.buckets.get(key);
    if (!stamps) {
      stamps = [];
      this.buckets.set(key, stamps);
    }
    while (stamps.length > 0 && stamps[0] <= cutoff) {
      stamps.shift();
    }
    if (stamps.length >= limit) {
      return false;
    }
    stamps.push(now);
    return true;
  }
}

function parseRequestPathname(rawUrl: string | undefined): string | null {
  try {
    return new URL(rawUrl ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return null;
  }
}

export interface PatchworkServerOptions {
  host?: string;
  port?: number;
  allowedOrigins?: string[];
  allowMissingOrigin?: boolean;
  generator?: LayerGenerator;
  serveStaticDir?: string;
  timers?: Partial<TurnTimerConfig>;
  simHostOptions?: SimHostOptions;
  rateLimits?: Partial<RateLimitConfig>;
}

export interface PatchworkServer {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  readonly roomManager: RoomManager;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

function sendError(ws: WebSocket, message: string): void {
  if (ws.readyState === 1 /* OPEN */) {
    const msg: ServerMessage = { type: 'room:error', message };
    ws.send(JSON.stringify(msg));
  }
}

function buildAllowedOrigins(extra?: string[]): Set<string> {
  const out = new Set<string>();
  const envOrigins = process.env.CHAOS_ALLOWED_ORIGINS ?? '';
  for (const part of envOrigins.split(',')) {
    const trimmed = part.trim();
    if (trimmed) out.add(trimmed);
  }
  if (extra) {
    for (const part of extra) {
      const trimmed = part.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return out;
}

export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: Set<string>,
  allowMissingOrigin: boolean,
): boolean {
  if (origin === undefined) {
    return allowMissingOrigin;
  }
  if (LOOPBACK_ORIGIN_RE.test(origin)) {
    return true;
  }
  return allowedOrigins.has(origin);
}

function resolveDefaultStaticDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, '../../client/dist');
  return existsSync(candidate) ? candidate : undefined;
}

function createStaticHandler(
  staticDir: string | undefined,
  roomManager: RoomManager,
): http.RequestListener {
  const staticRoot = staticDir ? path.resolve(staticDir) : undefined;

  return (req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const pathname = parseRequestPathname(req.url);
    if (pathname === null) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        rooms: roomManager.roomCount,
        provider: roomManager.generator.name,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (!staticRoot) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const candidate = path.resolve(staticRoot, rel);
    if (candidate !== staticRoot && !candidate.startsWith(staticRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    void (async () => {
      try {
        let target = candidate;
        let info = await stat(target).catch(() => null);
        if (!info || info.isDirectory()) {
          target = path.join(staticRoot, 'index.html');
          info = await stat(target).catch(() => null);
        }
        if (!info || !info.isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
        const data = await readFile(target);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': data.length,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : data);
      } catch {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Server Error');
      }
    })();
  };
}

export async function createPatchworkServer(
  opts: PatchworkServerOptions = {},
): Promise<PatchworkServer> {
  const host = (opts.host ?? process.env.CHAOS_HOST)?.trim() || '127.0.0.1';
  const requestedPort =
    opts.port ?? (process.env.PORT !== undefined ? Number(process.env.PORT) : 3000);
  const generator = opts.generator ?? createGeneratorFromEnv();

  // Fail closed at startup if CLI/provider probe fails before binding the listening socket
  if (typeof generator.probe === 'function') {
    await generator.probe();
  }

  const allowedOrigins = buildAllowedOrigins(opts.allowedOrigins);
  const allowMissingOrigin = Boolean(opts.allowMissingOrigin);
  const limits: RateLimitConfig = { ...DEFAULT_RATE_LIMITS, ...opts.rateLimits };
  const limiter = new SlidingWindowLimiter();
  const roomManager = new RoomManager({
    generator,
    timers: opts.timers,
    simHostOptions: opts.simHostOptions,
  });

  const staticDir = opts.serveStaticDir ?? resolveDefaultStaticDir();
  const server = http.createServer(createStaticHandler(staticDir, roomManager));
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: CAPS.MAX_WS_PAYLOAD_BYTES,
  });

  server.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, allowedOrigins, allowMissingOrigin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const pathname = parseRequestPathname(req.url);
    if (pathname === null) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname !== '/ws' && pathname !== '/') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress ?? 'unknown';
    let activeConn: ClientConnection | null = null;
    let wsClosed = false;
    let admissionInFlight = false;
    let admissionGen = 0;
    let inputWindowStart = Date.now();
    let inputWindowCount = 0;

    const detachActive = () => {
      if (!activeConn) return;
      const prev = activeConn;
      activeConn = null;
      const room = roomManager.getRoom(prev.roomCode);
      room?.handleDisconnect(prev);
    };

    const handleAdmissionResult = (gen: number, conn: ClientConnection | null) => {
      if (!conn) return;
      if (wsClosed || ws.readyState !== 1 || gen !== admissionGen) {
        roomManager.getRoom(conn.roomCode)?.handleDisconnect(conn);
        return;
      }
      activeConn = conn;
    };

    ws.on('close', () => {
      wsClosed = true;
      admissionGen += 1;
      detachActive();
    });

    ws.on('error', () => {
      wsClosed = true;
      admissionGen += 1;
      detachActive();
    });

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendError(ws, 'Invalid JSON message.');
        return;
      }

      let clean: unknown;
      try {
        clean = stripProtoKeys(parsed);
      } catch (err) {
        sendError(ws, err instanceof Error ? err.message : 'Invalid payload structure.');
        return;
      }

      if (!clean || typeof clean !== 'object' || Array.isArray(clean)) {
        sendError(ws, 'Message must be a JSON object.');
        return;
      }
      const msg = clean as Record<string, unknown>;
      if (typeof msg.type !== 'string') {
        sendError(ws, 'Message missing string type.');
        return;
      }

      switch (msg.type) {
        case 'room:create': {
          if (admissionInFlight) {
            sendError(ws, 'A room create or join request is already in progress.');
            return;
          }
          if (!limiter.allow(`create:${ip}`, limits.createPerMin, 60_000)) {
            sendError(ws, 'Rate limit exceeded for room creation.');
            return;
          }
          detachActive();
          const gen = ++admissionGen;
          admissionInFlight = true;
          void roomManager
            .createRoom(ws, {
              playerName: msg.playerName,
              seed: msg.seed,
              mode: msg.mode,
              revealMode: msg.revealMode,
            })
            .then((conn) => handleAdmissionResult(gen, conn))
            .catch((err) => {
              sendError(ws, err instanceof Error ? err.message : 'Failed to create room.');
            })
            .finally(() => {
              if (gen === admissionGen) admissionInFlight = false;
            });
          return;
        }

        case 'room:join': {
          if (admissionInFlight) {
            sendError(ws, 'A room create or join request is already in progress.');
            return;
          }
          if (!limiter.allow(`join:${ip}`, limits.joinPerMin, 60_000)) {
            sendError(ws, 'Rate limit exceeded for joining rooms.');
            return;
          }
          detachActive();
          const gen = ++admissionGen;
          admissionInFlight = true;
          void roomManager
            .joinRoom(ws, {
              roomCode: msg.roomCode,
              playerName: msg.playerName,
              reconnectToken: msg.reconnectToken,
            })
            .then((conn) => handleAdmissionResult(gen, conn))
            .catch((err) => {
              sendError(ws, err instanceof Error ? err.message : 'Failed to join room.');
            })
            .finally(() => {
              if (gen === admissionGen) admissionInFlight = false;
            });
          return;
        }

        case 'player:input': {
          if (!activeConn) return;
          const sanitized = sanitizePlayerInput(msg);
          if (!sanitized) {
            sendError(ws, 'Invalid player input (non-finite coordinates or seq).');
            return;
          }
          const now = Date.now();
          if (now - inputWindowStart >= 1000) {
            inputWindowStart = now;
            inputWindowCount = 0;
          }
          inputWindowCount += 1;
          if (inputWindowCount > limits.inputPerSec) {
            return;
          }
          roomManager.getRoom(activeConn.roomCode)?.handleInput(activeConn, sanitized);
          return;
        }

        case 'room:update_settings': {
          if (!activeConn) {
            sendError(ws, 'Join a room first.');
            return;
          }
          roomManager.getRoom(activeConn.roomCode)?.handleUpdateSettings(activeConn, {
            seed: msg.seed,
            mode: msg.mode,
            revealMode: msg.revealMode,
          });
          return;
        }

        case 'room:start': {
          if (!activeConn) {
            sendError(ws, 'Join a room first.');
            return;
          }
          roomManager.getRoom(activeConn.roomCode)?.handleStart(activeConn);
          return;
        }

        case 'turn:submit_prompt': {
          if (!activeConn) {
            sendError(ws, 'Join a room first.');
            return;
          }
          if (!limiter.allow(`prompt:${ip}`, limits.promptPerMin, 60_000)) {
            sendError(ws, 'Rate limit exceeded for prompt submissions.');
            return;
          }
          roomManager.getRoom(activeConn.roomCode)?.handleSubmitPrompt(activeConn, msg.prompt);
          return;
        }

        case 'turn:skip': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleSkip(activeConn);
          return;
        }

        case 'turn:next': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleNext(activeConn);
          return;
        }

        case 'turn:force_drop': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleForceDrop(activeConn);
          return;
        }

        case 'layer:reveal': {
          if (!activeConn || typeof msg.layerId !== 'string') return;
          roomManager.getRoom(activeConn.roomCode)?.handleReveal(activeConn, msg.layerId);
          return;
        }

        case 'layer:reveal_wave': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleRevealWave(activeConn);
          return;
        }

        case 'layer:toggle': {
          if (!activeConn || typeof msg.layerId !== 'string' || typeof msg.enabled !== 'boolean') {
            sendError(ws, 'Invalid layer:toggle payload.');
            return;
          }
          roomManager
            .getRoom(activeConn.roomCode)
            ?.handleToggleLayer(activeConn, msg.layerId, msg.enabled);
          return;
        }

        case 'layer:retry': {
          if (!activeConn || typeof msg.layerId !== 'string') return;
          if (!limiter.allow(`prompt:${ip}`, limits.promptPerMin, 60_000)) {
            sendError(ws, 'Rate limit exceeded for prompt submissions.');
            return;
          }
          roomManager.getRoom(activeConn.roomCode)?.handleRetryLayer(activeConn, msg.layerId);
          return;
        }

        case 'layer:remove': {
          if (!activeConn || typeof msg.layerId !== 'string') return;
          roomManager.getRoom(activeConn.roomCode)?.handleRemoveLayer(activeConn, msg.layerId);
          return;
        }

        case 'layer:client_error': {
          if (
            !activeConn ||
            typeof msg.layerId !== 'string' ||
            typeof msg.version !== 'number' ||
            !Number.isFinite(msg.version)
          ) {
            return;
          }
          roomManager
            .getRoom(activeConn.roomCode)
            ?.handleClientError(activeConn, msg.layerId, msg.version);
          return;
        }

        case 'room:undo': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleUndo(activeConn);
          return;
        }

        case 'room:reset_round': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleResetRound(activeConn);
          return;
        }

        case 'room:export_monster': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleExportMonster(activeConn);
          return;
        }

        case 'room:import_monster': {
          if (!activeConn) return;
          roomManager.getRoom(activeConn.roomCode)?.handleImportMonster(activeConn, msg.snapshot);
          return;
        }

        default: {
          sendError(ws, `Unknown message type '${msg.type}'.`);
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  }).catch(async (err) => {
    await roomManager.close().catch(() => undefined);
    throw err;
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  let closed = false;

  return {
    server,
    wss,
    roomManager,
    host,
    port: boundPort,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const client of wss.clients) {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await roomManager.close();
    },
  };
}
