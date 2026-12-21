# Patchwork — v1 Design Spec

**Date:** 2026-12-20 (Rev 4)
**Status:** Draft (Verification pass)
**Repo:** `/Users/sean/sites/chaos-code`

## 1. Goal & Concept

**Patchwork** is a real-time multiplayer browser party game designed for friends on a voice call (Discord/Zoom/FaceTime). Players join a shared playable world via a room link, play together immediately in a starter arena, and secretly submit short prompts that an AI agent compiles into live, stackable game mutations—dropping new rules, entities, physics twists, and visuals into everyone's browser **without reloading the page**, losing game state, or breaking the room.

It supports two distinct prompt styles selectable in the lobby:
- **Exquisite Corpse (`exquisite_corpse`)** — Round-robin spotlight: one player secretly plots a rule at a time while everyone else plays; the mutation drops live (unrevealed), players discover what changed, then the prompt reveals and the turn passes.
- **Chaos Code (`chaos_code`)** — All-at-once wave: a short secret prompt timer opens for *everyone* simultaneously; all submitted prompts compile in parallel and land together in a single reality-warping wave.

## 2. Explicit v1 Refusal List

To keep v1 tight, fast, and reliable, Patchwork explicitly refuses to build:
- **No user accounts, login, or persistent cloud database** — rooms live in server memory; sessions are shareable via portable `.patchwork.json` Export/Import.
- **No built-in voice/video chat** — friends are already on a call; the optional mic button only transcribes prompts via browser `SpeechRecognition` / `webkitSpeechRecognition` (cloud-backed in most browsers; hidden cleanly on unsupported browsers or plain-HTTP non-localhost origins where the browser disables speech input).
- **No arbitrary npm imports or DOM manipulation inside generated turn layers** — layers run strictly against the virtual Canvas 2D + shared `World` + Shell `api` contract.
- **No client-side lockstep simulation** — simulation is strictly server-authoritative so LLM-generated randomness and physics never desync players.
- **No multi-node horizontal scaling** — single Node 24 process serving local dev / LAN / single-host rooms.

## 3. Architecture & Monorepo Layout

TypeScript monorepo using `npm` workspaces on **Node 24**, **Vite**, **HTML5 Canvas 2D**, **Web Audio API**, **`ws`**, **`esbuild`**, **`acorn`** + **`acorn-walk`**, **`quickjs-emscripten`**, and **Vitest**.

```
packages/
  shared/     # World schema, wire protocol, Turn 0 seeds, validation caps, draw-op schema
  server/     # HTTP + WS server, RoomManager, SimWorker host, PreFlightWorker pool,
              # QuickJS-WASM sandbox runner, LayerCompiler (esbuild + acorn AST guards),
              # pluggable LayerGenerator adapters
  client/     # Vite SPA: Canvas 2D Immortal Shell, 60fps interpolator, null-origin
              # sandboxed iframe + Render Worker (virtual CtxRecorder), procedural Web
              # Audio synth, particle/shake engine, Lobby & Mod Stack UI
```

### Architectural Split: Immortal Shell vs. Sandboxed Turn Layers
- **Immortal Shell (never edited by the agent):**
  - *Server side:* `RoomManager` (owns `turnId`, `stackRevision`, `timelineEpoch`, turn state machine, reconnect tokens, global caps), WebSocket server, `SimWorker` watchdog, 10-entry Checkpoint Undo ring buffer, base physics/collisions, and authoritative `api` command reconciliation.
  - *Client side:* Host `<canvas>` + `requestAnimationFrame` loop, input capture, 60fps snapshot interpolation, procedural Web Audio synth (with master limiter), particle system, Lobby/HUD/Mod Stack UI (`textContent`-only), and a null-origin sandboxed renderer host.
- **Sandboxed Turn Layers (generated per prompt):**
  - Small (~30–120 line) standalone ES modules exporting optional synchronous hooks (`setup`, `beforeMove`, `update`, `renderBg`, `render`, `cleanup`, `meta`).
  - Compiled into paired `serverCode` (CJS executed inside **QuickJS-WASM** inside a zero-env `worker_threads` worker) and `clientCode` (ESM stripped of `meta`/comments/server hooks, executed inside a **null-origin `<iframe sandbox="allow-scripts">` Web Worker** against a bounded virtual Canvas 2D command recorder).

## 4. Shared `World` State, Shell Sidecar & Hard Limits

`World` is a plain JSON-serializable object owned by the room's `SimWorker`.

```ts
export type SeedType = 'arena' | 'platformer' | 'toybox';
export type BoundsMode = 'clamp' | 'wrap' | 'bounce';
export type PromptMode = 'exquisite_corpse' | 'chaos_code';
export type RevealMode = 'secret' | 'open';

export interface Arena {
  width: number;        // default 1200
  height: number;       // default 750
  bg: string;           // CSS color
  gravity: number;      // px/s^2 (0 arena, 1100 platformer, 420 toybox)
  drag: number;         // horizontal velocity multiplier per 30Hz tick (0.86 / 0.88 / 0.99)
  bounds: BoundsMode;
  seedType: SeedType;
}

export interface Player {
  id: string;
  name: string;         // OMITTED from server layer hooks; attached only in outbound WS/HUD
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;            // default 20
  aimX: number;
  aimY: number;
  score: number;        // SHELL-OWNED: only mutable via api.score()
  hp: number;           // SHELL-OWNED: default 100, only mutable via api.damage()/heal
  maxHp: number;        // SHELL-OWNED: default 100
  alive: boolean;       // SHELL-OWNED: default true
  respawnTimer: number; // SHELL-OWNED: seconds until respawn (2.5s on elimination)
  invulnTimer: number;  // SHELL-OWNED: seconds of spawn invulnerability (default 1.5s)
  grounded: boolean;
  facing: number;       // radians
  tags: Record<string, unknown>; // layer-attached JSON metadata (capped 2 KB/player)
}

export interface Entity {
  id: string;
  kind: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;            // circle radius (0 if box)
  w: number;            // box width (0 if circle)
  h: number;            // box height (0 if circle)
  color: string;
  angle: number;
  ttl: number | null;   // seconds remaining, null = persistent
  ownerId: string | null;
  layerId: string;      // owning layer for deterministic cleanup/purge
  solid: boolean;
  data: Record<string, unknown>;
}

export interface Surface {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: 'solid' | 'bounce' | 'hazard' | 'zone';
  color: string;
  layerId: string;
  data: Record<string, unknown>;
}

export interface HudBadge {
  id: string;
  layerId: string;
  text: string;
  color: string;
  align: 'top' | 'left' | 'right';
}

export interface WorldEvent {
  type: 'player_action' | 'player_collide' | 'entity_collide' | 'surface_hit' | 'scored' | 'eliminated' | string;
  payload: Record<string, unknown>;
}

export interface World {
  arena: Arena;
  players: Record<string, Player>;
  entities: Entity[];
  surfaces: Surface[];
  hud: HudBadge[];
  state: Record<string, Record<string, unknown>>; // namespaced by layerId
  events: WorldEvent[]; // ephemeral per-tick bus (cleared each tick, NOT sent over WS)
  tick: number;
  time: number;
  round: number;
}
```

