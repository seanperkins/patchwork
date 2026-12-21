---
schemaVersion: 1
slug: patchwork
title: "Patchwork"
tagline: "Multiplayer browser party game where players prompt an AI to mutate the rules live."
why: "I wanted a party game where friends on a call can secretly inject absurd mechanics—laser sharks, rising lava, gravity wells, inverted controls—into a running match and watch up to 30 stacked rules collide in real time without ever reloading the browser or crashing the server."
kind: game
tags: ["multiplayer", "party", "ai", "sandbox", "canvas"]
launched: 2026-12-20
links:
  repo: https://github.com/seanperkins/patchwork
cover: ./cover.jpg
coverAlt: "Patchwork arcade key art: Play. Mutate. Play again. Neon sphere characters leaping across glowing platforms surrounded by laser sharks, rainbow bombs, rising lava, and a central black hole."
screenshots:
  - src: ./shots/lobby.jpg
    alt: "Patchwork zero-account lobby showing room creation, 4-letter join code, starter arena selector, Exquisite Corpse vs Chaos Code mode controls, and an isometric preview arena."
    device: desktop
  - src: ./shots/modes.jpg
    alt: "Comparison of Exquisite Corpse round-robin secret drops and Chaos Code simultaneous room-wide prompt waves."
    device: desktop
  - src: ./shots/arenas.jpg
    alt: "Three Turn 0 starter arenas: Top-Down Arena, Side-View Platformer, and Physics Toybox."
    device: desktop
  - src: ./shots/mutations.jpg
    alt: "Deck of the 10 built-in playable mock mutations including Floor is Lava, Laser Sharks, Body Swap, Black Hole Center, Crown Tag, and Rainbow Trail Bombs."
    device: desktop
  - src: ./shots/sandbox.jpg
    alt: "Architecture visual of Patchwork's QuickJS-WASM 32MB containment cage and quarantine chute protecting the authoritative 30Hz Immortal Shell."
    device: desktop
videos:
  - src: ./media/gameplay.mp4
    title: "Four players in one room with Laser Sharks, Black Hole Center, Rainbow Trail Bombs, and Floor is Lava stacked live with zero page reloads."
    poster: ./media/gameplay-poster.png
    loop: true
palette:
  source: "packages/client/src/styles.css (midnight arcade ground #0b0e17, panel #141a2a, and acid lime #d8fa82, plus light counterpart)"
  light:
    ground: "#f4f6fc"
    surface: "#ffffff"
    ink: "#101524"
    muted: "#495470"
    rule: "#ced5e6"
    accent: "#3d6b00"
  dark:
    ground: "#0b0e17"
    surface: "#141a2a"
    ink: "#f3f4ff"
    muted: "#a9b4ce"
    rule: "#2d354c"
    accent: "#d8fa82"
facts:
  platform: ["web", "Node.js"]
  tech: ["TypeScript", "QuickJS-WASM", "WebSockets", "Canvas 2D", "Web Audio"]
  builtWith: "TypeScript, QuickJS-WASM, Vite, and Node 24"
---

- Supports **Exquisite Corpse** (round-robin secret prompts with timed reveal beats) and **Chaos Code** (simultaneous room-wide prompts compiled in parallel and detonated as one atomic wave) across three Turn 0 starter arenas (*Top-Down Arena*, *Side-View Platformer*, and *Physics Toybox*).
- Guards every AI-generated JavaScript mutation through a 3-gate pre-flight pipeline—AST security checks, a 65-tick QuickJS-WASM idle-fairness simulation, and up to two silent auto-repairs—before hot-swapping into an authoritative 30Hz server tick loop with zero page reloads.
- Isolates server simulation inside QuickJS-WASM with a `SharedArrayBuffer` watchdog that quarantines stalled or throwing layers automatically, while client rendering runs inside a null-origin sandboxed iframe Render Worker emitting capped Canvas 2D draw ops and procedural Web Audio SFX.
- Ships playable out of the box with a zero-key `mock` provider (10 keyword-matched mutations), plus pluggable backends for Anthropic/Gemini/OpenAI APIs, local OpenAI-compatible servers (Ollama, LM Studio, `mlx-serve`), and locked-down CLI runners.
- Lets hosts toggle, atomically undo, or export/import 30-layer cursed matches as portable `.patchwork.json` files.
