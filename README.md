# Patchwork

**Play. Mutate. Play again.**

Patchwork is a real-time multiplayer browser party game built for friends on a voice call. Everyone starts in the same live 2D arena and takes turns (or piles in all at once) prompting an AI agent to hot-swap new stackable game rules, hazards, physics twists, visuals, and sound effects straight into the running match — with **zero page reloads**.

---

## How It Works

1. **Pick a starting seed** — **Arena** (top-down bumper brawl), **Platformer** (gravity + platforms), or **Toybox** (open sandbox).
2. **Choose a prompt mode:**
   - **Exquisite Corpse** — Round-robin turns. One spotlight player secretly types a short rule mutation while everyone else keeps playing.
   - **Chaos Code** — Everyone submits prompts simultaneously; every surviving layer compiles in parallel and drops atomically in one wave.
3. **Secret Drop (default) or Open Drop:**
   - In **Secret Drop**, new mutations go live immediately with their title and prompt masked (`???`) so players have to discover what just changed by playing before hitting **Reveal** (or **Reveal Wave**).
   - In **Open Drop**, the mutation title, summary, and author show up immediately on drop.
4. **Stack, remix, and save:**
   - Up to **30 layers** can stack in a room. Hosts can toggle layers on/off, retry or remove broken layers, **Undo** the last mutation/wave, **Reset Round**, or **Export / Import** a full match as a `.patchwork.json` snapshot.

---

## Quick Start

**Requirements:** Node.js 20+ and npm.

```bash
git clone https://github.com/seanperkins/patchwork.git
cd patchwork
npm install
npm run build
npm start
```

Open `http://127.0.0.1:3000` in two or more browser tabs to try it immediately.

By default (`CHAOS_PROVIDER=mock`), Patchwork runs with **10 built-in playable mutations** (*Floor is Lava*, *Laser Sharks*, *Body Swap Every 8s*, *Inflate When Idle*, *Invert Controls Pulse*, *Black Hole Center*, *Crown Tag*, *Low-Grav Super Bouncers*, *Rainbow Trail Bombs*, and *Tiny/Giant Size Shift*) so you can play and test the entire loop without configuring an LLM.

### Controls

- **Move:** `WASD` or Arrow keys
- **Jump:** `Space`
- **Action / Dash:** `X`
- **Invite friends:** Click **Copy Link** in the top bar (embeds the room code in the URL)

---

## Connecting an LLM

Patchwork supports four server-side generator providers via `CHAOS_PROVIDER`:

| Provider | Use case |
| --- | --- |
| `mock` *(default)* | Built-in 10-layer deck for instant local play and testing |
| `local` | Local OpenAI-compatible LLM server (Ollama, LM Studio, mlx-serve, llama.cpp, vLLM) |
| `api` | Cloud LLM APIs (Anthropic, Gemini, OpenAI) or OpenAI-compatible proxies |
| `cli` | Locked-down local agent CLI (`omp` or `claude`) |

### 1. Local LLM Server (`CHAOS_PROVIDER=local`)

Connect the Patchwork server to any OpenAI-compatible server exposing `/v1/chat/completions`. Loopback URLs (`127.0.0.1`, `localhost`, `[::1]`) do not require an API key, default to a 45-second per-attempt timeout, and run a startup reachability check (`GET <base>/models`) before binding so misconfigured servers fail fast.

**Ollama** (defaults to `http://127.0.0.1:11434/v1`):
```bash
CHAOS_PROVIDER=local CHAOS_MODEL=qwen2.5-coder:14b npm start
```

**LM Studio** (`http://127.0.0.1:1234/v1`):
```bash
CHAOS_PROVIDER=local \
  CHAOS_API_BASE_URL=http://127.0.0.1:1234/v1 \
  CHAOS_MODEL=qwen2.5-coder-14b-instruct \
  npm start
```

**mlx-serve / llama.cpp / vLLM** (custom port + optional timeout up to 60s):
```bash
CHAOS_PROVIDER=local \
  CHAOS_API_BASE_URL=http://127.0.0.1:8080/v1 \
  CHAOS_MODEL=your-model-id \
  CHAOS_API_TIMEOUT_MS=55000 \
  npm start
```