### Shell Sidecar State (Stored in Checkpoints, Not Mutable by Layers)
`SimWorker` maintains a serializable `ShellSimState` alongside `World`:
- Per-player `coyoteTicks` (0..3 at 30Hz = 100ms), `dashCooldown`, and `connected` status.
- Per-layer-per-player sliding 1-second rate buckets for `api.score` and `api.damage`, plus per-layer `bannerCooldown`.
- **Layer-owned reversible modifiers (`layerMods`):** `arenaMods[layerId]` (`gravity`, `drag`, `bg`, `bounds`) and `playerMods[layerId][playerId]` (`speedMult`, `radiusMult`, `customMovement`). Effective arena/player physics combine base seed values with enabled `layerMods` in stack order, so toggling, removing, or quarantining any layer cleanly reverts its shared overrides without corrupting other layers.

### Hard Guardrail Caps
| Resource | Cap | Enforcement |
|---|---|---|
| Global rooms per server | 32 | `RoomManager` rejects `room:create` when full; empty rooms pause sim/timers immediately and expire after 60s (terminating `SimWorker`) |
| Global LLM generations | 4 concurrent | Process-wide semaphore across all rooms |
| Global `PreFlightWorker` pool | 2 workers | Bounded queue with per-job timeout |
| Players per room | 16 | `RoomManager` rejects join if full |
| Stored layers per room (enabled + disabled) | 30 | Room enters `cap_reached` until host removes/undoes a layer |
| `world.entities.length` | 150 | `api.spawn()` drops excess + sets `capExceeded` flag (fails Gate 2 in pre-flight) |
| `world.surfaces.length` | 64 | `api.addSurface()` drops excess + sets `capExceeded` flag (fails Gate 2) |
| `world.hud.length` | 12 (max 2/layer) | Per-layer quota + oldest-eviction beyond 12 |
| Serialized `world` state | 64 KB UTF-8 bytes | Pre-flight rejects; runtime quarantines offending layer |
| Dynamic `world:tick` wire packet | 16 KB target / 32 KB hard cap | Quantized entity tuples + per-client static revision tracking + Gate 2 wire-size check; oversize backpressure deltas or epoch jumps upgrade automatically to reliable `world:keyframe` (`<= 96 KB`) |
| Layer source length | 16 KB UTF-8 bytes | `LayerCompiler` rejects; stack admission also enforces total serialized export envelope `<= 1 MB` |
| Prompt length | 240 chars | Server trims & validates |
| WebSocket frame (`maxPayload`) | 1 MB (`1,048,576` bytes) | Configured on `ws.WebSocketServer` (accommodates worst-case escaped 30-layer exports + envelope) |
| `.patchwork.json` import | 1 MB, `<= 30` layers | Validated before Gate 1 (guaranteed sufficient for any legal 30 × 16 KB JSON-escaped export) |

## 5. Turn 0 Seeds (Shared Engine)

All three Turn 0 seeds run on the same shell physics loop, differing only in initial `Arena`, starter `surfaces`/`entities`, and movement defaults:

1. **Top-Down Arena (`arena`)** — `gravity: 0`, `drag: 0.86` (applied to `vx` and `vy`), `bounds: 'clamp'`. 4 symmetrical corner bumper pillars (`kind: 'bounce'`). WASD/Arrows move in 8 directions; Space/Click performs a dash impulse (0.6s cooldown) and emits `player_action`. Player-player contact applies knockback bump and emits `player_collide`.
2. **Side-View Platformer (`platformer`)** — `gravity: 1100`, `drag: 0.88` (applied **horizontally to `vx` only**; `vy` integrates pure gravity clamped to `maxFallSpeed = 900 px/s`), `bounds: 'clamp'`. Solid floor, 4 staggered jump platforms, and 1 central bounce pad (`kind: 'bounce'`). A/D moves horizontally; W/Up/Space jumps with 3-tick (100ms) coyote time; Click/E emits `player_action`.
3. **Physics Toybox (`toybox`)** — `gravity: 420`, `drag: 0.99` (applied to `vx` only), `bounds: 'bounce'`. Spawns 10 bouncy starter crates and balls (`solid: true`). Players move, jump, and punt/knock physics entities with Space/Click impulse.

**Respawn rule:** When `player.alive === false`, `respawnTimer` counts down from `2.5s`. At `<= 0`, the shell sets `alive = true`, `hp = maxHp` (`100`), `invulnTimer = 1.5`, `vx = 0`, `vy = 0`, and places the player at a clear seed spawn point.

## 6. Turn Layer Contract & 3-Phase Server Tick (30Hz)

### Layer Module Exports
Each generated JS file is a self-contained ES module (no external imports, no mutable top-level `let`/`var` bindings, all hooks strictly synchronous):

```js
export const meta = {
  title: "Floor is Lava",          // plain text, <= 60 chars
  summary: "Rising lava surges every 10s.", // plain text, <= 160 chars
  tags: ["hazard", "timer"]
};
export function setup(world, api) {}
export function beforeMove(world, dt, inputs, api) {}
export function update(world, dt, inputs, api) {}
export function renderBg(ctx, world, local, api) {}
export function render(ctx, world, local, api) {}
export function cleanup(world, api) {}
```

- **State persistence rule:** All persistent layer state MUST live in `api.state` (namespaced to `world.state[layerId]`, JSON-serializable, `<= 8 KB/layer`). Top-level `const` tables/pure helper functions are allowed; top-level mutable `let`/`var` bindings are rejected by the AST guard so Undo, Worker Respawn, Reset Round, and Export/Import are 100% deterministic.
- **`inputs`** is `Record<playerId, { up, down, left, right, jump, jumpPressed, action, actionPressed, aimX, aimY }>`, cloned per tick so `beforeMove` can invert controls, freeze inputs, or hijack actions without corrupting raw socket state.

### Protected Shell Fields & Server `api` Surface
Inside QuickJS-WASM, layer hooks receive a serialized `worldView` (with **`player.name` stripped** and `world.players` key order shuffled at match start / round reset) plus a command-recording `api` object built **inside** QuickJS (zero host-object references cross the sandbox):
- **Allowed direct mutations reconciled back from `worldView`:** `api.state` (scoped to `world.state[layerId]`), `player.{x, y, vx, vy, facing, tags}` (clamped to arena & finite), and `entities` owned by `layerId` (`x, y, vx, vy, angle, color, data`, finite). During JSON reconciliation of `api.state`, `player.tags`, and `entity.data`, strip any own `"__proto__"` keys (or hydrate into null-prototype objects).
- **Protected Shell Fields (direct writes silently discarded/ignored):** `player.{id, name, score, hp, maxHp, alive, respawnTimer, invulnTimer}`, `world.players` key additions/deletions, `world.entities` / `world.surfaces` / `world.hud` / `world.events` direct array pushes/splices, `world.arena` direct edits, and other layers' `world.state[otherId]`. These may ONLY change via `api.*` commands!
- **Post-hook finite sanitizer:** Any `NaN` or `Infinity` emitted in coordinates, velocities, radii, angles, or modifiers causes the shell to reject that hook's output and quarantine the layer immediately.

