<div align="center">

<img src="docs/readme-assets/hero-poster.jpg" alt="PATCHWORK - Play. Mutate. Play again." width="100%" />

<br />

<img src="docs/readme-assets/marquee-ticker.svg" alt="Patchwork live vitals ticker" width="100%" />

<br />
<br />

[![Node 24+](https://img.shields.io/badge/Node-24%2B-d8fa82?style=for-the-badge&logo=nodedotjs&logoColor=0b0e17&labelColor=141a2a)](#play-in-30-seconds)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2bd9ff?style=for-the-badge&logo=typescript&logoColor=0b0e17&labelColor=141a2a)](#monorepo-layout)
[![QuickJS-WASM](https://img.shields.io/badge/Sandbox-QuickJS--WASM%2032MB-ff5a00?style=for-the-badge&logo=webassembly&logoColor=0b0e17&labelColor=141a2a)](#how-it-doesnt-explode)
[![Tick Rate](https://img.shields.io/badge/Sim-30Hz%20Authoritative-77f2cc?style=for-the-badge&labelColor=141a2a)](#30hz-3-phase-tick-engine)
[![Zero Reloads](https://img.shields.io/badge/Hot--Swap-0%20Page%20Reloads-c1adff?style=for-the-badge&labelColor=141a2a)](#live-in-action)
[![Providers](https://img.shields.io/badge/LLM-Mock%20%7C%20API%20%7C%20Local%20%7C%20CLI-ff6bc1?style=for-the-badge&labelColor=141a2a)](#plug-in-any-brain)

<h3>A real-time multiplayer browser party game where friends secretly prompt an AI to rewrite the rules mid-match - without ever reloading the page.</h3>

<p>
  <a href="#live-in-action"><b>Live Demo</b></a> ·
  <a href="#play-in-30-seconds"><b>Quick Start</b></a> ·
  <a href="#two-ways-to-ruin-your-friends-night"><b>Game Modes</b></a> ·
  <a href="#pick-your-turn-0-arena"><b>Starter Arenas</b></a> ·
  <a href="#the-10-built-in-mock-mutations"><b>10 Built-in Mods</b></a> ·
  <a href="#how-it-doesnt-explode"><b>Architecture</b></a> ·
  <a href="#plug-in-any-brain"><b>LLM Providers</b></a> ·
  <a href="#under-the-hood"><b>Spec &amp; Caps</b></a>
</p>

</div>

---

Join a 4-letter room link with friends on a voice call, start fighting in a starter arena, and secretly submit a 240-character prompt. Patchwork compiles your prompt into a live, stackable JS mutation, runs it through AST guards and a 65-tick QuickJS-WASM pre-flight simulation, and hot-swaps it straight into every player's browser at the next animation frame. No accounts, no database, no page reloads, and up to 30 stacked rules running on top of each other at once.

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="live-in-action"></a>

## Live in Action (Real Capture, 0 Page Reloads)

Four players in one room. One Chaos Code wave drops **Laser Sharks**, **Black Hole Center**, **Rainbow Trail Bombs**, and **Floor is Lava** simultaneously - live on the host `<canvas>`, zero reloads, zero desyncs:

<div align="center">
  <img src="docs/readme-assets/live-gameplay.gif" alt="Live Patchwork gameplay with Laser Sharks, Black Hole Center, Rainbow Trail Bombs, and Floor is Lava stacked simultaneously" width="96%" />
  <br />
  <sub><b>Actual browser capture</b> running on the built-in <code>mock</code> provider (no API key): 4 players, 4 stacked mutations, sandboxed Canvas 2D draw ops, procedural Web Audio SFX, and instant Mod Stack toggles/undo.</sub>
</div>

<br />

<details>
<summary><b>Peek at the Zero-Account Instant Lobby UI</b></summary>
<br />
<div align="center">
  <img src="docs/readme-assets/live-lobby.jpg" alt="Patchwork lobby UI" width="88%" />
</div>
</details>

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="play-in-30-seconds"></a>

## Play in 30 Seconds

Requires **Node 24+**. Runs out of the box with the built-in `mock` provider (10 playable mutations, zero API keys needed):

```bash
npm ci
npm run build
npm start
```

Open **`http://127.0.0.1:3000`** in two browser tabs, pick an alias, click **Create Room**, paste the 4-letter code (or invite link) into the second tab, and hit **Start Match**.

<table>
  <tr>
    <th align="left">What you want</th>
    <th align="left">Command</th>
  </tr>
  <tr>
    <td><b>Play locally (built SPA + WS on :3000)</b></td>
    <td><code>npm run build &amp;&amp; npm start</code></td>
  </tr>
  <tr>
    <td><b>Host on LAN for friends</b></td>
    <td><code>CHAOS_HOST=0.0.0.0 CHAOS_ALLOWED_ORIGINS=http://YOUR_IP:3000 npm start</code></td>
  </tr>
  <tr>
    <td><b>Client HMR dev mode</b></td>
    <td><code>PORT=3001 npm start</code> + <code>npx --workspace packages/client vite</code></td>
  </tr>
  <tr>
    <td><b>Run unit &amp; integration tests</b></td>
    <td><code>npm test</code></td>
  </tr>
  <tr>
    <td><b>Typecheck all 3 workspaces</b></td>
    <td><code>npm run typecheck</code></td>
  </tr>
  <tr>
    <td><b>Health check endpoint</b></td>
    <td><code>GET http://127.0.0.1:3000/healthz</code></td>
  </tr>
</table>

> **Controls:** `WASD` / Arrow keys to move · `Space` to jump or dash · `Click` / `X` / `E` to trigger `player_action` · Optional mic button uses browser `SpeechRecognition` for hands-free voice prompts.

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="two-ways-to-ruin-your-friends-night"></a>

## Two Ways to Ruin Your Friends' Night

<div align="center">
  <img src="docs/readme-assets/modes-versus.jpg" alt="Exquisite Corpse vs Chaos Code modes" width="100%" />
</div>

<br />

<table>
  <thead>
    <tr>
      <th width="20%">Mechanic</th>
      <th width="40%">Exquisite Corpse (<code>exquisite_corpse</code>)</th>
      <th width="40%">Chaos Code (<code>chaos_code</code>)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><b>Turn flow</b></td>
      <td>Round-robin spotlight. One player plots secretly (45s timer) while everyone else keeps fighting.</td>
      <td>Simultaneous 25s secret prompt window for the whole room. Everyone plots at once.</td>
    </tr>
    <tr>
      <td><b>How it drops</b></td>
      <td>Single mutation drops live. In <b>Secret Drop</b> mode, the title and prompt stay masked as <i>"Secret Mutation"</i> for 20s while everyone figures out what just changed.</td>
      <td>All submitted prompts compile in parallel, pre-flight stack sequentially in frozen order, and detonate into the arena as one atomic wave.</td>
    </tr>
    <tr>
      <td><b>Reveal beat</b></td>
      <td>Auto-reveals after 20s Secret / 10s Open, or immediately when the author/host hits <b>Reveal</b>.</td>
      <td>Auto-reveals the whole wave after 25s, or immediately when the host hits <b>Reveal Wave</b>.</td>
    </tr>
    <tr>
      <td><b>Atomic Undo</b></td>
      <td>Pops the exact single turn from the 10-checkpoint ring buffer (restores world, physics mods, and scores without re-running <code>setup()</code>).</td>
      <td>Pops the entire K-layer Chaos Wave in one click.</td>
    </tr>
    <tr>
      <td><b>Portable Monsters</b></td>
      <td colspan="2">Export any cursed 30-layer match to a portable <b><code>.patchwork.json</code></b> (<code>schemaVersion: 1</code>, up to 1 MB) and import it into another room. Imports re-verify every layer through Gate 1 + Gate 2 in isolation before touching the live match.</td>
    </tr>
  </tbody>
</table>

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="pick-your-turn-0-arena"></a>

## Pick Your Turn 0 Arena

All three starter seeds run on the same authoritative 30Hz physics engine - layers can override gravity, drag, background, bounds, player speed, and player size reversibly via `layerMods`:

<div align="center">
  <img src="docs/readme-assets/seeds-triptych.jpg" alt="Top-Down Arena, Side-View Platformer, and Physics Toybox" width="100%" />
</div>

<br />

| Seed | `gravity` | `drag` (per 30Hz tick) | `bounds` | Starter Geometry & Feel |
|---|---:|---:|---|---|
| **Top-Down Arena** (`arena`) | `0 px/s^2` | `0.86` (X & Y) | `clamp` | 4 corner bounce bumper pillars. 8-way movement, Space/Click dash (`0.6s` cooldown), player-player knockback bumps. |
| **Side-View Platformer** (`platformer`) | `1100 px/s^2` | `0.88` (X only) | `clamp` | Solid floor, 4 staggered platforms, 1 central spring bounce pad. Jump with `3`-tick (`100ms`) coyote time; max fall `900 px/s`. |
| **Physics Toybox** (`toybox`) | `420 px/s^2` | `0.99` (X only) | `bounce` | Bouncy perimeter walls + 10 solid starter crates and balls you can punt across the room with dash/click impulses. |

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="the-10-built-in-mock-mutations"></a>

## The 10 Built-in Mock Mutations

No API key? `CHAOS_PROVIDER=mock` ships with **10 full playable layers** (matched by keyword in your prompt or cycled sequentially). Type `"instant win"` to test the fairness guard, or `"broken syntax"` to watch Gate 3 auto-repair recover in real time:

<div align="center">
  <img src="docs/readme-assets/mutations-deck.jpg" alt="10 Built-in Patchwork Mock Mutations" width="100%" />
</div>

<br />

| # | Mutation | Prompt Keywords | What It Does |
|---:|---|---|---|
| **1** | **Floor is Lava** | `lava`, `magma`, `volcano`, `fire` | 2s flashing alarm, then molten hazard rises 30% up the arena every 10s (`20 DPS`). Get high or get cooked. |
| **2** | **Laser Sharks** | `shark`, `laser`, `beam`, `fish` | Three neon sharks patrol horizontal lanes and blast anyone crossing their line of fire. |
| **3** | **Body Swap Every 8s** | `swap`, `teleport`, `switch places` | Every 8 seconds every player instantaneously trades coordinates with someone else. |
| **4** | **Inflate When Idle** | `inflate`, `balloon`, `idle`, `pop` | Stand still for 2s and your avatar swells up until it detonates with a radial knockback shockwave. |
| **5** | **Invert Controls Pulse** | `invert`, `reverse`, `flip`, `control` | Hooks `beforeMove()` every 10s to flip your inputs backwards for 4 seconds. |
| **6** | **Black Hole Center** | `black hole`, `vortex`, `gravity well` | Pulsing singularity in the middle of the arena drags players and entities inward before flinging them out. |
| **7** | **Crown Tag** | `crown`, `king`, `tag`, `hill` | Grab the floating golden crown to rack up points; bump the holder to steal it right off their head. |
| **8** | **Low-Grav Super Bouncers** | `low grav`, `moon`, `bounce`, `space` | Cuts gravity via reversible `setArenaMod()`, switches walls to `bounce`, and spawns boost orbs. |
| **9** | **Rainbow Trail Bombs** | `rainbow`, `bomb`, `mine`, `trail` | Every dash drops a glowing rainbow mine that detonates two seconds later in a particle shockwave. |
| **10** | **Tiny/Giant Size Shift** | `tiny`, `giant`, `size`, `shrink`, `grow` | Orange pills make you huge and heavy; blue pills make you tiny and blazing fast via `setPlayerMod()`. |

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="how-it-doesnt-explode"></a>

## How It Doesn't Explode

Executing untrusted LLM-generated JavaScript inside a live 30Hz multiplayer game sounds like a terrible idea - so Patchwork locks every mutation inside **two completely separate sandboxes**, guarded by an **Immortal Shell** that the AI is never allowed to edit:

<div align="center">
  <img src="docs/readme-assets/sandbox-containment.jpg" alt="Patchwork QuickJS-WASM 32MB Containment Cage and Quarantine Chute" width="100%" />
</div>

<br />

<div align="center">
  <img src="docs/readme-assets/arch-immortal-shell.svg" alt="Immortal Shell vs Sandboxed Turn Layers Architecture" width="100%" />
</div>

<br />

### The 3-Gate Pre-Flight Gauntlet

Nothing touches the live room until it survives all three gates (with up to 2 silent auto-repairs inside the 60s cooking deadline):

<div align="center">
  <img src="docs/readme-assets/pipeline-gauntlet.svg" alt="Patchwork 3-Gate Pre-Flight Pipeline" width="100%" />
</div>

<br />

<a id="30hz-3-phase-tick-engine"></a>

### 30Hz Authoritative 3-Phase Tick Engine

<div align="center">
  <img src="docs/readme-assets/tick-loop-radar.svg" alt="30Hz 3-Phase Server Tick Loop" width="100%" />
</div>

<br />

**Why grief prompts cannot break the room:**
- **Zero player names in LLM context** - the generator only sees `playerCount`, and `world.players` key order is shuffled on match start and round reset so prompts can't target a specific friend.
- **64-bit nonce prompt isolation** - player text, prior layer source, and repair errors are escaped and wrapped in per-request random nonce tags; obvious jailbreaks get an instant `turn:rejected` before calling the LLM.
- **Protected shell fields** - direct writes to `hp`, `score`, `alive`, `invulnTimer`, `world.arena`, or `world.entities` are silently discarded. Mutations can only change them via rate-capped `api.*` commands (`api.damage <= 50/hit, 80/sec`; `api.score +-10/sec`).
- **Aligned idle-fairness diff** - Gate 2 simulates 5 warm-up + 15 idle ticks *with* and *without* the candidate layer using identical PRNG seeds; any net idle death, `> 25` idle damage, or `> 3` idle score fails pre-flight automatically.
- **Zero-reload self-healing** - a `SharedArrayBuffer` (`Int32Array(4)`) watchdog tracks the exact executing layer index via `Atomics`. If a hook stalls `> 250ms`, throws, or emits `NaN`/`Infinity`, the shell quarantines that exact layer, purges its entities/surfaces/modifiers, and keeps the match moving.

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="plug-in-any-brain"></a>

## Plug In Any Brain (LLM Providers)

Switch backends with `CHAOS_PROVIDER=mock|api|local|cli` (defaults to `mock`):

<table>
  <thead>
    <tr>
      <th><code>CHAOS_PROVIDER</code></th>
      <th>Backend</th>
      <th>Example Launch Command</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>mock</code> <i>(default)</i></td>
      <td>10 built-in playable mutations</td>
      <td><code>npm start</code></td>
    </tr>
    <tr>
      <td><code>api</code></td>
      <td>Anthropic · Gemini · OpenAI</td>
      <td><code>CHAOS_PROVIDER=api CHAOS_API_PROVIDER=anthropic ANTHROPIC_API_KEY=... npm start</code></td>
    </tr>
    <tr>
      <td><code>local</code></td>
      <td>Ollama · LM Studio · mlx-serve · llama.cpp</td>
      <td><code>CHAOS_PROVIDER=local CHAOS_MODEL=qwen2.5-coder:14b npm start</code></td>
    </tr>
    <tr>
      <td><code>cli</code></td>
      <td>Locked-down <code>omp</code> or <code>claude</code> CLI</td>
      <td><code>CHAOS_PROVIDER=cli CHAOS_CLI_PRESET=claude CHAOS_MODEL=claude-sonnet-5-5 npm start</code></td>
    </tr>
  </tbody>
</table>

> **Local OpenAI-compatible servers** default to `http://127.0.0.1:11434/v1` (override with `CHAOS_API_BASE_URL` or `CHAOS_LOCAL_URL`), probe `/models` fail-closed at startup, and default to a `45s` attempt timeout.
>
> **CLI lockdown mode** spawns with `shell: false`, an empty temp `cwd`, a minimal env allowlist, prompt passed strictly over `stdin`, and hard-disabled tools/MCP/skills/hooks/sessions - and refuses non-loopback `CHAOS_HOST` unless `CHAOS_ALLOW_REMOTE_CLI=1` is explicitly set.

<details>
<summary><b>All Environment Variables</b></summary>

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP + WebSocket listen port |
| `CHAOS_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN/tunnel play) |
| `CHAOS_ALLOWED_ORIGINS` | loopback only | Comma-separated extra WebSocket `Origin` allowlist (CSWSH protection) |
| `CHAOS_PROVIDER` | `mock` | `mock`, `api`, `local`, or `cli` |
| `CHAOS_API_PROVIDER` | `anthropic` | `anthropic`, `gemini`, or `openai` (when `CHAOS_PROVIDER=api`) |
| `CHAOS_MODEL` | provider default | Model ID (`claude-sonnet-5-5`, `gemini-2.5-flash`, `gpt-4.1-mini`, or local/CLI model) |
| `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` | - | API key for the selected provider (`CHAOS_API_KEY` also accepted for `local`) |
| `CHAOS_API_BASE_URL` / `CHAOS_LOCAL_URL` | `http://127.0.0.1:11434/v1` | Custom OpenAI-compatible endpoint (`openai` or `local`) |
| `CHAOS_API_ALLOW_NO_KEY` | `0` | Set `1` to allow keyless requests to a non-loopback OpenAI-compatible endpoint |
| `CHAOS_API_TIMEOUT_MS` | `20000` / `45000` (local) | Per-attempt timeout clamped to `[5000, 60000]` ms |
| `CHAOS_CLI_PRESET` | - | `omp` or `claude` (when `CHAOS_PROVIDER=cli`) |
| `CHAOS_ALLOW_REMOTE_CLI` | `0` | Explicit opt-in required to run `cli` mode on a non-loopback `CHAOS_HOST` |

</details>

<div align="center">
  <img src="docs/readme-assets/divider-stitch.svg" alt="" width="100%" />
</div>

<a id="under-the-hood"></a>

## Under the Hood

<details>
<summary><b>Turn Layer Module Contract &amp; Shell <code>api.*</code> Surface</b></summary>

Every generated layer is a self-contained ES module (no external imports, no top-level mutable `let`/`var`, all hooks synchronous):

```js
export const meta = {
  title: "Floor is Lava",               // plain text, <= 60 chars
  summary: "Rising lava every 10s.",    // plain text, <= 160 chars
  tags: ["hazard", "timer"]
};

export function setup(world, api) {}
export function beforeMove(world, dt, inputs, api) {}
export function update(world, dt, inputs, api) {}
export function renderBg(ctx, world, local, api) {}
export function render(ctx, world, local, api) {}
export function cleanup(world, api) {}
```

- **Server `api`:** `state` (`<= 8 KB`), `spawn()`, `despawn()`, `addSurface()`, `removeSurface()`, `setArenaMod()`, `clearArenaMod()`, `setPlayerMod()`, `clearPlayerMod()`, `setHud()`, `clearHud()`, `emit()`, `sfx()`, `particles()`, `shake()`, `banner()`, `damage()`, `heal()`, `score()`, `playersInRadius()`, `random()`.
- **Client `renderBg`/`render`:** Runs on a read-only world snapshot + isolated `api.state` inside the null-origin Render Worker against virtual `ctx` (up to `1,000` draw ops/layer/frame) plus helpers `drawCircle`, `drawRoundedRect`, `drawText`, `drawAvatar`.
- **10 Built-in Procedural Web Audio SFX Presets:** `boing`, `laser`, `explosion`, `chime`, `powerup`, `bump`, `drop`, `glitch`, `alarm`, `tick` (plus custom oscillator specs clamped to `30-6000 Hz`, `0.02-1.5s`, `gain <= 0.25`).

</details>

<details>
<summary><b>Hard Guardrail Caps (<code>packages/shared/src/constants.ts</code>)</b></summary>

| Resource | Hard Cap | Enforcement |
|---|---:|---|
| Rooms per server | `32` | Rejects `room:create`; empty rooms pause immediately and expire after `60s` |
| Concurrent LLM calls | `4` | Process-wide semaphore across all rooms |
| `PreFlightWorker` pool | `2` | Bounded queue with per-job timeout |
| Players per room | `16` | Rejects `room:join` when full (`15s` reconnect hold) |
| Stored layers per room | `30` | Enters `cap_reached` until host removes/undoes a layer |
| Entities / Surfaces / HUD | `150` / `64` / `12` (`2`/layer) | Drops excess + sets `capExceeded` (fails Gate 2) |
| Serialized `world` / Layer `state` | `64 KB` / `8 KB` | Pre-flight rejects; runtime quarantines offender |
| Wire `world:tick` / `world:keyframe` | `32 KB` / `96 KB` | Quantized tuples + automatic keyframe on epoch jump or oversize delta |
| Layer source / Prompt length | `16 KB` / `240 chars` | Enforced at compiler & room entry |
| Virtual Canvas draw ops | `1,000` / layer / frame | Excess dropped; overflow flagged in pre-flight |
| WebSocket frame & `.patchwork.json` | `1 MB` | Enforced on `ws.WebSocketServer` and monster import |

</details>

<a id="monorepo-layout"></a>

<details>
<summary><b>Monorepo Layout</b></summary>

```text
packages/
  shared/     World schema, Turn 0 constants, wire codec, draw-op schema, WS protocol
  server/     HTTP + WS server, RoomManager, turn state machine, SimWorker + SAB watchdog,
              PreFlightPool, QuickJS-WASM runner, ASTGuard + esbuild LayerCompiler,
              pluggable LayerGenerator backends (mock / api / local / cli)
  client/     Vite SPA, Canvas 2D Immortal Shell, 60fps interpolator, null-origin
              sandboxed iframe + Render Worker, procedural Web Audio synth,
              particle/shake engine, Lobby / HUD / Mod Stack UI
scripts/
  e2e-browser.mjs   Multi-tab zero-reload browser E2E verification script
docs/
  superpowers/      Design spec and v1 implementation plan
```

</details>

<br />

<div align="center">
  <img src="docs/readme-assets/footer-arcade.svg" alt="Patchwork - Play. Mutate. Play again." width="100%" />
</div>
