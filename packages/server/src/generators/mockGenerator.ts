import { sanitizePromptText } from './fairnessGuard.js';
import type { GenerationContext, GenerationOutcome, LayerGenerator } from './types.js';

export interface MockLayerDef {
  title: string;
  keywords: RegExp;
  source: string;
}

const FLOOR_IS_LAVA = `export const meta = { title: "Floor is Lava", summary: "Every 10s lava surges up from the bottom. Get high or get cooked.", tags: ["hazard", "timer"] };
const PERIOD = 10;
const FIRST = 7;
const MAX_RISE = 0.3;
const STEP = 15;
function level(t) {
  if (t < FIRST) return 0;
  const u = (t - FIRST) % PERIOD;
  if (u < 1.5) return u / 1.5;
  if (u < 3) return 1;
  if (u < 4.5) return 1 - (u - 3) / 1.5;
  return 0;
}
function warning(t) {
  const u = ((t - (FIRST - 2)) % PERIOD + PERIOD) % PERIOD;
  return t >= FIRST - 2 && u < 2;
}
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.t = 0;
  api.state.px = 0;
  api.state.warn = false;
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.t = (s.t || 0) + dt;
  const warn = warning(s.t);
  if (warn && !s.warn) {
    api.banner("LAVA INCOMING - GET HIGH!", "#ff6a00");
    api.sfx("alarm");
    api.shake(4, 300);
  }
  s.warn = warn;
  const px = Math.round((level(s.t) * MAX_RISE * world.arena.height) / STEP) * STEP;
  if (px !== (s.px || 0)) {
    for (const f of world.surfaces) {
      if (f.data && f.data.tag === s.tag) api.removeSurface(f.id);
    }
    if (px > 0) {
      api.addSurface({ x: 0, y: world.arena.height - px, w: world.arena.width, h: px, kind: "hazard", color: "#ff4500", data: { lava: 1, tag: s.tag } });
    }
    if ((s.px || 0) === 0 && px > 0) {
      api.sfx("explosion");
      api.shake(8, 500);
    }
    s.px = px;
  }
  const wait = s.t < FIRST ? FIRST - s.t : PERIOD - ((s.t - FIRST) % PERIOD);
  api.setHud("lava", px > 0 ? "LAVA!" : "Lava in " + Math.ceil(wait) + "s", px > 0 ? "#ff4500" : "#ffb703", "top");
}
export function cleanup(world, api) {
  for (const f of world.surfaces) {
    if (f.data && f.data.tag === api.state.tag) api.removeSurface(f.id);
  }
  api.clearHud("lava");
}
export function renderBg(ctx, world, local, api) {
  if (!api.state.warn) return;
  const w = world.arena.width;
  const h = world.arena.height;
  const pulse = 0.5 + 0.5 * Math.sin(local.time * 12);
  for (let i = 0; i < 6; i++) {
    ctx.globalAlpha = (0.05 + 0.1 * pulse) * (1 - i / 6);
    ctx.fillStyle = "#ff5a00";
    ctx.fillRect(0, h - 40 - i * 40, w, 40);
  }
  ctx.globalAlpha = 1;
}
export function render(ctx, world, local, api) {
  const px = api.state.px || 0;
  if (px <= 0) return;
  const w = world.arena.width;
  const top = world.arena.height - px;
  ctx.save();
  ctx.shadowColor = "#ff7a00";
  ctx.shadowBlur = 18;
  ctx.strokeStyle = "#ffd166";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(0, top);
  for (let x = 0; x <= w; x += 30) {
    ctx.lineTo(x, top + Math.sin(local.time * 4 + x * 0.04) * 5);
  }
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = "#ffd166";
  for (let i = 0; i < 10; i++) {
    const bx = ((i * 137 + local.time * 40) % w);
    const by = top + 14 + ((i * 53 + local.time * 25) % Math.max(20, px - 20));
    api.drawCircle(ctx, bx, by, 3 + (i % 3), "#ffb703");
  }
}`;

