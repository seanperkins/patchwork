import {
  ALLOWED_DRAW_PROPS, CAPS, DEFAULT_ARENA_HEIGHT, DEFAULT_ARENA_WIDTH,
  type DrawOp, type Player, type Surface, type TickCues, type World,
} from '@patchwork/shared';
import { drawArguments, type RenderedLayer } from '../sandbox/sandboxHtml';
import { ParticleSystem } from './particles';

const width = DEFAULT_ARENA_WIDTH;
const height = DEFAULT_ARENA_HEIGHT;

const surfaceColors: Record<Surface['kind'], string> = {
  solid: '#344269', bounce: '#59f4c9', hazard: '#ff5470', zone: '#6b9dff',
};

function replay(ctx: CanvasRenderingContext2D, ops: DrawOp[]): void {
  ctx.save();
  ctx.beginPath();
  let depth = 0;
  try {
    for (const command of ops.slice(0, CAPS.MAX_DRAW_OPS_PER_LAYER)) {
      if (command.op === 'set') {
        if (ALLOWED_DRAW_PROPS.has(command.prop)) Reflect.set(ctx, command.prop, command.value);
        continue;
      }
      if (command.op === 'save') {
        ctx.save();
        depth++;
        continue;
      }
      if (command.op === 'restore') {
        if (depth > 0) {
          ctx.restore();
          depth--;
        }
        continue;
      }
      if (!Object.hasOwn(drawArguments, command.op)) continue;
      const args = drawArguments[command.op].map(key => Reflect.get(command, key));
      while (args.length && args.at(-1) === undefined) args.pop();
      Reflect.apply(ctx[command.op], ctx, args);
    }
  } catch {
    // An invalid canvas operation only drops the remainder of this layer's pass.
  } finally {
    while (depth > 0) {
      ctx.restore();
      depth--;
    }
    ctx.restore();
    ctx.beginPath();
  }
}

function circle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0, r), 0, Math.PI * 2);
  ctx.fill();
}

export class CanvasShell {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly particles = new ParticleSystem();
  private shake = { intensity: 0, remaining: 0, duration: 1 };
  private flashRemaining = 0;

  constructor(readonly element: HTMLCanvasElement) {
    const context = element.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable');
    this.ctx = context;
  }

  cues(cues: TickCues): void {
    for (const burst of cues.particles) this.particles.burst(burst);
    if (cues.shake && Number.isFinite(cues.shake.intensity) && Number.isFinite(cues.shake.ms)) {
      const duration = Math.max(0.001, Math.min(1, cues.shake.ms / 1000));
      this.shake = { intensity: Math.max(0, Math.min(25, cues.shake.intensity)), remaining: duration, duration };
    }
    if (cues.dropFlash) this.flash();
  }

  flash(): void {
    this.flashRemaining = 0.48;
  }

  reset(): void {
    this.particles.clear();
    this.shake.remaining = 0;
    this.flashRemaining = 0;
  }