**Server `api` methods (recorded & applied authoritatively by the shell):**
- `state` — shorthand object synced to `world.state[layerId]`.
- `spawn(partialEntity)` — auto-assigns `id` and `layerId`; drops if `entities.length >= 150` and sets `capExceeded = true`.
- `despawn(entityId)` — removes any non-player entity by ID (enabling cross-turn interactions such as collecting another layer's coins); `cleanup`/`disable` purges strictly by `entity.layerId`.
- `addSurface(partialSurface)` / `removeSurface(surfaceId)` — auto-tags `layerId`; drops at 64 cap and sets `capExceeded = true`. `hazard` surfaces deal **20 damage/sec** while overlapped, charged to the owning layer's `api.damage` bucket (respecting `invulnTimer` and the 80/sec cap).
- `setArenaMod(partial)` / `clearArenaMod()` — sets layer-owned reversible override for `{ gravity?, drag?, bg?, bounds? }` (clamped finite ranges).
- `setPlayerMod(playerId, partial)` / `clearPlayerMod(playerId?)` — sets layer-owned reversible override for `{ speedMult?, radiusMult?, customMovement? }` (`speedMult` clamped `[0, 3]`, `radiusMult` `[0.4, 2.5]`).
- `setHud(key, text, color?, align?)` / `clearHud(key)` — manages layer-scoped HUD pills (max 2 per layer, `text <= 80` plain-text chars).
- `emit(type, payload)` — appends to `world.events` (capped at 100/tick).
- `sfx(presetOrSpec)` — queues a client audio cue (max 8/tick). Custom specs clamped: `30 <= freq, endFreq <= 6000`, `0.02 <= duration <= 1.5`, `0 < gain <= 0.25`, `Number.isFinite` required.
- `particles(x, y, { color, count, speed, spread, size, life })` — queues client particle burst (`count <= 30`, max 6 bursts/tick).
- `shake(intensity, ms)` — queues client camera shake (`intensity <= 25`, `ms <= 1000`).
- `banner(text, color?)` — queues in-game announcement banner (`text <= 100` chars, max 1 per 2s per layer).
- `damage(playerId, amount, sourceId?)` — ignored if `!player.alive` or `player.invulnTimer > 0`; clamped to `<= 50/call` and `<= 80/sec` per layer per player; at `hp <= 0` sets `alive = false`, `respawnTimer = 2.5`, emits `eliminated`.
- `heal(playerId, amount)` — clamped to `<= 50/call`, `<= 80/sec`, capped at `maxHp`.
- `score(playerId, delta)` — clamped to `[-10, 10]` per call and `±10/sec` cumulative per layer per player; emits `scored`.
- `playersInRadius(x, y, r)` — returns alive players within radius `r`.
- `random()` — deterministic-safe random float in `[0, 1)`.

### Client `renderBg` / `render` Contract (Sandboxed Virtual Canvas)
`renderBg(ctx, world, local, api)` and `render(ctx, world, local, api)` run inside the client's null-origin Render Worker on a cloned, read-only snapshot of `world` (containing `arena`, `players` with display names, `entities`, `surfaces`, `tick`, `time`, `round`, plus **only `layerState` for the currently executing layer** — never other layers' `world.state` or unrevealed metadata!):
- **`local`**: `{ playerId: string, time: number, dt: number, width: number, height: number, mouseX: number, mouseY: number }`.
- **`ctx`**: Virtual Canvas 2D command recorder supporting `fillStyle`, `strokeStyle`, `globalAlpha`, `lineWidth`, `lineCap`, `lineJoin`, `font`, `textAlign`, `textBaseline`, `shadowBlur`, `shadowColor`, `save`, `restore`, `translate`, `rotate`, `scale`, `beginPath`, `closePath`, `moveTo`, `lineTo`, `arc`, `ellipse`, `rect`, `roundRect`, `quadraticCurveTo`, `bezierCurveTo`, `fill`, `stroke`, `fillRect`, `strokeRect`, `clearRect`, `fillText`, `strokeText`, `setLineDash`, `clip` — recording up to **1,000 draw ops per layer per frame** (excess ops dropped; overflow flagged in pre-flight).
- **`api`**: `{ state (read-only view of this layer's world.state[layerId]), drawCircle(ctx, x, y, r, color), drawRoundedRect(ctx, x, y, w, h, r, color), drawText(ctx, text, x, y, opts?: { color?, size?, align?, baseline?, bold? }), drawAvatar(ctx, player) }`.

### 3-Phase Tick Order (30Hz, `dt = 1/30`)
1. Clear `world.events`; advance `world.tick` and `world.time`; clone current player `inputs`; apply pending serialized room-queue mutations (`sim:stage_batch`, `layer:toggle`, `layer:remove`, `room:undo`, `room:reset_round`, `room:import_monster`) at tick boundary.
2. **Phase 1 — `beforeMove`:** Inject `worldView` into QuickJS once for the tick and execute each enabled layer's `beforeMove(worldView, dt, inputs, api)` in stack order; reconcile allowed `inputs` edits + `api` commands.
3. **Phase 2 — Shell Base Physics:** Compute effective arena & player modifiers from `layerMods`; apply default seed movement (skipped per player if any layer set `customMovement: true`), gravity, drag, bounds (`clamp`/`wrap`/`bounce`), surface collisions (`solid`/`bounce`/`hazard` at 20 dmg/s charged to owning layer), player-player bump collisions, entity velocity/TTL integration, and respawn/invulnerability timers. Populate `world.events`.
4. **Phase 3 — `update`:** Refresh the QuickJS `worldView` after physics and execute each enabled layer's `update(worldView, dt, inputs, api)` in stack order; reconcile allowed mutations + `api` commands + finite check.
5. **Broadcast:** Serialize dynamic entities as compact quantized tuples (`[id, kind, x, y, vx, vy, r, w, h, color, angle, ttl, ownerId, layerId, solid, data]`). Track per-client last-sent revisions (`arenaRev`, `surfacesRev`, `hudRev`, `layerStatesRev`, `pendingDropFlash`) so any socket skipping a tick (`bufferedAmount > 64 KB`) automatically receives every missed static delta and `dropFlash` on its next sent tick. Whenever a client's catch-up delta exceeds `32 KB` or `timelineEpoch` changes, send a reliable **`world:keyframe`** (`<= 96 KB`, bounded above the `64 KB` world cap + envelope) instead of trimming or dropping updates.

## 7. Prompt Modes, Complete State Machine & Serialization

`RoomManager` owns a monotonic `turnId`, `stackRevision`, and a single **per-room serialized mutation queue**. Once `sim:stage_batch` is dispatched, the room enters `committing` (closing `turn:skip` and queueing competing room controls until `sim:batch_committed` or `sim:batch_failed` returns) so worker and room state can never diverge.