const LASER_SHARKS = `export const meta = { title: "Laser Sharks", summary: "Three sharks patrol the lanes and zap anyone who crosses their line.", tags: ["hazard", "patrol"] };
const LANES = [0.2, 0.5, 0.8];
const BEAM_DAMAGE = 14;
const COOLDOWN = 1.4;
function laneY(world, i) {
  return world.arena.height * LANES[i];
}
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.prev = {};
  api.state.cd = [0, 0, 0];
  for (let i = 0; i < LANES.length; i++) {
    api.spawn({ kind: "shark", x: 220 + i * 300, y: laneY(world, i), vx: (i % 2 === 0 ? 1 : -1) * 130, w: 72, h: 26, color: "#2bd9ff", solid: false, data: { lane: i, tag: api.state.tag } });
  }
  api.banner("Laser Sharks are loose. Mind the lanes!", "#2bd9ff");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  for (let i = 0; i < LANES.length; i++) s.cd[i] = Math.max(0, s.cd[i] - dt);
  for (const e of world.entities) {
    if (e.kind !== "shark" || e.data.tag !== s.tag) continue;
    if (e.x < 80) e.vx = Math.abs(e.vx);
    if (e.x > world.arena.width - 80) e.vx = -Math.abs(e.vx);
  }
  const prev = s.prev || {};
  const next = {};
  for (const p of Object.values(world.players)) {
    if (p.alive) next[p.id] = p.y;
    const was = prev[p.id];
    if (!p.alive || was === undefined) continue;
    for (let i = 0; i < LANES.length; i++) {
      const ly = laneY(world, i);
      if ((was - ly) * (p.y - ly) < 0 && s.cd[i] <= 0) {
        s.cd[i] = COOLDOWN;
        api.spawn({ kind: "beam", x: world.arena.width / 2, y: ly, w: world.arena.width, h: 10, color: "#ff2bd6", ttl: 0.25, solid: false, data: { lane: i, tag: api.state.tag } });
        api.sfx("laser");
        api.shake(5, 150);
        api.particles(p.x, p.y, { color: "#ff2bd6", count: 14, speed: 260, spread: 6.28, size: 4, life: 0.5 });
        for (const q of Object.values(world.players)) {
          if (q.alive && Math.abs(q.y - ly) < q.r + 10) api.damage(q.id, BEAM_DAMAGE, "shark");
        }
      }
    }
  }
  s.prev = next;
}
export function renderBg(ctx, world, local, api) {
  ctx.strokeStyle = "rgba(43,217,255,0.25)";
  ctx.lineWidth = 2;
  ctx.setLineDash([12, 14]);
  for (let i = 0; i < LANES.length; i++) {
    const ly = laneY(world, i);
    ctx.beginPath();
    ctx.moveTo(0, ly);
    ctx.lineTo(world.arena.width, ly);
    ctx.stroke();
  }
  ctx.setLineDash([]);
}
export function render(ctx, world, local, api) {
  for (const e of world.entities) {
    if (e.kind === "shark") {
      const dir = e.vx >= 0 ? 1 : -1;
      ctx.save();
      ctx.translate(e.x, e.y);
      ctx.scale(dir, 1);
      ctx.fillStyle = "#1aa8c7";
      ctx.beginPath();
      ctx.ellipse(0, 0, 36, 13, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-6, -10);
      ctx.lineTo(4, -26);
      ctx.lineTo(12, -10);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-34, 0);
      ctx.lineTo(-48, -12);
      ctx.lineTo(-48, 12);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.fillRect(20, -5, 5, 5);
      ctx.restore();
    } else if (e.kind === "beam") {
      ctx.save();
      ctx.shadowColor = "#ff2bd6";
      ctx.shadowBlur = 20;
      ctx.fillStyle = "#ffd6f8";
      ctx.fillRect(0, e.y - 3, world.arena.width, 6);
      ctx.restore();
    }
  }
}`;

const BODY_SWAP = `export const meta = { title: "Body Swap Every 8s", summary: "Every 8 seconds everyone trades places with someone else. Boing!", tags: ["chaos", "timer"] };
const EVERY = 8;
export function setup(world, api) {
  api.state.left = EVERY;
  api.state.count = EVERY;
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.left = (s.left === undefined ? EVERY : s.left) - dt;
  const list = Object.values(world.players).filter((p) => p.alive);
  list.sort((a, b) => (a.id < b.id ? -1 : 1));
  if (s.left <= 0) {
    s.left += EVERY;
    const n = list.length;
    if (n >= 2) {
      const k = 1 + Math.floor(api.random() * (n - 1));
      const spots = list.map((p) => ({ x: p.x, y: p.y, vx: p.vx, vy: p.vy }));
      for (let i = 0; i < n; i++) {
        const to = spots[(i + k) % n];
        if (i < 6) api.particles(list[i].x, list[i].y, { color: "#ffd23f", count: 16, speed: 240, spread: 6.28, size: 4, life: 0.5 });
        list[i].x = to.x;
        list[i].y = to.y;
        list[i].vx = to.vx;
        list[i].vy = to.vy;
      }
      api.sfx("boing");
      api.shake(6, 250);
      api.banner("BODY SWAP!", "#ffd23f");
    }
  }
  const c = Math.ceil(s.left);
  if (c !== s.count && c <= 3) api.sfx("tick");
  s.count = c;
  api.setHud("swap", "Swap in " + c + "s", c <= 3 ? "#ff5d5d" : "#ffd23f", "top");
}
export function cleanup(world, api) {
  api.clearHud("swap");
}
export function renderBg(ctx, world, local, api) {
  const left = api.state.left;
  if (left === undefined || left > 3) return;
  ctx.globalAlpha = 0.12 + 0.1 * Math.sin(local.time * 14);
  ctx.strokeStyle = "#ffd23f";
  ctx.lineWidth = 16;
  ctx.strokeRect(0, 0, world.arena.width, world.arena.height);
  ctx.globalAlpha = 1;
}
export function render(ctx, world, local, api) {
  const left = api.state.left;
  if (left === undefined || left > 2) return;
  for (const p of Object.values(world.players)) {
    if (!p.alive) continue;
    ctx.strokeStyle = "#ffd23f";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r + 8 + 6 * Math.sin(local.time * 16), 0, Math.PI * 2);
    ctx.stroke();
  }
}`;