If your local server lives on another machine on your LAN (`https://...` or a non-loopback IP), supply `OPENAI_API_KEY` (or `CHAOS_API_KEY`), or opt in explicitly with `CHAOS_API_ALLOW_NO_KEY=1`.

### 2. Cloud API (`CHAOS_PROVIDER=api`)

**Anthropic** (default API provider):
```bash
CHAOS_PROVIDER=api \
  CHAOS_API_PROVIDER=anthropic \
  ANTHROPIC_API_KEY=sk-ant-... \
  CHAOS_MODEL=claude-sonnet-5-5 \
  npm start
```

**Google Gemini:**
```bash
CHAOS_PROVIDER=api \
  CHAOS_API_PROVIDER=gemini \
  GEMINI_API_KEY=... \
  CHAOS_MODEL=gemini-2.5-flash \
  npm start
```

**OpenAI** (or an OpenAI-compatible proxy via `CHAOS_API_BASE_URL`):
```bash
CHAOS_PROVIDER=api \
  CHAOS_API_PROVIDER=openai \
  OPENAI_API_KEY=sk-... \
  CHAOS_MODEL=gpt-4.1-mini \
  npm start
```

### 3. Locked-Down Local CLI (`CHAOS_PROVIDER=cli`)

Runs `omp` or `claude` in a stripped environment with tools, MCP servers, skills, rules, and sessions disabled (`shell: false`, empty temporary working directory, prompt delivered over `stdin` only). Verified via `--help` probe before the server starts.

```bash
# Using omp
CHAOS_PROVIDER=cli CHAOS_CLI_PRESET=omp CHAOS_MODEL=gpt-5.2 npm start

# Using claude
CHAOS_PROVIDER=cli CHAOS_CLI_PRESET=claude CHAOS_MODEL=sonnet npm start
```

> By default, `cli` mode refuses to bind a non-loopback `CHAOS_HOST` so remote callers cannot drive your local CLI subscription. Pass `CHAOS_ALLOW_REMOTE_CLI=1` only if you intentionally expose it behind trusted access control.

---

## Hosting with Friends

Patchwork binds `127.0.0.1:3000` by default and validates WebSocket `Origin` headers (loopback origins are always allowed).

To host over a LAN or reverse proxy / tunnel (e.g. Tailscale Funnel, ngrok, Caddy, Cloudflare Tunnel):

```bash
CHAOS_HOST=0.0.0.0 \
  PORT=3000 \
  CHAOS_ALLOWED_ORIGINS=https://patchwork.example.com \
  CHAOS_PROVIDER=local \
  CHAOS_MODEL=qwen2.5-coder:14b \
  npm start
```

The server serves the built client bundle from `packages/client/dist`, WebSockets on `/ws` (and `/`), and a health endpoint at `GET /healthz` returning `{ "ok": true, "rooms": <n>, "provider": "<name>" }`.

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket listen port |
| `CHAOS_HOST` | `127.0.0.1` | Bind address (blank values fall back to `127.0.0.1`) |
| `CHAOS_ALLOWED_ORIGINS` | *(loopback only)* | Comma-separated extra allowed WebSocket `Origin` values |
| `CHAOS_PROVIDER` | `mock` | Generator backend: `mock`, `local`, `api`, or `cli` |
| `CHAOS_MODEL` | *(per provider)* | Model identifier (`^[a-zA-Z0-9._:/-]+$`); required for `local` and `cli` |
| `CHAOS_API_PROVIDER` | `anthropic` | Cloud API provider when `CHAOS_PROVIDER=api`: `anthropic`, `gemini`, `openai` |
| `CHAOS_API_BASE_URL` | `http://127.0.0.1:11434/v1` *(in `local`)* | Custom OpenAI-compatible base URL (`http://` or `https://`, no credentials/query/fragment) |
| `CHAOS_LOCAL_URL` | — | Alias for `CHAOS_API_BASE_URL` when `CHAOS_PROVIDER=local` |
| `CHAOS_API_ALLOW_NO_KEY` | `0` | Set to `1` to allow keyless requests to a non-loopback `CHAOS_API_BASE_URL` |
| `CHAOS_API_TIMEOUT_MS` | `20000` (`45000` for `local`/custom) | Per-attempt HTTP timeout in ms, clamped to `[5000, 60000]` |
| `ANTHROPIC_API_KEY` | — | API key for `CHAOS_API_PROVIDER=anthropic` |
| `GEMINI_API_KEY` | — | API key for `CHAOS_API_PROVIDER=gemini` |
| `OPENAI_API_KEY` | — | API key for `CHAOS_API_PROVIDER=openai` (optional bearer token in `local` mode) |
| `CHAOS_API_KEY` | — | Fallback optional bearer token in `local` mode |
| `CHAOS_CLI_PRESET` | — | CLI preset when `CHAOS_PROVIDER=cli`: `omp` or `claude` |
| `CHAOS_ALLOW_REMOTE_CLI` | `0` | Set to `1` to allow `CHAOS_PROVIDER=cli` on a non-loopback `CHAOS_HOST` |