  draw(world: World, layers: RenderedLayer[], playerId: string, dt: number): void {
    const ctx = this.ctx;
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.max(1, Math.round(this.element.clientWidth * ratio));
    const pixelHeight = Math.max(1, Math.round(this.element.clientHeight * ratio));
    if (this.element.width !== pixelWidth) this.element.width = pixelWidth;
    if (this.element.height !== pixelHeight) this.element.height = pixelHeight;
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    ctx.fillStyle = '#12192a';
    ctx.fillStyle = world.arena.bg;
    ctx.fillRect(0, 0, width, height);
    this.shake.remaining = Math.max(0, this.shake.remaining - dt);
    this.flashRemaining = Math.max(0, this.flashRemaining - dt);

    ctx.save();
    const shake = this.shake.intensity * (this.shake.remaining / this.shake.duration) ** 2;
    if (shake) ctx.translate((Math.random() - 0.5) * shake * 2, (Math.random() - 0.5) * shake * 2);
    ctx.strokeStyle = '#a7bffd17';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 40; x < width; x += 40) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = 40; y < height; y += 40) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();

    for (const { bg } of layers) replay(ctx, bg);
    for (const surface of world.surfaces) this.drawSurface(surface);
    for (const entity of world.entities) {
      ctx.save();
      ctx.translate(entity.x, entity.y);
      ctx.rotate(entity.angle);
      ctx.fillStyle = '#b8bbff';
      ctx.fillStyle = entity.color;
      if (entity.w > 0 && entity.h > 0) ctx.fillRect(-entity.w / 2, -entity.h / 2, entity.w, entity.h);
      else circle(ctx, 0, 0, entity.r);
      ctx.restore();
    }
    for (const player of Object.values(world.players)) this.drawPlayer(player, player.id === playerId);
    for (const { fg } of layers) replay(ctx, fg);
    this.particles.draw(ctx, dt);
    ctx.restore();

    if (this.flashRemaining > 0) {
      ctx.save();
      ctx.globalAlpha = 0.42 * (this.flashRemaining / 0.48) ** 2;
      ctx.fillStyle = '#d7ff91';
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }
  }

  private drawSurface(surface: Surface): void {
    const ctx = this.ctx;
    const { x, y, w, h, kind } = surface;
    ctx.save();
    ctx.fillStyle = surfaceColors[kind];
    ctx.fillStyle = surface.color;
    ctx.globalAlpha = kind === 'zone' ? 0.3 : 0.84;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = surfaceColors[kind];
    ctx.lineWidth = 2;
    if (kind === 'zone') ctx.setLineDash([8, 6]);
    ctx.strokeRect(x, y, w, h);
    if (kind === 'hazard' || kind === 'bounce') {
      ctx.fillStyle = kind === 'hazard' ? '#ffb2bb' : '#d3fff2';
      const first = x + 5 + Math.max(0, Math.floor(-(x + 5) / 14)) * 14;
      const end = Math.min(width, x + w - 5);
      for (let stripe = first; stripe < end; stripe += 14) {
        ctx.fillRect(stripe, y + 2, Math.min(6, end - stripe), Math.min(4, h));
      }
    }
    ctx.restore();
  }

  private drawPlayer(player: Player, isLocal: boolean): void {
    const ctx = this.ctx;
    const { x, y, r } = player;
    ctx.save();
    ctx.globalAlpha = player.alive ? 1 : 0.32;
    ctx.fillStyle = '#050914aa';
    circle(ctx, x + 2, y + 5, r + 3);
    if (isLocal || player.invulnTimer > 0) {
      ctx.fillStyle = isLocal ? '#e3ffb0' : '#edf2ff';
      circle(ctx, x, y, r + (isLocal ? 3 : 2));
    }
    ctx.fillStyle = '#e788ff';
    ctx.fillStyle = player.color;
    circle(ctx, x, y, r);
    ctx.fillStyle = '#0b0e17';
    const direction = Math.sign(player.facing) * r * 0.15;
    circle(ctx, x + direction - r * 0.29, y - r * 0.12, r * 0.14);
    circle(ctx, x + direction + r * 0.29, y - r * 0.12, r * 0.14);
    ctx.font = 'bold 15px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = player.alive ? player.name : player.name + ' · ' + Math.ceil(player.respawnTimer) + 's';
    const labelWidth = Math.min(180, ctx.measureText(label).width + 16);
    ctx.fillStyle = '#0b0e17dd';
    ctx.fillRect(x - labelWidth / 2, y - r - 28, labelWidth, 21);
    ctx.fillStyle = '#f1f4ff';
    ctx.fillText(label, x, y - r - 17, 164);
    if (player.alive && player.maxHp > 0 && player.hp < player.maxHp) {
      ctx.fillStyle = '#302437';
      ctx.fillRect(x - r, y + r + 8, r * 2, 4);
      ctx.fillStyle = '#ff758d';
      ctx.fillRect(x - r, y + r + 8, r * 2 * Math.max(0, player.hp / player.maxHp), 4);
    }
    ctx.restore();
  }
}