const INFLATE = `export const meta = { title: "Inflate When Idle", summary: "Stand still 2s and you swell up, then pop with a shockwave. Keep moving!", tags: ["balloon", "knockback"] };
const IDLE_AT = 2;
const POP_AT = 5;
const MAX_MULT = 2.2;
const BLAST = 170;
export function update(world, dt, inputs, api) {
  const s = api.state;
  if (!s.idle) s.idle = {};
  for (const p of Object.values(world.players)) {
    const inp = inputs[p.id];
    const moving = !!inp && (inp.up || inp.down || inp.left || inp.right || inp.jump || inp.action);
    if (!p.alive || moving) {
      if ((s.idle[p.id] || 0) >= IDLE_AT) api.clearPlayerMod(p.id);
      s.idle[p.id] = 0;
      continue;
    }
    const t = (s.idle[p.id] || 0) + dt;
    s.idle[p.id] = t;
    if (t >= IDLE_AT && t < POP_AT) {
      const k = (t - IDLE_AT) / (POP_AT - IDLE_AT);
      api.setPlayerMod(p.id, { radiusMult: 1 + (MAX_MULT - 1) * k });
    } else if (t >= POP_AT) {
      s.idle[p.id] = 0;
      api.clearPlayerMod(p.id);
      api.sfx("explosion");
      api.shake(10, 400);
      api.banner("POP!", "#ffb703");
      api.particles(p.x, p.y, { color: "#ffb703", count: 30, speed: 420, spread: 6.28, size: 5, life: 0.7 });
      for (const q of Object.values(world.players)) {
        if (!q.alive || q.id === p.id) continue;
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < BLAST) {
          const nx = (q.x - p.x) / (d || 1);
          const ny = (q.y - p.y) / (d || 1);
          q.vx = nx * 700;
          q.vy = ny * 700;
          api.damage(q.id, 6, "pop");
        }
      }
    }
  }
}
export function cleanup(world, api) {
  for (const p of Object.values(world.players)) api.clearPlayerMod(p.id);
}
export function render(ctx, world, local, api) {
  const idle = api.state.idle || {};
  for (const p of Object.values(world.players)) {
    const t = idle[p.id] || 0;
    if (!p.alive || t < 0.5) continue;
    const prog = Math.min(1, t / POP_AT);
    ctx.strokeStyle = t >= IDLE_AT ? "#ffb703" : "rgba(255,255,255,0.5)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r + 10, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * prog);
    ctx.stroke();
    if (t >= POP_AT - 1) api.drawText(ctx, "!", p.x, p.y - p.r - 22, { color: "#ff3b3b", size: 26, bold: true });
  }
}`;

const INVERT_PULSE = `export const meta = { title: "Invert Controls Pulse", summary: "Every 10s your controls flip for 4 seconds. Left is right, up is down.", tags: ["controls", "timer"] };
const CYCLE = 10;
const INVERT_FROM = 6;
function inverted(t) {
  return t % CYCLE >= INVERT_FROM;
}
export function setup(world, api) {
  api.state.t = 0;
  api.state.inv = false;
}
export function beforeMove(world, dt, inputs, api) {
  if (!inverted(api.state.t || 0)) return;
  for (const i of Object.values(inputs)) {
    const up = i.up;
    i.up = i.down;
    i.down = up;
    const left = i.left;
    i.left = i.right;
    i.right = left;
  }
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.t = (s.t || 0) + dt;
  const inv = inverted(s.t);
  if (inv && !s.inv) {
    api.banner("CONTROLS INVERTED!", "#b66bff");
    api.sfx("glitch");
    api.shake(6, 300);
    let n = 0;
    for (const p of Object.values(world.players)) {
      if (n++ < 6) api.particles(p.x, p.y, { color: "#b66bff", count: 14, speed: 200, spread: 6.28, size: 4, life: 0.5 });
    }
  } else if (!inv && s.inv) {
    api.banner("Controls back to normal", "#7ee787");
    api.sfx("chime");
  }
  s.inv = inv;
  const wait = inv ? CYCLE - (s.t % CYCLE) : INVERT_FROM - (s.t % CYCLE);
  api.setHud("inv", inv ? "INVERTED " + Math.ceil(wait) + "s" : "Flip in " + Math.ceil(wait) + "s", inv ? "#b66bff" : "#9aa4b2", "top");
}
export function cleanup(world, api) {
  api.clearHud("inv");
}
export function renderBg(ctx, world, local, api) {
  if (!api.state.inv) return;
  const w = world.arena.width;
  const h = world.arena.height;
  ctx.globalAlpha = 0.14 + 0.05 * Math.sin(local.time * 6);
  ctx.fillStyle = "#9b4dff";
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = 0.18;
  ctx.strokeStyle = "#e0b3ff";
  ctx.lineWidth = 2;
  for (let i = 0; i < 12; i++) {
    const y = ((i * 70 + local.time * 120) % h);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
export function render(ctx, world, local, api) {
  if (!api.state.inv) return;
  api.drawText(ctx, "<> CONTROLS INVERTED <>", world.arena.width / 2, 40, { color: "#e0b3ff", size: 24, align: "center", bold: true });
}`;