---

## Architecture & Safety

Player prompts produce executable JavaScript layers that run on both server and client, so Patchwork enforces defense-in-depth across every stage:

- **Fairness & prompt-injection guard:** Prompts are pre-screened for prompt-injection, meta-override, and instant-win patterns before reaching the LLM. User prompts and prior layer context are wrapped in per-call 64-bit hex nonce delimiters, player names/IDs are never sent to the model, and the system prompt instructs the model to refuse unfair rules (`// REJECTED: <reason>`).
- **Two-pass AST compiler & dual bundler:** Generated ESM modules are validated with `acorn` (scope-aware global allowlist, forbidden syntax/property checks, export validation) and split by `esbuild` into separate server simulation and client render bundles.
- **Per-layer QuickJS WASM sandboxes:** Each active layer runs inside its own `quickjs-emscripten` WASM runtime on a dedicated 30Hz simulation worker (`8 MB` per-layer memory cap, `32 MB` aggregate room cap, recursively frozen world views). A `SharedArrayBuffer` watchdog identifies and quarantines any stalling layer without taking down the match.
- **Pre-flight pool:** Candidate layers (and entire Chaos Code waves) are smoke-tested in isolated pre-flight workers before dropping into the live match; failing syntax or runtime checks trigger a bounded repair pass or gracefully fizzle the turn.
- **Null-origin client render sandbox:** Client `renderBg` / `render` hooks execute inside a null-origin `<iframe sandbox="allow-scripts">` hosting a classic Blob Web Worker (`CtxRecorder`) that records validated Canvas 2D draw commands (`<= 1000` ops/layer/frame) with a 250ms render watchdog and quorum-based client error quarantine.
- **Seamless reconnects & audio:** Clients render at 60fps via snapshot interpolation, synthesize procedural Web Audio SFX behind a `DynamicsCompressorNode`, and recover mid-match page refreshes cleanly via `reconnectToken`.

---

## Project Structure

```text
packages/
  shared/   # Protocol types, wire codecs, constants/CAPS, input & prototype sanitizers
  server/   # Turn 0 seeds + 30Hz physics, AST compiler/bundler, generators, QuickJS
            # sandbox, pre-flight pool, SimHost/SimWorker, RoomManager, HTTP/WS server
  client/   # Lobby, Secret Prompt drawer, Mod Stack UI, 60fps Canvas shell,
            # null-origin iframe/worker render sandbox, Web Audio synth, WS client
scripts/
  e2e-browser.mjs  # Multi-tab zero-reload browser E2E verification script
docs/
  superpowers/     # Architecture spec and v1 implementation plan
```

---

## Development & Testing

```bash
# Typecheck all workspaces
npm run typecheck

# Build shared, server, and client bundles
npm run build

# Run all unit and integration tests (shared, server, client)
npm test

# Run the multi-tab browser E2E suite (requires built client + agent-browser)
node scripts/e2e-browser.mjs
```

---

## Design Docs

- Architecture specification: [`docs/superpowers/specs/2026-12-20-patchwork-design.md`](docs/superpowers/specs/2026-12-20-patchwork-design.md)
- v1 implementation plan: [`docs/superpowers/plans/2026-12-21-patchwork-v1.md`](docs/superpowers/plans/2026-12-21-patchwork-v1.md)
