import type { ParticleBurst } from '@patchwork/shared';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  age: number;
  size: number;
  color: string;
}

export class ParticleSystem {
  private readonly particles: Particle[] = [];

  burst(cue: ParticleBurst): void {
    if (![cue.x, cue.y, cue.count, cue.speed, cue.spread, cue.size, cue.life].every(Number.isFinite)) return;
    const count = Math.min(30, cue.count | 0);
    const life = Math.min(cue.life, 3);
    if (life <= 0 || cue.size <= 0) return;
    for (let i = 0; i < count; i++) {
      if (this.particles.length === 480) this.particles.shift();
      const angle = (Math.random() - 0.5) * cue.spread - Math.PI / 2;
      const speed = cue.speed * (0.45 + Math.random() * 0.55);
      this.particles.push({
        x: cue.x, y: cue.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        life, age: 0, size: Math.min(36, cue.size), color: cue.color,
      });
    }
  }

  draw(ctx: CanvasRenderingContext2D, dt: number): void {
    ctx.save();
    let live = 0;
    for (const particle of this.particles) {
      particle.age += dt;
      if (particle.age >= particle.life) continue;
      this.particles[live++] = particle;
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      particle.vy += 120 * dt;
      ctx.globalAlpha = 1 - particle.age / particle.life;
      ctx.fillStyle = '#fff';
      ctx.fillStyle = particle.color;
      ctx.fillRect(particle.x, particle.y, particle.size, particle.size);
    }
    this.particles.length = live;
    ctx.restore();
  }

  clear(): void {
    this.particles.length = 0;
  }
}