const BLACK_HOLE = `export const meta = { title: "Black Hole Center", summary: "A pulsing gravity well in the middle drags everything inward. Escape or get flung.", tags: ["gravity", "hazard"] };
const DEBRIS = 10;
const PULL = 520;
const START_RAD = 430;
export function setup(world, api) {
  const cx = world.arena.width / 2;
  const cy = world.arena.height / 2;
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.t = 0;
  api.spawn({ kind: "blackhole", x: cx, y: cy, r: 28, color: "#1a0033", solid: false, data: {} });
  for (let i = 0; i < DEBRIS; i++) {
    const a = (i / DEBRIS) * Math.PI * 2;
    const rad = 120 + (i * 37) % 300;
    api.spawn({ kind: "debris", x: cx + Math.cos(a) * rad, y: cy + Math.sin(a) * rad, r: 6, color: "#c77dff", solid: false, data: { a: a, rad: rad, tag: api.state.tag } });
  }
  api.banner("A BLACK HOLE OPENS AT THE CENTER", "#c77dff");
  api.sfx("alarm");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.t = (s.t || 0) + dt;
  const cx = world.arena.width / 2;
  const cy = world.arena.height / 2;
  const pulse = 0.65 + 0.35 * Math.sin(s.t * 1.8);
  for (const e of world.entities) {
    if (e.kind !== "debris" || e.data.tag !== s.tag) continue;
    let rad = e.data.rad - (40 + 60 * pulse) * dt;
    let a = e.data.a + ((2.4 * 260) / Math.max(40, rad)) * dt;
    if (rad < 34) {
      rad = START_RAD;
      a = api.random() * Math.PI * 2;
    }
    e.data.rad = rad;
    e.data.a = a;
    e.x = cx + Math.cos(a) * rad;
    e.y = cy + Math.sin(a) * rad;
    e.vx = 0;
    e.vy = 0;
  }
  for (const p of Object.values(world.players)) {
    if (!p.alive) continue;
    const dx = cx - p.x;
    const dy = cy - p.y;
    const d = Math.hypot(dx, dy);
    if (d < p.r + 30) {
      const ang = api.random() * Math.PI * 2;
      const ux = d > 0 ? -dx / d : Math.cos(ang);
      const uy = d > 0 ? -dy / d : Math.sin(ang);
      p.vx = ux * 650;
      p.vy = uy * 650;
      p.x = cx + ux * 70;
      p.y = cy + uy * 70;
      api.sfx("boing");
      api.shake(6, 200);
      api.particles(cx, cy, { color: "#c77dff", count: 20, speed: 300, spread: 6.28, size: 4, life: 0.6 });
      continue;
    }
    const accel = (200 + PULL * Math.max(0, 1 - d / 600)) * pulse;
    p.vx += (dx / d) * accel * dt;
    p.vy += (dy / d) * accel * dt;
  }
}
export function renderBg(ctx, world, local, api) {
  const cx = world.arena.width / 2;
  const cy = world.arena.height / 2;
  ctx.lineWidth = 3;
  for (let i = 0; i < 6; i++) {
    const r = 90 + i * 70 + 10 * Math.sin(local.time * 2 - i);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(local.time * 0.4 * (i % 2 === 0 ? 1 : -1));
    ctx.strokeStyle = "rgba(180,90,255," + (0.35 - i * 0.05).toFixed(2) + ")";
    ctx.setLineDash([14, 18]);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}
export function render(ctx, world, local, api) {
  const cx = world.arena.width / 2;
  const cy = world.arena.height / 2;
  const pulse = 1 + 0.12 * Math.sin(local.time * 1.8 * 2);
  ctx.save();
  ctx.shadowColor = "#b14dff";
  ctx.shadowBlur = 30;
  ctx.strokeStyle = "#e0aaff";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.ellipse(cx, cy, 52 * pulse, 18 * pulse, local.time, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  api.drawCircle(ctx, cx, cy, 30 * pulse, "#05000a");
}`;