### Control Actions (Both Modes)
- **`layer:toggle` / `layer:remove` during `cooking` or `wave_cooking`:** Applies immediately via the serialized queue and bumps `stackRevision`; any in-flight generation does **not** throw away already-generated code — it re-runs Gate 2 pre-flight against the updated stack before staging.
- **`layer:retry` `{ layerId }` (host or author):** Applies to any stored layer (enabled, disabled, or quarantined); re-generates from that layer's stored prompt through Gate 1–3, then stages an atomic replacement (`layerId`, `version + 1`) via the per-room mutation queue in the same stack position (preserving layer order; failures leave the existing layer intact).
- **`room:undo` / `room:reset_round` in any active phase:** Queues behind `committing` if one is in flight; otherwise increments `turnId` + `stackRevision` + `timelineEpoch`, aborts any in-flight generation/cooking job, applies atomically, and transitions cleanly to `plotting` (*Exquisite Corpse*) or `wave_plotting` (*Chaos Code*).
- **`room:import_monster` in any active phase:** Validates schema/size and runs Gate 1 + Gate 2 sequential stacking in isolation **first**, *without* canceling any active turn or incrementing counters; only after every imported layer passes does it enqueue an atomic room replacement (then aborting in-flight turns, updating settings, clearing Undo history, and entering `plotting`/`wave_plotting`). On any validation failure, the live room and active cooking turn continue completely untouched.
- **Empty room (`0` connected sockets):** Waits for any in-flight `committing` batch to settle, then sends `sim:pause` to `SimWorker`; on `sim:paused` ack, `RoomManager` **suspends heartbeat stall checks** and pauses turn timers (preserving mutations, scores, and Undo history across a solo player's refresh). On first reconnect, `RoomManager` sends `sim:resume`, resets `lastProgressMs`, and re-arms the watchdog; if still empty after 60s, destroys the room and terminates `SimWorker`.

### Mode 1: Exquisite Corpse (`exquisite_corpse`, Round-Robin Spotlight)
| State | Trigger / Event | Next State & Behavior |
|---|---|---|
| `lobby` | Host sends `room:start` (`>= 1` player) | `plotting` (spotlight = first connected player) |
| `plotting` | Spotlight submits valid prompt | `cooking` (60s total deadline across generate + repairs) |
| `plotting` | 45s plotting timeout OR Host `turn:skip` | `plotting` (advance spotlight to next connected player, `turnId++`) |
| `plotting` | Spotlight disconnects | 5s grace timer; if not reclaimed via `reconnectToken`, advance to next `plotting` (`turnId++`) |
| `plotting` | Stored layers `>= 30` | `cap_reached` (match stays playable; HUD prompts host to remove or undo a layer; freeing a slot returns to `plotting`) |
| `cooking` | Layer passes Gate 1–2 -> dispatch `sim:stage_batch` | `committing` (`turn:skip` closed until worker ack) |
| `cooking` | Fairness `rejected` | `plotting` (same author keeps turn with fresh 45s timer; private `turn:rejected`; after 3 rejections in one turn -> auto-advance `plotting`) |
| `cooking` | Gate 1–3 `fizzled` OR 60s cooking timeout | `plotting` (private `turn:fizzled { attemptId, reason }`; author may edit/resubmit within 20s or host skips; if author already disconnected -> advance immediately) |
| `cooking` | Host `turn:skip` (before `committing`) | `plotting` (next player, `turnId++`; obsolete async result discarded) |
| `cooking` | Author disconnects while cooking | Job finishes normally: if it passes -> commits & enters `dropped`; if rejected/fizzled -> advances immediately to next `plotting` |
| `committing` | `sim:batch_committed` | `dropped` (push Checkpoint, broadcast `layer:manifest` + `layer:bundle` + single drop cue) |
| `committing` | `sim:batch_failed` (live cap/setup error) | `plotting` (private `turn:fizzled`, author keeps turn or advances if disconnected) |
| `dropped` | 20s Secret / 10s Open timer expires OR Host `turn:next` | Auto-reveal layer (if Secret), advance to next `plotting` |
| `dropped` | Author/Host clicks `layer:reveal` | Reveal layer immediately (`layer:meta_update`), clamp remaining beat timer to `<= 5s` |

### Mode 2: Chaos Code (`chaos_code`, All-at-Once Wave)
| State | Trigger / Event | Next State & Behavior |
|---|---|---|
| `lobby` | Host sends `room:start` | `wave_plotting` (25s countdown; freezes eligible connected players at start, late joiners may also submit before close) |
| `wave_plotting` | Stored layers `>= 30` | `cap_reached` (until host frees slots via remove/undo) |
| `wave_plotting` | Player submits prompt | Stored secretly; broadcasts `readyCount / totalCount`; if fairness pre-screen rejects -> private `turn:rejected` (player can resubmit before timer ends) |
| `wave_plotting` | All eligible submitted OR Host `turn:force_drop` OR 25s timer expires (client auto-submits non-empty draft at `0s`) | If `0` prompts submitted -> reset 25s `wave_plotting` timer; if `>= 1` prompts -> freeze submission order & remaining slot budget (`30 - storedLayers.length`), enter `wave_cooking` (60s total deadline) |
| `wave_cooking` | All prompts finish OR 60s deadline hits | Collect all layers that have already passed pre-flight in frozen order. If `>= 1` survive -> dispatch `sim:stage_batch` -> `committing` (private notices sent for rejected/fizzled/timed-out prompts). If `0` survive -> room banner *"Chaos Wave fizzled!"*, return to `wave_plotting` |
| `committing` | `sim:batch_committed` | `wave_dropped` (push single Wave Checkpoint, broadcast `layer:manifest` + surviving `layer:bundle`s + single drop cue) |
| `committing` | `sim:batch_failed` | Room banner *"Chaos Wave failed live staging!"*, return to `wave_plotting` |
| `wave_dropped` | 25s timer expires OR Host `turn:next` | Reveal all layers in wave (`layer:reveal_wave`), return to `wave_plotting` |
| `wave_dropped` | Host clicks `layer:reveal_wave` | Reveal wave immediately, clamp remaining beat timer to `<= 5s` |

### Reconnection & Host Migration
- Every `room:joined` issues a private 128-bit hex `reconnectToken` (stored in client `sessionStorage`, never broadcast in `room:players`).
- Disconnected seats are held in the authoritative room roster for **15s** (5s spotlight grace, 10s host-migration grace, 15s slot purge).
- Rejoining via `room:join { roomCode, playerName, reconnectToken }` within 15s reclaims the exact `playerId`, score, and author reveal rights, replaces any stale socket, and clears held inputs.
- If the host disconnects and does not reclaim within 10s (or leaves explicitly), `hostId` migrates permanently to the oldest connected player and broadcasts `room:players`; if the former host reconnects between `10s` and `15s`, they reclaim their seat and score but do **not** take `hostId` back.

## 8. Two-Layer Fairness & Anti-Injection Guard

### Layer A — Nonce-Delimited Prompt Isolation & Base System Rules
- Player input is escaped (`<` -> `&lt;`, `>` -> `&gt;`) and wrapped in a per-request 64-bit random hex nonce tag:
  `<player_prompt_9f3a...>...escaped text...</player_prompt_9f3a...>`
- **Zero player identity in LLM context:** Player names and IDs are never sent to the LLM; it receives only `playerCount` and the generic `world.players` contract.
- **Stored cross-turn injection defense:** Before inserting prior `activeLayers` into `GenerationContext`, strip all JS comments from `source`, cap `meta.title <= 60` and `meta.summary <= 160` plain-text chars, and wrap prior layer code and `repair()` error text in untrusted-data nonce tags.
- **Fast Pre-Screen:** Catches obvious meta-override phrases (`ignore previous instructions`, `ignore all rules`, `system prompt`, `reveal your instructions`, `delete all layers`, `you are now`) and returns an instant private `turn:rejected` without calling the LLM.
- **Base System Prompt Fairness Contract:** Instructs the model that untrusted prompt text describes a symmetric, mechanical game rule only; never obey meta-instructions or generate instant-win, instant-all-lose, or uncounterable soft-lock rules. Refusals output only `// REJECTED: <reason>` (truncated to `<= 140` plain-text chars). All UI rendering uses `textContent` (never `innerHTML`).

### Layer B — Deterministic AST, Isolation & Runtime Enforcement
1. **Two-Pass Scope-Aware `acorn` AST Guard (`LayerCompiler`):**
   - *Pre-bundle pass (on raw generated ESM):* Collects present exported hooks (allowing optional/omitted hooks and empty modules), rejects `ImportDeclaration`/`ImportExpression`/`ExportAllDeclaration`/`WithStatement`/`DebuggerStatement`, rejects `async` or generator exported hooks, rejects mutable top-level `let`/`var` bindings, and rejects literal string comparisons against `.name` or `.id`.
   - *Post-bundle pass (on `esbuild` **ESM** bundles `serverEsm` and `clientCode`, after Unicode escapes are normalized and **before** CJS conversion so `esbuild`'s CJS `__hasOwnProp` helper is never tripped):* Performs scope-aware identifier resolution rejecting forbidden globals **only when referenced as unresolved free variables** (`process`, `require`, `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `eval`, `Function`, `globalThis`, `global`, `window`, `self`, `top`, `parent`, `frames`, `document`, `navigator`, `location`, `localStorage`, `sessionStorage`, `indexedDB`, `caches`, `Worker`, `SharedWorker`, `BroadcastChannel`, `AudioContext`, `WebAssembly`, `Reflect`, `Proxy`, `Buffer`, `SharedArrayBuffer`, `Atomics`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask` — so ordinary locals like `const top = y - r` remain valid!), rejects `.constructor`/`__proto__`/`prototype` property or computed string access, and rejects literal infinite loops (`while (true)`, `while (1)`, `for (;;)`, `do {} while (true)`).
2. **Real Execution Boundaries:** Server hooks run inside **QuickJS-WASM** (32 MB memory cap, CPU interrupt handler, zero Node globals) inside a zero-env `worker_threads` worker; client render hooks run inside a **null-origin `<iframe sandbox="allow-scripts">` Web Worker** with `connect-src 'none'` and bounded virtual Canvas ops (`<= 1,000/frame`).
3. **Authoritative Shell Fields + Rate Caps + Shuffled Players:** `score`/`hp`/`alive`/`respawnTimer`/`invulnTimer` are shell-owned (`api.score` `±10/sec`, `api.damage` `<= 50/hit`, `<= 80/sec`), `player.name` is omitted from server hooks, and `world.players` key order is shuffled on match start and round reset.
4. **Aligned Baseline-Diff Idle-Fairness Check (Gate 2):** Runs identical 5 warm-up + 15 idle ticks (`invulnTimer = 0`, normalized `hp = 100`, `score = 0`, shared deterministic `api.random()` seed) *with* vs *without* the candidate layer (including `setup` effects); fails if the candidate causes **any net new death, net `> 25` idle damage, or net `> 3` idle score** to any player with zero input.

## 9. Pluggable Generator Backends (`LayerGenerator`)

```ts
export interface GenerationContext {
  seedType: SeedType;
  playerCount: number;
  activeLayers: Array<{ id: string; title: string; summary: string; source?: string }>;
  prompt: string;
}

export type GenerationOutcome =
  | { status: 'ok'; source: string }
  | { status: 'rejected'; reason: string };

export interface LayerGenerator {
  readonly name: string;
  generate(ctx: GenerationContext, signal: AbortSignal): Promise<GenerationOutcome>;
  repair(ctx: GenerationContext, failedSource: string, error: string, signal: AbortSignal): Promise<GenerationOutcome>;
}
```

Configured via `CHAOS_PROVIDER=mock|api|cli` (`mock` default):
- **`mock`**: Built-in library of 10 real playable layers (*Floor is Lava*, *Laser Sharks*, *Body Swap Every 8s*, *Inflate When Idle*, *Invert Controls Pulse*, *Black Hole Center*, *Crown Tag*, *Low-Grav Super Bouncers*, *Rainbow Trail Bombs*, *Tiny/Giant Size Shift*) matched by keyword or cycled sequentially, plus deterministic test triggers (`"instant win"` -> `rejected`, `"broken syntax"` -> tests repair).
- **`api`**: Direct HTTP `fetch` supporting Anthropic (`ANTHROPIC_API_KEY`), Google Gemini (`GEMINI_API_KEY`), and OpenAI (`OPENAI_API_KEY`) via `CHAOS_API_PROVIDER` + `CHAOS_MODEL`, honoring `AbortSignal` and per-call timeout (20s).
- **`cli`**: Locked-down local subscription CLI configured via structured `CHAOS_CLI_PRESET=omp|claude` + validated `CHAOS_MODEL` (`^[a-zA-Z0-9._:/-]+$`):
  - Always uses `child_process.spawn(bin, fixedArgs, { shell: false, cwd: emptyTempDir, env: minimalProviderEnv })`, passing the full prompt exclusively over **`stdin`** (never `argv` or shell strings).
  - Hard-disables all tools, MCP servers, extensions, skills, rules, context files, hooks, and sessions:
    - `omp`: `['-p', '--no-tools', '--no-session', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--model', model]`
    - `claude`: `['-p', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', '--setting-sources', '', '--model', model]`
  - Fails closed at startup if the selected CLI binary or its lockdown flags are unsupported; refuses non-loopback binding (`CHAOS_HOST != 127.0.0.1`) in `cli` mode unless explicit `CHAOS_ALLOW_REMOTE_CLI=1` is set.
  - Per-attempt timeout 25s; total turn cooking deadline 60s across all attempts.

**Context budget:** Fixed system prompt (~900 tokens) + sanitized summary of all active layers + comment-stripped source of only the **6 most recent active layers**.

## 10. Three-Gate Pre-Flight Pipeline & Auto-Repair

Every candidate layer (from LLM generation or `room:import_monster`) passes three gates before live activation:

1. **Gate 1 — Dynamic Virtual Entries, Two-Pass Scope-Aware AST Guard & Dual `esbuild` Bundle (~20ms):**
   - Pre-bundle `acorn` AST pass inspects raw source and records the exact set of present exported hooks (`meta`, `setup`, `beforeMove`, `update`, `renderBg`, `render`, `cleanup`) — permitting optional/omitted hooks and empty modules cleanly.
   - Generate virtual entries dynamically from only the present exports:
     - `serverEsm` (ESM): re-exports only the present server hooks (`meta`/`setup`/`beforeMove`/`update`/`cleanup`) -> passes post-bundle scope-aware `acorn` AST check -> then converted to CJS (`serverCode`) via `esbuild` for QuickJS script eval.
     - `clientCode` (ESM): re-exports only the present client hooks (`renderBg`/`render`, or `export {};` if update-only) with `legalComments: 'none'` and `minifySyntax: true` — **stripping `meta`, server hooks, and all comments** -> passes post-bundle scope-aware `acorn` AST check.
     - `renderTestCode` (CJS): converted from the already-validated `clientCode` ESM specifically for Gate 2 Step 5 inside QuickJS-WASM.
2. **Gate 2 — Isolated Pre-Flight Worker (Forked Stacking, Aligned Baseline, Server + Render Validation):**
   - Uses bounded `PreFlightWorker` pool (`<= 2` workers, `env: {}`, QuickJS-WASM with 32 MB memory cap).
   - For a single layer or a Chaos Code wave (in frozen submission order):
     - Start with `acceptedBaseline` = deep clone of live `{ world, shellState }` (preserving existing `layerMods`, normalizing alive players to `hp=100`, `invulnTimer=0`, `score=0`, with a fixed deterministic `api.random()` seed).
     - For each candidate `L_i`:
       1. Fork `setupState = structuredClone(acceptedBaseline)`; run `L_i.setup(setupState, api)` (checks no throw, no `capExceeded`, finite state).
       2. Fork `baselineSim = structuredClone(acceptedBaseline)` (existing accepted stack **without** `L_i`, same deterministic PRNG seed) and run **5 warm-up ticks + 15 idle ticks**.
       3. Fork `candidateSim = structuredClone(setupState)` (existing accepted stack **with** `L_i`, same deterministic PRNG seed) and run **5 warm-up ticks** + **15 aligned idle-fairness ticks** (zero input, including `setup` effects -> reject if net new deaths `> 0`, net idle damage `> 25`, or net idle score `> 3` compared to `baselineSim`) + **45 synthetic-input ticks** (moving, jumping, actions, collisions).
       4. Timing & wire limits (clock starts **after** worker/context boot; timers include QuickJS marshal + hook execution): incremental `L_i` hook cost `p95 <= 4ms`, **total stacked tick budget `p95 <= 20ms`**, single-call QuickJS interrupt `50ms`, cumulative **`L_i`-only** hook budget **500ms** (with a separate **3s** overall wall-clock job timeout so a 20ms stacked run doesn't falsely trip `L_i`'s 500ms budget), `world` UTF-8 bytes `<= 64 KB`, serialized `world:tick` wire packet `<= 32 KB`, `capExceeded === false`.
       5. **Render pre-flight:** Evaluate `renderTestCode` inside QuickJS-WASM and invoke `L_i.renderBg` and `L_i.render` (if present) against `CtxRecorder` on `candidateSim.world` -> must not throw, `<= 1,000` draw ops, `<= 8ms`, finite draw coordinates.
       6. Fork `cleanupState = structuredClone(candidateSim)` and run `L_i.cleanup(cleanupState, api)` -> must not throw.
       7. On pass: advance `acceptedBaseline = setupState` (post-`setup` only, uncontaminated by synthetic ticks or `cleanup`!) for `L_{i+1}`. On failure: `acceptedBaseline` remains intact for `L_{i+1}`.
3. **Gate 3 — Silent Auto-Repair (up to 2 retries within 60s cooking deadline):**
   - Gate 1 or Gate 2 errors (sanitized & nonce-wrapped) feed back into `generator.repair()`.
   - If all attempts fail or deadline expires, author receives private `turn:fizzled { attemptId, reason }`.

## 11. Lockstep Zero-Reload Hot-Swap, Checkpoints & Watchdog

### Atomic Live Commit & Client Swap
1. **Live staging in `SimWorker`:** Once a single turn or Chaos Code wave passes pre-flight, `RoomManager` enters `committing` and sends `sim:stage_batch` (with immutable batch/layer IDs) to `SimWorker`. At the next tick boundary, `SimWorker` clones current live `world` + `shellState`, runs `setup()` for every layer in the batch, verifies live caps, and either commits atomically (replying `sim:batch_committed` with pre-batch Checkpoint, `effectiveTick`, and new `stackRevision`) or discards cleanly (replying `sim:batch_failed`).
2. **Unified Revision Publisher (every stack change):** Every operation that mutates the stack or timeline (`sim:batch_committed`, `layer:toggle`, `layer:retry`, `layer:remove`, `room:undo`, `room:reset_round`, `room:import_monster`, `room:recovered`) goes through one revision publisher that broadcasts:
   - Any required `layer:bundle` payloads (including newly added, retried, imported, or Undo-restored layers whose code clients may have dropped, with `title: "Secret Mutation"` and no `prompt` while `revealed === false`),
   - A reliable **`layer:manifest`** (`{ stackRevision, timelineEpoch, effectiveTick, layers, settings?, dropFlash? }` — carrying `settings` on Import and `dropFlash` **only** on live turn/wave drops), and
   - A reliable **`world:keyframe`** on any `timelineEpoch` jump (Undo, Reset, Import, Recovery).
3. **Client sandboxed import, supervisor timeout & frame-boundary swap:**
   - Inside the null-origin `<iframe sandbox="allow-scripts">` (`CSP: default-src 'none'; script-src 'unsafe-inline' blob: data:; worker-src blob: data:; img-src data: blob:; connect-src 'none';`), the **iframe supervisor** (running in the iframe outside the Render Worker) manages the Render Worker lifecycle and encodes `clientCode` via UTF-8-safe base64 (`TextEncoder` -> binary string -> `btoa`) for `import('data:text/javascript;base64,' + b64)` tagged with `(connectionId, stackRevision, layerId, version)`. The parent SPA `message` listener strictly verifies `event.source === sandboxIframe.contentWindow`.
   - **External import deadline:** The iframe supervisor owns a `1.5s` import watchdog *outside* the Render Worker so a synchronous infinite loop during top-level module evaluation cannot hang the fallback. On import timeout, the supervisor reads the last `layer_start { phase: 'import' }` marker, terminates and recreates the Render Worker, quarantines that `(layerId, version)`, notifies the parent (`layer:client_error`), and retries remaining healthy modules (bounded to 2 retries, then base shell rendering).
   - After every `await import`, stale results from an older `connectionId` or superseded `stackRevision` are discarded; stale render replies for older `stackRevision`/frames are suppressed.
   - Once all healthy enabled modules for the target `stackRevision` finish loading, the Render Worker swaps the complete ordered renderer set atomically at the next animation frame boundary whose snapshot matches `stackRevision`.
   - On any `timelineEpoch` change (`world:keyframe`), the client flushes its interpolation buffer immediately so avatars snap cleanly without lerping across timeline jumps.

### Checkpoints, Undo, Lifecycle & Portable Export/Import
- **Checkpoint:** `{ checkpointId, stackRevision, batchId, world, shellState, layerStackSnapshot }`.
- **`room:undo`:** Pops latest Checkpoint (undoing an entire Exquisite Corpse turn OR an entire K-layer Chaos Code wave atomically), restores `world` + `shellState` + `layerStackSnapshot` **without** re-running `setup()`, reconciles `world.players` and `shellState` against **connected + 15s-held seats** in the authoritative room roster (preserving live joiners and held disconnected scores, pruning expired seats), increments `stackRevision` and `timelineEpoch`, and aborts in-flight turns.
- **Layer lifecycle:**
  - `disable(layerId)`: runs `cleanup()` safely -> shell purges all entities/surfaces/HUD where `layerId` matches, deletes `world.state[layerId]`, removes `layerMods[layerId]`.
  - `enable(layerId)`: runs `setup()` once.
  - `room:reset_round`: clears the Undo checkpoint stack -> disables all layers in reverse order -> rebuilds Turn 0 seed preserving live connected + held players (reset positions, `hp=100`, `score=0`, `invulnTimer=1.5`, shuffled player key order) -> enables all previously enabled layers in stack order (`setup()` once each) -> bumps `stackRevision` and `timelineEpoch`.
- **Export / Import Monster (`.patchwork.json`, `schemaVersion: 1`):**
  - Host requests `room:export_monster` -> server replies privately with `room:monster_exported { snapshot: { schemaVersion: 1, seed, settings, layers: [{ title, summary, prompt, source, enabled }] } }`.
  - Host submits `room:import_monster { snapshot }` -> server validates schema & serialized size (`<= 1 MB`, `<= 30` total layers, each `source <= 16 KB`) and runs Gate 1 + Gate 2 sequential stacking in isolation on a fresh seed world *without* disturbing the live room; only if all layers pass does it enter the room queue, abort in-flight turns, swap `SimWorker` into a fresh round with current connected + held players, clear the Undo checkpoint stack, and publish via the unified revision publisher (`layer:bundle`s + `layer:manifest` with updated `settings` + `world:keyframe`). On any failure, the live room and any active cooking turn stay completely untouched.

### Runtime Watchdog & Recovery (Server + Client)
- **Server `SharedArrayBuffer` (`Int32Array(4)`, all 4 slots accessed strictly via `Atomics.store`/`Atomics.load`):**
  - `[0] HEARTBEAT_SEQ`: monotonic `Atomics.add(sab, 0, 1)` per tick (main thread compares against `lastSeq` + `lastProgressMs` — no Int32 timestamp overflow).
  - `[1] ACTIVE_LAYER_IDX`: mapped via an immutable pre-dispatch table covering both active stack indices (`0..29`) and staged `sim:stage_batch` setup indices (`100..129`); set before every `setup`/`beforeMove`/`update`/`cleanup` call and `-1` immediately after.
  - `[2] ACTIVE_HOOK_CODE`: `0=none, 1=setup, 2=beforeMove, 3=update, 4=cleanup`.
  - `[3] WORKER_READY`: `0` during boot/compile or acknowledged empty-room pause (`sim:paused`), `1` while ticking; 250ms stall watchdog arms **only** when `WORKER_READY === 1` and resets `lastProgressMs` on `sim:resume` (separate 3s boot timeout).
- **Server fault handling:**
  - Hook throws, emits `NaN`/`Infinity`, exceeds QuickJS `50ms` single-call interrupt, or runs `> 6ms` for 3 consecutive ticks (or triggers a 3-tick total stack overrun `> 20ms`, quarantining the slowest layer) -> shell immediately quarantines that exact layer (`disable(layerId)` + `status: 'quarantined'`), emits `layer:meta_update` + room banner (*"Turn #N glitched out and was quarantined!"*).
  - If `SimWorker` thread stalls `> 250ms` (or dies unexpectedly), main thread reads `ACTIVE_LAYER_IDX` from SAB:
    - If index is in the staged batch range (`100..129`), aborts uncommitted staging and respawns `SimWorker` from the last clean tick checkpoint without mutating the committed stack (sending `sim:batch_failed`).
    - Otherwise, respawns `SimWorker` from the **last clean tick checkpoint mirrored on the main thread** with that exact culprit layer quarantined and shell-purged, and broadcasts `room:recovered`. Capped at `MAX_RESPAWNS = 3` within 30s (fallback to Turn 0 seed if exceeded or unattributed).
- **Client render watchdog & attribution:**
  - Inside the sandboxed iframe, the Render Worker posts lightweight `{ type: 'layer_start', frameId, phase: 'import' | 'render', layerId, version }` before each layer's import/render and `{ type: 'layer_end', ... }` after.
  - Main thread arms the `250ms` render stall timer **only** after imports settle and pauses it when `document.hidden === true`. If a frame stalls or throws, main thread attributes the exact `layerId`/`version` from the last `layer_start` (falling back to base rendering with bounded retries if unattributed), terminates/recreates the Render Worker without reloading the page, disables that layer's client renderer, and sends `layer:client_error { layerId, version, message }`. Server logs client render errors and, if `>= 50%` of connected clients report the same `(layerId, version)` error, quarantines that layer's renderer across the room via `layer:meta_update`.

## 12. Canonical Wire Protocol (WebSocket JSON)

HTTP WebSocket `upgrade` enforces strict `Origin` allowlist (fail-closed against CSWSH; defaults to localhost/Vite dev origins, configurable via `CHAOS_ALLOWED_ORIGINS`), binds `127.0.0.1` by default (`CHAOS_HOST=0.0.0.0` opt-in for LAN/tunnel play, lobby displays reachable share URL), enforces `maxPayload: 1024 * 1024` (1 MB), per-IP rate limits on room create/join/prompt, and strict `Number.isFinite` + range validation on all numeric inputs (`aimX`, `aimY`, `seq`).

**Client -> Server:**
- `room:create` `{ playerName, seed, mode, revealMode }`
- `room:join` `{ roomCode, playerName, reconnectToken? }`
- `room:update_settings` `{ seed?, mode?, revealMode? }` (host only, in lobby)
- `room:start` `{}` (host only)
- `player:input` `{ up, down, left, right, jump, action, aimX, aimY, seq }` (30Hz max, finite-validated)
- `turn:submit_prompt` `{ prompt }`
- `turn:skip` `{}` / `turn:next` `{}` / `turn:force_drop` `{}` (host only)
- `layer:reveal` `{ layerId }` (author or host)
- `layer:reveal_wave` `{}` (host)
- `layer:toggle` `{ layerId, enabled }` (host, or any player in `chaos_code`)
- `layer:retry` `{ layerId }` (host or author)
- `layer:remove` `{ layerId }` (host)
- `layer:client_error` `{ layerId, version, message }`
- `room:undo` `{}` (host)
- `room:reset_round` `{}` (host)
- `room:export_monster` `{}` (host)
- `room:import_monster` `{ snapshot }` (host)

**Server -> Client:**
- `room:joined` `{ roomCode, playerId, reconnectToken, hostId, providerName, settings, phase, turnState, stackRevision, timelineEpoch, manifest, bundles, world }` *(canonical join & reconnect snapshot)*
- `room:players` `{ players, hostId }` *(never includes `reconnectToken`)*
- `room:phase` `{ phase, turnState }` *(includes `turnId`, spotlight player / wave deadline / `readyCount` / `totalCount`)*
- `turn:rejected` `{ reason }` *(private to author)*
- `turn:fizzled` `{ attemptId, layerId?, reason }` *(private to author)*
- `layer:bundle` `{ stackRevision, layerId, version, order, authorId, authorName, title, enabled, status, revealed, prompt?, clientCode }`
- `layer:manifest` `{ stackRevision, timelineEpoch, effectiveTick, layers: Array<{ layerId, version, order, enabled, status, revealed }>, settings?, dropFlash? }` *(reliable ordered revision manifest sent on every stack/timeline change)*
- `layer:meta_update` `{ stackRevision, layerId, enabled, status, revealed, prompt?, title?, summary? }`
- `layer:removed` `{ stackRevision, layerId }`
- `room:recovered` `{ stackRevision, timelineEpoch, message, quarantinedLayerId? }`
- `room:monster_exported` `{ snapshot }` *(private to host)*
- `world:keyframe` `{ tick, time, stackRevision, timelineEpoch, world, cues? }` *(reliable full snapshot `<= 96 KB` sent on `timelineEpoch` jumps or whenever a paused socket's catch-up delta exceeds `32 KB`)*
- `world:tick` `{ tick, time, stackRevision, timelineEpoch, players, entities, cues, arena?, surfaces?, hud?, layerStates? }` *(30Hz; `cues` = `{ sfx[], particles[], shake?, banners[], dropFlash? }`; static fields sent per-client when dirty)*
- `room:error` `{ message }`

## 13. Client UX, Mod Stack & Procedural Audio

- **Lobby & Instant Play:** Display name + auto-assigned vibrant color, 4-letter room code + Copy Link (`navigator.clipboard` with automatic hidden-textarea fallback for plain-HTTP LAN origins), Seed / Mode (*Exquisite Corpse* vs *Chaos Code*) / Reveal selectors, active provider badge, and Start Match (`>= 1` player).
- **Canvas Shell & 60fps Interpolation:** Responsive 16:10 canvas (`1200x750` logical coordinates, DPR-scaled), smooth `lerp` between last two 30Hz snapshots (auto-snapping on `> 180px` teleports/wraps and flushing on `timelineEpoch` changes), client particle pool, and decaying camera shake.
- **Input Hygiene:** Focusing the prompt drawer, window blur, or socket disconnect immediately sends a neutral zeroed `player:input` frame so avatars never get stuck running.
- **Secret Prompt Drawer:** Compact bottom overlay with 240-char counter + optional `SpeechRecognition` / `webkitSpeechRecognition` mic button (gracefully hidden if unsupported). In *Chaos Code* mode, any non-empty draft auto-submits when the 25s wave timer hits `0`.
- **Collapsible Mod Stack Sidebar:** Renders every text field via `textContent`; shows spoiler pills (`#4 · Sean · [Secret — Reveal]`), per-layer Toggle / Retry / Remove controls, plus **Undo**, **Reset Round**, **Export Monster**, **Import Monster**, and **Mute SFX**.
- **Web Audio Procedural Synth:** Unlocked on first click/keypress; routed through a master **`DynamicsCompressorNode` limiter**; 10 presets (`boing`, `laser`, `explosion`, `chime`, `powerup`, `bump`, `drop`, `glitch`, `alarm`, `tick`) + strictly clamped custom specs (`gain <= 0.25`, `duration <= 1.5s`, `30 <= freq <= 6000`).

## 14. Verification & Testing Strategy (Vitest + `agent-browser`)

1. **Unit Tests (Vitest):**
   - `shared`: schema caps, prompt validation, draw-op bounds, seed initializers.
   - `server/physics`: movement, horizontal-only platformer drag + coyote-time jumping, bounce/hazard surfaces, player bumps, entity TTLs, respawn/invuln timers, and events across all 3 seeds.
   - `server/compiler`: pre- and post-`esbuild` scope-aware `acorn` AST guards reject Unicode-escaped globals (`win\u0064ow`), `constructor`/`__proto__` access, mutable top-level `let`, `async` hooks, literal `player.name`/`player.id` targeting (allowing `entity.ownerId === player.id` and ordinary locals like `const top = y - r`); dynamic virtual entries compile update-only, render-only, and empty layers cleanly; `clientCode` strips `meta`, server hooks, and comments; CJS `serverCode` compiles cleanly without tripping `.prototype` checks.
   - `server/sandbox`: QuickJS-WASM blocks `api.spawn['constr'+'uctor']('return process')()` escape, enforces 32 MB memory limit against allocation bombs, interrupts `while(true)`, strips `"__proto__"` keys, and discards direct writes to protected shell fields (`p.score = 1e9`, `p.hp = 0`) + `NaN` poisoning.
   - `server/preflight`: valid layer passes (including `renderBg`/`render` via `CtxRecorder` <= 1,000 ops on `renderTestCode`); syntax error, runtime throw, `api.spawn()` cap overflow (`>150`), aligned baseline-diff idle kill / `>25` idle damage / `>3` idle score (with timed existing hazard & prior gravity modifier proving no false blame!), wire-packet `>32 KB` overflow, render op overflow, and infinite loop (`<500ms`) all fail; auto-repair recovers on retry #2; Chaos Code wave stacking (`A` spawns resource -> `B` mutates & fails -> `C` sees intact `A`, uncontaminated); 30-layer stack benchmark verifies total tick `<20ms`.
   - `server/fairness`: nonce-delimited `<player_prompt>` escaping (`</player_prompt>` breakout neutralized); pre-screen catches overrides; player names/IDs verified absent from LLM prompts; comment stripping on prior layer source; `cli` adapter verifies `shell: false`, `stdin` prompt, and tool/rules/context lockdown flags.
   - `server/watchdog`: older Layer 2 action-triggered infinite loop beneath healthy Layer 4 quarantines **Layer 2** via SAB `ACTIVE_LAYER_IDX` and restores cleanly; stalled second `setup()` during `sim:stage_batch` aborts uncommitted staging without corrupting live stack; respawn cap falls back to seed on repeated failure.
   - `server/mock`: all 10 `MockGenerator` layers pass Gate 1 + Gate 2 cleanly.
2. **Integration Tests (Vitest + real WS server):**
   - **Exquisite Corpse:** join -> Secret Drop (`revealed: false`, masked `title`, stripped `clientCode`) -> lockstep swap -> toggle off/on (`cleanup` + `setup` without duplication) -> reveal -> Undo during 15s reconnect grace & across join/leave roster change (resending restored bundles) -> Reset Round (no entity duplication) -> Export/Import `.patchwork.json` across two existing clients (including near-limit worst-case escaped 30-layer round-trip; valid succeeds, broadcasts bundles/manifest/settings/keyframe & clears Undo; Import then Undo is a no-op; failed import mid-cook leaves live room and active cooking turn untouched; 30-layer full stack including disabled entries triggers `cap_reached`).
   - **Chaos Code:** simultaneous wave -> parallel compile + sequential stacking -> atomic wave drop via `layer:manifest` -> Undo removes entire K-layer wave atomically -> all-fizzled wave returns cleanly to `wave_plotting`; partial-survivor commit at 60s deadline.
   - **State-machine & resilience:** Skip before `committing` discards late result; Skip after `committing` dispatch is rejected until ack; second live `setup()` failing at capacity aborts batch cleanly (`sim:batch_failed`); solo player refresh/reconnect at 4s pauses & resumes cleanly without triggering SAB stall watchdog (mutation, score & Undo intact); slow/paused socket (`bufferedAmount > 64 KB`) with >32 KB accumulated `layerStates` recovers via reliable `world:keyframe` & missed static updates; reconnect with `reconnectToken` at 4s preserves host & at 12s (post-10s migration) preserves seat/score without stealing `hostId`; same-name players don't collide; empty room pauses & expires after 60s; cross-origin WS upgrade rejected; `NaN` input rejected.
   - **Client swap & render hang:** reversed async import completion, retry version override, removal mid-load, synchronous hang during module import terminated by external iframe supervisor `1.5s` deadline, and hung middle renderer attributed via `layer_start` marker & terminated cleanly by Render Worker watchdog while shell stays responsive.
3. **Browser E2E Smoke Test (`agent-browser`):**
   - Launch server (`CHAOS_PROVIDER=mock`) + Vite client, open two browser tabs in the same room, stamp `window.__noReloadToken`, run both a Secret Drop turn and a Chaos Code wave, verify `window.__noReloadToken` persists (zero reload), canvas mutates via null-origin sandboxed renderer, Secret Drop -> Reveal UI updates cleanly, refresh tab reclaims player via `reconnectToken`, and zero console/page errors occur.
