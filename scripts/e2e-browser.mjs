#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPatchworkServer } from '../packages/server/dist/server.js';
import { MockGenerator } from '../packages/server/dist/generators/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const clientDist = path.join(repoRoot, 'packages/client/dist');

const runId = `pw-${Date.now().toString(36)}`;
const tabA = `${runId}-a`;
const tabB = `${runId}-b`;

function log(line) {
  process.stdout.write(`${line}\n`);
}

async function ab(session, args, timeoutMs = 20_000) {
  const { stdout, stderr } = await execFileAsync(
    'agent-browser',
    ['--session', session, ...args],
    {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function evalJson(session, jsExpr) {
  const wrapped = `JSON.stringify((() => { ${jsExpr} })())`;
  const { stdout } = await ab(session, ['eval', wrapped]);
  // agent-browser eval prints a JSON-encoded string when the JS returns a string
  let parsed = JSON.parse(stdout);
  if (typeof parsed === 'string') {
    parsed = JSON.parse(parsed);
  }
  return parsed;
}

async function waitUntil(label, fn, timeoutMs = 15_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
      lastVal = val;
      lastErr = undefined;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms (lastVal=${JSON.stringify(lastVal)}, lastErr=${lastErr?.message ?? 'none'})`,
  );
}

async function openAndReady(session, url) {
  await ab(session, ['open', url]);
  await waitUntil(`page DOM ready for ${session}`, () =>
    evalJson(session, 'return Boolean(document.querySelector("#lobby") && document.querySelector("#game"));'),
  );
  await attachErrorMonitor(session);
}

async function attachErrorMonitor(session) {
  await evalJson(
    session,
    `
    if (!window.__e2eErrorHooked) {
      window.__e2eErrorHooked = true;
      window.__e2eErrors = [];
      window.addEventListener('error', (e) => {
        window.__e2eErrors.push('pageerror: ' + (e.message || String(e.error || 'unknown')));
      });
      window.addEventListener('unhandledrejection', (e) => {
        window.__e2eErrors.push('rejection: ' + String(e.reason));
      });
      const origErr = console.error.bind(console);
      console.error = (...args) => {
        window.__e2eErrors.push('console.error: ' + args.map(String).join(' '));
        origErr(...args);
      };
    }
    return true;
    `,
  );
}

async function assertZeroErrors(session, label) {
  const pageErrors = await evalJson(session, 'return window.__e2eErrors || [];');
  assert.deepEqual(pageErrors, [], `[${label}] Unexpected page/console errors in ${session}`);
  const { stdout } = await ab(session, ['errors']);
  const filtered = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^no errors/i.test(l) && l !== '[]');
  assert.deepEqual(filtered, [], `[${label}] agent-browser reported errors in ${session}: ${stdout}`);
}

async function getCanvasChecksum(session) {
  return evalJson(
    session,
    `
    const canvas = document.querySelector('#arena');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const w = canvas.width;
    const h = canvas.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    let hash = 2166136261;
    let nonZero = 0;
    for (let i = 0; i < data.length; i += 16) {
      hash ^= data[i] | (data[i + 1] << 8) | (data[i + 2] << 16);
      hash = Math.imul(hash, 16777619) >>> 0;
      if (data[i] + data[i + 1] + data[i + 2] > 40) nonZero++;
    }
    return { hash, nonZero, w, h };
    `,
  );
}

async function main() {
  const srv = await createPatchworkServer({
    host: '127.0.0.1',
    port: 0,
    generator: new MockGenerator(),
    serveStaticDir: clientDist,
  });

  const baseUrl = `http://127.0.0.1:${srv.port}`;
  log(`[e2e] Patchwork server listening at ${baseUrl}`);

  try {
    log('[e2e] Scenario 1: Exquisite Corpse (Secret Drop, zero-reload, sandboxed canvas, reveal, refresh)');
    await openAndReady(tabA, baseUrl);

    // Create room in Tab A
    await evalJson(
      tabA,
      `
      const nameInput = document.querySelector('.room-form input[autocomplete="nickname"]');
      nameInput.value = 'Alice';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button.create-room').click();
      return true;
      `,
    );

    const roomCode = await waitUntil('Tab A room code', () =>
      evalJson(
        tabA,
        `
        const el = document.querySelector('.room-code');
        const txt = el ? el.textContent.trim() : '';
        return /^[A-Z]{4}$/.test(txt) ? txt : null;
        `,
      ),
    );
    log(`[e2e] Room created: ${roomCode}`);

    // Tab B joins via invite URL /?room=CODE
    await openAndReady(tabB, `${baseUrl}/?room=${roomCode}`);

    await evalJson(
      tabB,
      `
      const nameInput = document.querySelector('.room-form input[autocomplete="nickname"]');
      nameInput.value = 'Bob';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const joinBtn = Array.from(document.querySelectorAll('.join-row button')).find((b) => /Join Room/i.test(b.textContent || ''));
      joinBtn.click();
      return true;
      `,
    );

    await waitUntil('both tabs see 2 players in roster', async () => {
      const aCount = await evalJson(tabA, 'return document.querySelectorAll(".roster li").length;');
      const bCount = await evalJson(tabB, 'return document.querySelectorAll(".roster li").length;');
      return aCount === 2 && bCount === 2;
    });

    // Host starts match
    await evalJson(tabA, 'document.querySelector("button.start-match").click(); return true;');

    await waitUntil('both tabs enter game screen', async () => {
      const aLive = await evalJson(tabA, 'return !document.querySelector("#game").hidden;');
      const bLive = await evalJson(tabB, 'return !document.querySelector("#game").hidden;');
      return aLive && bLive;
    });

    // Stamp zero-reload tokens in BOTH tabs and verify null-origin sandboxed iframe
    await evalJson(tabA, 'window.__noReloadToken = "alive-123"; return true;');
    await evalJson(tabB, 'window.__noReloadToken = "alive-123"; return true;');

    const sandboxAttr = await evalJson(
      tabA,
      `
      const iframe = document.querySelector('iframe');
      return iframe ? iframe.getAttribute('sandbox') : null;
      `,
    );
    assert.equal(sandboxAttr, 'allow-scripts', 'Expected null-origin iframe sandbox="allow-scripts"');

    // Wait a couple ticks and record pre-drop canvas checksum
    await new Promise((r) => setTimeout(r, 300));
    const preDropCanvasA = await getCanvasChecksum(tabA);
    assert.ok(preDropCanvasA && preDropCanvasA.nonZero > 0, 'Canvas should be actively rendering Turn 0 arena');

    // Tab A submits Secret Drop prompt ("laser sharks" renders lanes + patrolling sharks immediately)
    await waitUntil('Tab A prompt input visible', () =>
      evalJson(
        tabA,
        `
        const form = document.querySelector('.prompt-drawer');
        return Boolean(form && !form.hidden);
        `,
      ),
    );
    await evalJson(
      tabA,
      `
      const ta = document.querySelector('#mutation-prompt');
      ta.value = 'laser sharks';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.prompt-drawer button[type="submit"], .prompt-drawer button.primary').click();
      return true;
      `,
    );

    // Wait for Secret Drop mutation to land in BOTH tabs
    await waitUntil('Secret Mutation appears in both tabs', async () => {
      const aPill = await evalJson(
        tabA,
        'return document.querySelector(".mutation .spoiler-pill")?.textContent?.trim() || null;',
      );
      const bPill = await evalJson(
        tabB,
        'return document.querySelector(".mutation .spoiler-pill")?.textContent?.trim() || null;',
      );
      return aPill === 'Secret Mutation' && bPill === 'Secret Mutation';
    });

    // Verify prompt text is NOT leaked in Tab B before reveal
    const bPromptBeforeReveal = await evalJson(
      tabB,
      'return document.querySelector(".mutation .layer-prompt")?.textContent || null;',
    );
    assert.equal(bPromptBeforeReveal, null, 'Secret Drop prompt must stay hidden before reveal');

    // Verify ZERO page reload in BOTH tabs
    assert.equal(await evalJson(tabA, 'return window.__noReloadToken;'), 'alive-123');
    assert.equal(await evalJson(tabB, 'return window.__noReloadToken;'), 'alive-123');

    // Verify null-origin sandboxed renderer mutated the live canvas pixels!
    const canvasMutated = await waitUntil(
      'canvas pixels mutate after sandboxed layer drop',
      async () => {
        const post = await getCanvasChecksum(tabA);
        return post && post.hash !== preDropCanvasA.hash ? post : null;
      },
      8000,
      200,
    );
    log(
      `[e2e] Canvas mutated live without reload (hash ${preDropCanvasA.hash} -> ${canvasMutated.hash})`,
    );

    // Click Reveal in Tab A and verify BOTH tabs reveal "Laser Sharks" + prompt
    await evalJson(
      tabA,
      'document.querySelector(".mutation button.reveal-action").click(); return true;',
    );

    await waitUntil('both tabs reveal Laser Sharks title and prompt', async () => {
      const aTitle = await evalJson(
        tabA,
        'return document.querySelector(".mutation .layer-title")?.textContent?.trim() || null;',
      );
      const bTitle = await evalJson(
        tabB,
        'return document.querySelector(".mutation .layer-title")?.textContent?.trim() || null;',
      );
      const bPrompt = await evalJson(
        tabB,
        'return document.querySelector(".mutation .layer-prompt")?.textContent?.trim() || null;',
      );
      return aTitle === 'Laser Sharks' && bTitle === 'Laser Sharks' && bPrompt === 'laser sharks';
    });

    // Still zero page reload!
    assert.equal(await evalJson(tabA, 'return window.__noReloadToken;'), 'alive-123');
    assert.equal(await evalJson(tabB, 'return window.__noReloadToken;'), 'alive-123');

    await assertZeroErrors(tabA, 'Scenario 1 Tab A');
    await assertZeroErrors(tabB, 'Scenario 1 Tab B');

    // Refresh Tab B and verify automatic reconnectToken recovery!
    const tokenBeforeReload = await evalJson(
      tabB,
      `return sessionStorage.getItem('patchwork:token:${roomCode}');`,
    );
    assert.match(tokenBeforeReload || '', /^[0-9a-f]{32}$/, 'Expected 128-bit hex reconnectToken in sessionStorage');

    await ab(tabB, ['reload']);
    await waitUntil('Tab B DOM ready after reload', () =>
      evalJson(tabB, 'return Boolean(document.querySelector("#connection") && document.querySelector("#game"));'),
    );
    await attachErrorMonitor(tabB);

    await waitUntil('Tab B auto-rejoins live match via reconnectToken', async () => {
      const state = await evalJson(
        tabB,
        `
        const conn = document.querySelector('#connection')?.dataset?.state;
        const gameVisible = !document.querySelector('#game')?.hidden;
        const title = document.querySelector('.mutation .layer-title')?.textContent?.trim() || null;
        return conn === 'online' && gameVisible && title === 'Laser Sharks';
        `,
      );
      return state;
    });

    // Verify room still has exactly 2 seats (Bob reclaimed his exact seat rather than creating a 3rd player!)
    const room = srv.roomManager.getRoom(roomCode);
    assert.ok(room, 'Room should still exist');
    assert.equal(
      room.getConnectedPlayerIds().length,
      2,
      'Tab B refresh must reclaim existing seat without duplicating players',
    );
    await assertZeroErrors(tabB, 'Scenario 1 Tab B post-refresh');
    log('[e2e] Scenario 1 PASSED (Secret Drop, zero reload, sandboxed canvas mutation, Reveal, reconnectToken refresh)');

    log('[e2e] Scenario 2: Chaos Code wave (simultaneous prompts, atomic drop, zero reload, reveal wave)');
    await openAndReady(tabA, baseUrl);

    // Select Chaos Code mode + Secret Drop reveal, create room
    await evalJson(
      tabA,
      `
      const selects = Array.from(document.querySelectorAll('.room-settings select'));
      // selects[0] = Arena, selects[1] = Mode, selects[2] = Reveal
      selects[1].value = 'chaos_code';
      selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      selects[2].value = 'secret';
      selects[2].dispatchEvent(new Event('change', { bubbles: true }));
      const nameInput = document.querySelector('.room-form input[autocomplete="nickname"]');
      nameInput.value = 'Alice';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button.create-room').click();
      return true;
      `,
    );

    const waveCode = await waitUntil('Tab A Chaos Code room code', () =>
      evalJson(
        tabA,
        `
        const el = document.querySelector('.room-code');
        const txt = el ? el.textContent.trim() : '';
        return /^[A-Z]{4}$/.test(txt) ? txt : null;
        `,
      ),
    );

    await openAndReady(tabB, `${baseUrl}/?room=${waveCode}`);

    await evalJson(
      tabB,
      `
      const nameInput = document.querySelector('.room-form input[autocomplete="nickname"]');
      nameInput.value = 'Bob';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const joinBtn = Array.from(document.querySelectorAll('.join-row button')).find((b) => /Join Room/i.test(b.textContent || ''));
      joinBtn.click();
      return true;
      `,
    );

    await waitUntil('Chaos Code lobby sees 2 players', async () => {
      const aCount = await evalJson(tabA, 'return document.querySelectorAll(".roster li").length;');
      const bCount = await evalJson(tabB, 'return document.querySelectorAll(".roster li").length;');
      return aCount === 2 && bCount === 2;
    });

    await evalJson(tabA, 'document.querySelector("button.start-match").click(); return true;');

    await waitUntil('both tabs show wave prompt drawer', async () => {
      const aOpen = await evalJson(tabA, 'return !document.querySelector(".prompt-drawer").hidden;');
      const bOpen = await evalJson(tabB, 'return !document.querySelector(".prompt-drawer").hidden;');
      return aOpen && bOpen;
    });

    // Stamp zero-reload tokens for Chaos Code wave
    await evalJson(tabA, 'window.__noReloadToken = "wave-456"; return true;');
    await evalJson(tabB, 'window.__noReloadToken = "wave-456"; return true;');

    // Both players submit prompts simultaneously
    await Promise.all([
      evalJson(
        tabA,
        `
        const ta = document.querySelector('#mutation-prompt');
        ta.value = 'laser sharks';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.prompt-drawer button[type="submit"], .prompt-drawer button.primary').click();
        return true;
        `,
      ),
      evalJson(
        tabB,
        `
        const ta = document.querySelector('#mutation-prompt');
        ta.value = 'black hole';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.prompt-drawer button[type="submit"], .prompt-drawer button.primary').click();
        return true;
        `,
      ),
    ]);

    // Wait for both layers to drop atomically in BOTH tabs
    await waitUntil('both tabs receive 2-layer Chaos Code wave', async () => {
      const aCount = await evalJson(tabA, 'return document.querySelectorAll(".mutation").length;');
      const bCount = await evalJson(tabB, 'return document.querySelectorAll(".mutation").length;');
      return aCount === 2 && bCount === 2;
    });

    // Verify ZERO reload
    assert.equal(await evalJson(tabA, 'return window.__noReloadToken;'), 'wave-456');
    assert.equal(await evalJson(tabB, 'return window.__noReloadToken;'), 'wave-456');

    // Click Reveal Wave in Tab A and verify both titles reveal in Tab B
    await waitUntil('Reveal Wave button visible in Tab A', () =>
      evalJson(
        tabA,
        `
        const btn = Array.from(document.querySelectorAll('button.reveal-action')).find((b) => /Reveal Wave/i.test(b.textContent || ''));
        return Boolean(btn && !btn.hidden);
        `,
      ),
    );
    await evalJson(
      tabA,
      `
      const btn = Array.from(document.querySelectorAll('button.reveal-action')).find((b) => /Reveal Wave/i.test(b.textContent || ''));
      btn.click();
      return true;
      `,
    );

    await waitUntil('both tabs reveal both wave titles', async () => {
      const titles = await evalJson(
        tabB,
        'return Array.from(document.querySelectorAll(".mutation .layer-title")).map((e) => e.textContent.trim());',
      );
      return titles.length === 2;
    });

    assert.equal(await evalJson(tabA, 'return window.__noReloadToken;'), 'wave-456');
    assert.equal(await evalJson(tabB, 'return window.__noReloadToken;'), 'wave-456');

    await assertZeroErrors(tabA, 'Scenario 2 Tab A');
    await assertZeroErrors(tabB, 'Scenario 2 Tab B');
    log('[e2e] Scenario 2 PASSED (Chaos Code wave, atomic drop, Reveal Wave, zero reload, zero errors)');
    log('[e2e] ALL BROWSER E2E CHECKS PASSED!');
  } finally {
    await Promise.allSettled([
      ab(tabA, ['close'], 5000).catch(() => undefined),
      ab(tabB, ['close'], 5000).catch(() => undefined),
    ]);
    await srv.close();
  }
}

main().catch((err) => {
  process.stderr.write(`[e2e] FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