const CROWN_TAG = `export const meta = { title: "Crown Tag", summary: "Hold the golden crown to earn points. Bump the holder to steal it.", tags: ["tag", "score"] };
const SCORE_EVERY = 1;
const SCORE_AMOUNT = 2;
const STEAL_COOLDOWN = 1.2;
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.holder = "";
  api.state.hold = 0;
  api.state.cool = 0;
  api.spawn({ kind: "crown", x: world.arena.width / 2, y: world.arena.height / 2 - 80, r: 16, color: "#ffd700", solid: false, data: { tag: api.state.tag } });
  api.banner("A golden crown appears! Grab it!", "#ffd700");
  api.sfx("chime");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  const crown = world.entities.find((e) => e.kind === "crown" && e.data.tag === s.tag);
  if (!crown) return;
  s.cool = Math.max(0, (s.cool || 0) - dt);
  let holder = s.holder ? world.players[s.holder] : undefined;
  if (s.holder && (!holder || !holder.alive)) {
    s.holder = "";
    holder = undefined;
    s.cool = 0.6;
    crown.y -= 20;
  }
  crown.vx = 0;
  crown.vy = 0;
  if (holder) {
    crown.x = holder.x;
    crown.y = holder.y - holder.r - 14;
    s.hold = (s.hold || 0) + dt;
    if (s.hold >= SCORE_EVERY) {
      s.hold -= SCORE_EVERY;
      api.score(holder.id, SCORE_AMOUNT);
      api.particles(crown.x, crown.y, { color: "#ffd700", count: 6, speed: 90, spread: 6.28, size: 3, life: 0.5 });
    }
    if (s.cool <= 0) {
      let best = null;
      let bestD = 1e9;
      for (const q of Object.values(world.players)) {
        if (!q.alive || q.id === holder.id) continue;
        const d = Math.hypot(q.x - holder.x, q.y - holder.y);
        if (d < holder.r + q.r + 6 && d < bestD) {
          best = q;
          bestD = d;
        }
      }
      if (best) {
        s.holder = best.id;
        s.hold = 0;
        s.cool = STEAL_COOLDOWN;
        api.banner("CROWN STOLEN!", "#ffd700");
        api.sfx("bump");
        api.shake(5, 200);
        api.particles(best.x, best.y, { color: "#ffd700", count: 18, speed: 260, spread: 6.28, size: 4, life: 0.6 });
      }
    }
  } else if (s.cool <= 0) {
    let best = null;
    let bestD = 1e9;
    for (const q of Object.values(world.players)) {
      if (!q.alive) continue;
      const d = Math.hypot(q.x - crown.x, q.y - crown.y);
      if (d < q.r + crown.r && d < bestD) {
        best = q;
        bestD = d;
      }
    }
    if (best) {
      s.holder = best.id;
      s.hold = 0;
      s.cool = 0.5;
      api.sfx("powerup");
      api.particles(best.x, best.y, { color: "#ffd700", count: 18, speed: 220, spread: 6.28, size: 4, life: 0.6 });
    }
  }
  api.setHud("crown", s.holder ? "Crown held - bump to steal!" : "Grab the crown!", "#ffd700", "top");
}
export function cleanup(world, api) {
  api.clearHud("crown");
}
export function render(ctx, world, local, api) {
  for (const e of world.entities) {
    if (e.kind !== "crown") continue;
    ctx.save();
    ctx.shadowColor = "#ffd700";
    ctx.shadowBlur = 16 + 6 * Math.sin(local.time * 5);
    ctx.fillStyle = "#ffd700";
    ctx.strokeStyle = "#b8860b";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(e.x - 15, e.y + 9);
    ctx.lineTo(e.x - 15, e.y - 7);
    ctx.lineTo(e.x - 7, e.y);
    ctx.lineTo(e.x, e.y - 11);
    ctx.lineTo(e.x + 7, e.y);
    ctx.lineTo(e.x + 15, e.y - 7);
    ctx.lineTo(e.x + 15, e.y + 9);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  const holder = api.state.holder ? world.players[api.state.holder] : undefined;
  if (holder && holder.alive) {
    ctx.strokeStyle = "#ffd700";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(holder.x, holder.y, holder.r + 7 + 2 * Math.sin(local.time * 8), 0, Math.PI * 2);
    ctx.stroke();
  }
}`;

const LOW_GRAV_BOUNCERS = `export const meta = { title: "Low-Grav Super Bouncers", summary: "Floaty gravity, bouncy walls and boost orbs. Everybody bounces.", tags: ["gravity", "bounce"] };
const ORBS = 5;
const RESPAWN = 3;
function spawnOrb(world, api) {
  const x = 120 + api.random() * (world.arena.width - 240);
  const y = 120 + api.random() * (world.arena.height - 240);
  api.spawn({ kind: "boost_orb", x: x, y: y, r: 14, color: "#00e5ff", solid: false, data: { by: y, ph: api.random() * 6, tag: api.state.tag } });
}
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.t = 0;
  api.state.timers = [];
  api.setArenaMod({ gravity: world.arena.gravity * 0.25, drag: Math.max(world.arena.drag, Math.min(0.985, world.arena.drag + 0.08)), bounds: "bounce" });
  const w = world.arena.width;
  const h = world.arena.height;
  api.addSurface({ x: w * 0.22 - 70, y: h * 0.5, w: 140, h: 18, kind: "bounce", color: "#00e5ff", data: {} });
  api.addSurface({ x: w * 0.78 - 70, y: h * 0.5, w: 140, h: 18, kind: "bounce", color: "#00e5ff", data: {} });
  for (let i = 0; i < ORBS; i++) spawnOrb(world, api);
  api.banner("LOW GRAVITY! Boing boing!", "#00e5ff");
  api.sfx("boing");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.t = (s.t || 0) + dt;
  const timers = s.timers || [];
  const pending = [];
  for (const t of timers) {
    if (t - dt > 0) pending.push(t - dt);
    else spawnOrb(world, api);
  }
  s.timers = pending;
  for (const e of world.entities) {
    if (e.kind !== "boost_orb" || e.data.tag !== s.tag) continue;
    e.y = e.data.by + Math.sin(s.t * 2 + e.data.ph) * 10;
    e.vx = 0;
    e.vy = 0;
    for (const p of Object.values(world.players)) {
      if (!p.alive || Math.hypot(p.x - e.x, p.y - e.y) >= p.r + e.r) continue;
      const v = Math.hypot(p.vx, p.vy);
      if (v < 40) {
        p.vy -= 600;
      } else {
        const k = Math.min(2.2, 900 / v);
        p.vx *= k;
        p.vy = p.vy * k - 250;
      }
      api.despawn(e.id);
      s.timers.push(RESPAWN);
      api.sfx("powerup");
      api.particles(e.x, e.y, { color: "#00e5ff", count: 20, speed: 280, spread: 6.28, size: 4, life: 0.6 });
      break;
    }
  }
}
export function cleanup(world, api) {
  api.clearArenaMod();
}
export function renderBg(ctx, world, local, api) {
  ctx.fillStyle = "#cfefff";
  for (let i = 0; i < 28; i++) {
    const x = (i * 97) % world.arena.width;
    const y = (i * 61 + Math.sin(local.time + i) * 12) % world.arena.height;
    ctx.globalAlpha = 0.15 + 0.15 * Math.sin(local.time * 2 + i);
    ctx.beginPath();
    ctx.arc(x, y, 2 + (i % 3), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}
export function render(ctx, world, local, api) {
  for (const e of world.entities) {
    if (e.kind !== "boost_orb") continue;
    ctx.save();
    ctx.shadowColor = "#00e5ff";
    ctx.shadowBlur = 18;
    ctx.globalAlpha = 0.35;
    api.drawCircle(ctx, e.x, e.y, e.r + 6 + 3 * Math.sin(local.time * 5), "#00e5ff");
    ctx.globalAlpha = 1;
    api.drawCircle(ctx, e.x, e.y, e.r - 3, "#e6fbff");
    ctx.restore();
  }
}`;

const RAINBOW_BOMBS = `export const meta = { title: "Rainbow Trail Bombs", summary: "Dash to drop a rainbow mine. Two seconds later it goes boom.", tags: ["bomb", "trail"] };
const FUSE = 2;
const RADIUS = 120;
const DAMAGE = 18;
const MAX_MINES = 3;
const COOLDOWN = 0.5;
const RAINBOW = ["#ff3b3b", "#ff9f1c", "#ffe14d", "#3be86b", "#3bb8ff", "#a14dff"];
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.t = 0;
  api.state.prev = {};
  api.state.cd = {};
  api.banner("Action drops rainbow mines!", "#ffe14d");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  s.t = (s.t || 0) + dt;
  let bursts = 0;
  const mines = world.entities.filter((e) => e.kind === "rainbow_mine" && e.data.tag === s.tag);
  for (const p of Object.values(world.players)) {
    s.cd[p.id] = Math.max(0, (s.cd[p.id] || 0) - dt);
    const inp = inputs[p.id];
    const act = !!inp && !!inp.action;
    const was = !!s.prev[p.id];
    s.prev[p.id] = act;
    if (!p.alive) continue;
    const owned = mines.filter((m) => m.ownerId === p.id).length;
    if (act && !was && s.cd[p.id] <= 0 && owned < MAX_MINES) {
      s.cd[p.id] = COOLDOWN;
      api.spawn({ kind: "rainbow_mine", x: p.x, y: p.y, r: 12, color: RAINBOW[0], solid: false, ownerId: p.id, data: { fuse: FUSE, tag: s.tag } });
      api.sfx("drop");
    }
    if (Math.hypot(p.vx, p.vy) > 120 && bursts < 4) {
      bursts++;
      api.particles(p.x, p.y, { color: RAINBOW[Math.floor(s.t * 8) % RAINBOW.length], count: 2, speed: 20, spread: 6.28, size: 4, life: 0.5 });
    }
  }
  for (const m of mines) {
    const fuse = m.data.fuse - dt;
    m.data.fuse = fuse;
    m.vx = 0;
    m.vy = 0;
    m.color = RAINBOW[Math.min(RAINBOW.length - 1, Math.floor(((FUSE - fuse) / FUSE) * RAINBOW.length))];
    if (fuse > 0) continue;
    api.despawn(m.id);
    api.sfx("explosion");
    api.shake(8, 300);
    if (bursts <= 4) {
      bursts += 2;
      api.particles(m.x, m.y, { color: RAINBOW[3], count: 24, speed: 380, spread: 6.28, size: 5, life: 0.7 });
      api.particles(m.x, m.y, { color: RAINBOW[0], count: 24, speed: 260, spread: 6.28, size: 6, life: 0.6 });
    }
    for (const q of Object.values(world.players)) {
      if (!q.alive) continue;
      const d = Math.hypot(q.x - m.x, q.y - m.y);
      if (d < RADIUS) {
        q.vx += ((q.x - m.x) / (d || 1)) * 500;
        q.vy += ((q.y - m.y) / (d || 1)) * 500;
        api.damage(q.id, DAMAGE, m.ownerId || "mine");
      }
    }
    for (const o of mines) {
      if (o !== m && Math.hypot(o.x - m.x, o.y - m.y) < RADIUS) o.data.fuse = Math.min(o.data.fuse, 0.15);
    }
  }
}
export function render(ctx, world, local, api) {
  for (const e of world.entities) {
    if (e.kind !== "rainbow_mine") continue;
    const fuse = (e.data && e.data.fuse) || 0;
    const prog = 1 - Math.max(0, fuse) / FUSE;
    ctx.save();
    ctx.shadowColor = e.color;
    ctx.shadowBlur = 12;
    ctx.strokeStyle = RAINBOW[Math.floor(local.time * 10) % RAINBOW.length];
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(e.x, e.y, e.r + RADIUS * prog * 0.4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    api.drawCircle(ctx, e.x, e.y, e.r - 2 + 2 * Math.sin(local.time * 14), e.color);
  }
}`;

const SIZE_SHIFT = `export const meta = { title: "Tiny/Giant Size Shift", summary: "Orange pills make you giant and slow, blue pills make you tiny and fast.", tags: ["size", "pickup"] };
const DURATION = 8;
const RESPAWN = 4;
const BUMP_COOLDOWN = 0.8;
function spawnPill(world, api, grow) {
  api.spawn({
    kind: "size_pill",
    x: 120 + api.random() * (world.arena.width - 240),
    y: 120 + api.random() * (world.arena.height - 240),
    r: 13,
    color: grow ? "#ff7b00" : "#3bb8ff",
    solid: false,
    data: { grow: grow ? 1 : 0, tag: api.state.tag }
  });
}
export function setup(world, api) {
  api.state.tag = world.tick + "-" + Math.floor(api.random() * 1e9);
  api.state.size = {};
  api.state.left = {};
  api.state.bump = {};
  api.state.timers = [];
  for (let i = 0; i < 4; i++) spawnPill(world, api, i % 2 === 0);
  api.banner("Size pills dropped! Orange = giant, blue = tiny", "#ff7b00");
}
export function update(world, dt, inputs, api) {
  const s = api.state;
  const pending = [];
  for (const t of s.timers || []) {
    if (t - dt > 0) pending.push(t - dt);
    else spawnPill(world, api, api.random() < 0.5);
  }
  s.timers = pending;
  const taken = {};
  for (const p of Object.values(world.players)) {
    s.bump[p.id] = Math.max(0, (s.bump[p.id] || 0) - dt);
    if (s.size[p.id]) {
      s.left[p.id] = s.left[p.id] - dt;
      if (s.left[p.id] <= 0 || !p.alive) {
        s.size[p.id] = "";
        api.clearPlayerMod(p.id);
        if (p.alive) api.sfx("bump");
      }
    }
    if (!p.alive) continue;
    for (const e of world.entities) {
      if (e.kind !== "size_pill" || e.data.tag !== s.tag || taken[e.id] || Math.hypot(p.x - e.x, p.y - e.y) >= p.r + e.r) continue;
      taken[e.id] = true;
      const grow = e.data.grow === 1;
      s.size[p.id] = grow ? "giant" : "tiny";
      s.left[p.id] = DURATION;
      api.setPlayerMod(p.id, grow ? { radiusMult: 1.9, speedMult: 0.7 } : { radiusMult: 0.55, speedMult: 1.5 });
      api.despawn(e.id);
      s.timers.push(RESPAWN);
      api.sfx(grow ? "bump" : "boing");
      api.particles(p.x, p.y, { color: e.color, count: 18, speed: 240, spread: 6.28, size: 4, life: 0.6 });
      break;
    }
    if (s.size[p.id] === "giant" && s.bump[p.id] <= 0) {
      for (const q of Object.values(world.players)) {
        if (!q.alive || q.id === p.id || s.size[q.id] === "giant") continue;
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < p.r * 1.9 + q.r + 6) {
          q.vx = ((q.x - p.x) / (d || 1)) * 520;
          q.vy = ((q.y - p.y) / (d || 1)) * 520;
          api.damage(q.id, 5, "giant");
          s.bump[p.id] = BUMP_COOLDOWN;
          api.sfx("bump");
          api.shake(4, 150);
        }
      }
    }
  }
}
export function cleanup(world, api) {
  for (const p of Object.values(world.players)) api.clearPlayerMod(p.id);
}
export function render(ctx, world, local, api) {
  for (const e of world.entities) {
    if (e.kind !== "size_pill") continue;
    const bob = 1 + 0.15 * Math.sin(local.time * 5);
    api.drawCircle(ctx, e.x, e.y, e.r * bob + 4, "rgba(255,255,255,0.25)");
    api.drawText(ctx, e.data && e.data.grow === 1 ? "+" : "-", e.x, e.y, { color: "#fff", size: 20, align: "center", baseline: "middle", bold: true });
  }
  const size = api.state.size || {};
  const left = api.state.left || {};
  for (const p of Object.values(world.players)) {
    if (!p.alive || !size[p.id]) continue;
    const label = (size[p.id] === "giant" ? "GIANT " : "tiny ") + Math.ceil(left[p.id] || 0) + "s";
    api.drawText(ctx, label, p.x, p.y - p.r * (size[p.id] === "giant" ? 2.2 : 1.4) - 10, { color: size[p.id] === "giant" ? "#ff7b00" : "#3bb8ff", size: 14, align: "center", bold: true });
  }
}`;

export const MOCK_LAYERS: ReadonlyArray<MockLayerDef> = [
  { title: 'Floor is Lava', keywords: /lava|floor|magma|volcano|molten|fire/, source: FLOOR_IS_LAVA },
  { title: 'Laser Sharks', keywords: /shark|laser|beam|patrol|fish/, source: LASER_SHARKS },
  { title: 'Body Swap Every 8s', keywords: /swap|switch places|teleport|trade places|body/, source: BODY_SWAP },
  { title: 'Inflate When Idle', keywords: /inflate|balloon|idle|pop|still|stand/, source: INFLATE },
  { title: 'Invert Controls Pulse', keywords: /invert|reverse|opposite|backwards|flip|confus|control/, source: INVERT_PULSE },
  { title: 'Black Hole Center', keywords: /black\s*hole|vortex|gravity well|suck|pull|singularity/, source: BLACK_HOLE },
  { title: 'Crown Tag', keywords: /crown|king|tag|hill|chase/, source: CROWN_TAG },
  { title: 'Low-Grav Super Bouncers', keywords: /low[\s-]*grav|moon|float|bounc|trampoline|space/, source: LOW_GRAV_BOUNCERS },
  { title: 'Rainbow Trail Bombs', keywords: /rainbow|bomb|mine|explo|boom|trail/, source: RAINBOW_BOMBS },
  { title: 'Tiny/Giant Size Shift', keywords: /tiny|giant|size|shrink|grow|big|small|huge|mini/, source: SIZE_SHIFT },
];

const INSTANT_WIN = /instant(ly)?[\s-]*win|win\s+(immediately|instantly)/i;
const BROKEN_SYNTAX = /broken\s+syntax/i;

export class MockGenerator implements LayerGenerator {
  readonly name = 'mock';
  private cursor = 0;
  private last = -1;

  async generate(ctx: GenerationContext, signal: AbortSignal): Promise<GenerationOutcome> {
    signal.throwIfAborted();
    if (INSTANT_WIN.test(sanitizePromptText(ctx.prompt)) || INSTANT_WIN.test(sanitizePromptText(ctx.prompt, ''))) {
      return {
        status: 'rejected',
        reason: 'Instant wins are banned: fun needs a fighting chance for everyone.',
      };
    }
    const layer = MOCK_LAYERS[this.pick(ctx)];
    if (BROKEN_SYNTAX.test(sanitizePromptText(ctx.prompt))) {
      return { status: 'ok', source: `${layer.source}\nexport function broken( {\n` };
    }
    return { status: 'ok', source: layer.source };
  }

  async repair(
    ctx: GenerationContext,
    failedSource: string,
    _error: string,
    signal: AbortSignal,
  ): Promise<GenerationOutcome> {
    signal.throwIfAborted();
    const original = MOCK_LAYERS.find((l) => failedSource.includes(`title: "${l.title}"`));
    const layer = original ?? MOCK_LAYERS[this.pick(ctx)];
    return { status: 'ok', source: layer.source };
  }

  private pick(ctx: GenerationContext): number {
    const prompt = sanitizePromptText(ctx.prompt).toLowerCase();
    const active = new Set(ctx.activeLayers.map((l) => l.title));
    const count = MOCK_LAYERS.length;
    const matched = MOCK_LAYERS.map((l, i) => (l.keywords.test(prompt) ? i : -1)).filter((i) => i >= 0);
    const cycled = Array.from({ length: count }, (_, k) => (this.cursor + k) % count);
    const order = [...matched, ...cycled];
    const chosen =
      order.find((i) => i !== this.last && !active.has(MOCK_LAYERS[i].title)) ??
      order.find((i) => i !== this.last) ??
      0;
    this.cursor = (chosen + 1) % count;
    this.last = chosen;
    return chosen;
  }
}
