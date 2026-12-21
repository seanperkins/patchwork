import { ALLOWED_DRAW_PROPS, CAPS, type DrawOp, type Player } from '@patchwork/shared';

const NUMERIC_DRAW_PROPS = new Set(['globalAlpha', 'lineWidth', 'shadowBlur']);

export class CtxRecorder {
  readonly ops: DrawOp[] = [];
  totalOps = 0;
  overflow = false;
  nonFinite = false;
  nonFiniteReason?: string;

  private readonly maxOps: number;
  private readonly props: Record<string, string | number> = {
    fillStyle: '#ffffff',
    strokeStyle: '#ffffff',
    globalAlpha: 1,
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '14px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
  };

  constructor(maxOps: number = CAPS.MAX_DRAW_OPS_PER_LAYER) {
    this.maxOps = maxOps;
  }

  private push(op: DrawOp): void {
    this.totalOps += 1;
    if (this.ops.length < this.maxOps) {
      this.ops.push(op);
    } else {
      this.overflow = true;
    }
  }

  private checkFinite(label: string, ...values: number[]): boolean {
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        this.nonFinite = true;
        this.nonFiniteReason ??= `Non-finite numeric argument in ctx.${label}`;
        return false;
      }
    }
    return true;
  }

  private setProp(prop: string, value: string | number): void {
    if (!ALLOWED_DRAW_PROPS.has(prop)) return;
    if (NUMERIC_DRAW_PROPS.has(prop)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        this.nonFinite = true;
        this.nonFiniteReason ??= `Non-finite value for ctx.${prop}`;
        return;
      }
      this.props[prop] = value;
      this.push({ op: 'set', prop, value });
      return;
    }
    const str = String(value);
    this.props[prop] = str;
    this.push({ op: 'set', prop, value: str });
  }

  get fillStyle(): string {
    return String(this.props.fillStyle);
  }
  set fillStyle(v: string) {
    this.setProp('fillStyle', v);
  }

  get strokeStyle(): string {
    return String(this.props.strokeStyle);
  }
  set strokeStyle(v: string) {
    this.setProp('strokeStyle', v);
  }

  get globalAlpha(): number {
    return Number(this.props.globalAlpha);
  }
  set globalAlpha(v: number) {
    this.setProp('globalAlpha', v);
  }

  get lineWidth(): number {
    return Number(this.props.lineWidth);
  }
  set lineWidth(v: number) {
    this.setProp('lineWidth', v);
  }

  get lineCap(): string {
    return String(this.props.lineCap);
  }
  set lineCap(v: string) {
    this.setProp('lineCap', v);
  }

  get lineJoin(): string {
    return String(this.props.lineJoin);
  }
  set lineJoin(v: string) {
    this.setProp('lineJoin', v);
  }

  get font(): string {
    return String(this.props.font);
  }
  set font(v: string) {
    this.setProp('font', v);
  }

  get textAlign(): string {
    return String(this.props.textAlign);
  }
  set textAlign(v: string) {
    this.setProp('textAlign', v);
  }

  get textBaseline(): string {
    return String(this.props.textBaseline);
  }
  set textBaseline(v: string) {
    this.setProp('textBaseline', v);
  }

  get shadowBlur(): number {
    return Number(this.props.shadowBlur);
  }
  set shadowBlur(v: number) {
    this.setProp('shadowBlur', v);
  }

  get shadowColor(): string {
    return String(this.props.shadowColor);
  }
  set shadowColor(v: string) {
    this.setProp('shadowColor', v);
  }

  save(): void {
    this.push({ op: 'save' });
  }
  restore(): void {
    this.push({ op: 'restore' });
  }
  translate(x: number, y: number): void {
    if (this.checkFinite('translate', x, y)) this.push({ op: 'translate', x, y });
  }
  rotate(angle: number): void {
    if (this.checkFinite('rotate', angle)) this.push({ op: 'rotate', angle });
  }
  scale(x: number, y: number): void {
    if (this.checkFinite('scale', x, y)) this.push({ op: 'scale', x, y });
  }
  beginPath(): void {
    this.push({ op: 'beginPath' });
  }
  closePath(): void {
    this.push({ op: 'closePath' });
  }
  moveTo(x: number, y: number): void {
    if (this.checkFinite('moveTo', x, y)) this.push({ op: 'moveTo', x, y });
  }
  lineTo(x: number, y: number): void {
    if (this.checkFinite('lineTo', x, y)) this.push({ op: 'lineTo', x, y });
  }
  arc(x: number, y: number, r: number, start: number, end: number, ccw?: boolean): void {
    if (this.checkFinite('arc', x, y, r, start, end)) {
      this.push({ op: 'arc', x, y, r, start, end, ccw: Boolean(ccw) });
    }
  }
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    start: number,
    end: number,
    ccw?: boolean,
  ): void {
    if (this.checkFinite('ellipse', x, y, rx, ry, rot, start, end)) {
      this.push({ op: 'ellipse', x, y, rx, ry, rot, start, end, ccw: Boolean(ccw) });
    }
  }
  rect(x: number, y: number, w: number, h: number): void {
    if (this.checkFinite('rect', x, y, w, h)) this.push({ op: 'rect', x, y, w, h });
  }
  roundRect(x: number, y: number, w: number, h: number, radii: number | number[] = 0): void {
    if (!this.checkFinite('roundRect', x, y, w, h)) return;
    if (Array.isArray(radii)) {
      if (!this.checkFinite('roundRect', ...radii)) return;
      this.push({ op: 'roundRect', x, y, w, h, radii: radii.slice() });
    } else {
      if (!this.checkFinite('roundRect', radii)) return;
      this.push({ op: 'roundRect', x, y, w, h, radii });
    }
  }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    if (this.checkFinite('quadraticCurveTo', cpx, cpy, x, y)) {
      this.push({ op: 'quadraticCurveTo', cpx, cpy, x, y });
    }
  }
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void {
    if (this.checkFinite('bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y)) {
      this.push({ op: 'bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y });
    }
  }
  fill(): void {
    this.push({ op: 'fill' });
  }
  stroke(): void {
    this.push({ op: 'stroke' });
  }
  clip(): void {
    this.push({ op: 'clip' });
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    if (this.checkFinite('fillRect', x, y, w, h)) this.push({ op: 'fillRect', x, y, w, h });
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    if (this.checkFinite('strokeRect', x, y, w, h)) this.push({ op: 'strokeRect', x, y, w, h });
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    if (this.checkFinite('clearRect', x, y, w, h)) this.push({ op: 'clearRect', x, y, w, h });
  }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    if (!this.checkFinite('fillText', x, y)) return;
    if (maxWidth !== undefined && !this.checkFinite('fillText', maxWidth)) return;
    this.push({ op: 'fillText', text: String(text), x, y, maxWidth });
  }
  strokeText(text: string, x: number, y: number, maxWidth?: number): void {
    if (!this.checkFinite('strokeText', x, y)) return;
    if (maxWidth !== undefined && !this.checkFinite('strokeText', maxWidth)) return;
    this.push({ op: 'strokeText', text: String(text), x, y, maxWidth });
  }
  setLineDash(segments: number[]): void {
    if (!Array.isArray(segments) || !this.checkFinite('setLineDash', ...segments)) return;
    this.push({ op: 'setLineDash', segments: segments.slice() });
  }
}

export interface RenderApi {
  readonly state: Record<string, unknown>;
  drawCircle(ctx: CtxRecorder, x: number, y: number, r: number, color: string): void;
  drawRoundedRect(
    ctx: CtxRecorder,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    color: string,
  ): void;
  drawText(
    ctx: CtxRecorder,
    text: string,
    x: number,
    y: number,
    opts?: { color?: string; size?: number; align?: string; baseline?: string; bold?: boolean },
  ): void;
  drawAvatar(ctx: CtxRecorder, player: Player): void;
}

export function createRenderApi(layerState: Record<string, unknown>): RenderApi {
  return {
    state: layerState,
    drawCircle(ctx, x, y, r, color) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    drawRoundedRect(ctx, x, y, w, h, r, color) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();
      ctx.restore();
    },
    drawText(ctx, text, x, y, opts) {
      ctx.save();
      const size = opts?.size ?? 16;
      const weight = opts?.bold ? 'bold ' : '';
      ctx.font = `${weight}${size}px sans-serif`;
      ctx.fillStyle = opts?.color ?? '#ffffff';
      if (opts?.align) ctx.textAlign = opts.align;
      if (opts?.baseline) ctx.textBaseline = opts.baseline;
      ctx.fillText(String(text), x, y);
      ctx.restore();
    },
    drawAvatar(ctx, player) {
      ctx.save();
      ctx.fillStyle = player.color || '#ffffff';
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.r || 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
  };
}

/**
 * Pure-JS CtxRecorder + render API source evaluated inside QuickJS-WASM
 * for Gate 2 render pre-flight with zero host JS references crossing the boundary.
 */
export const QUICKJS_CTX_RECORDER_SOURCE = `
function createCtxRecorder(maxOps) {
  let totalOps = 0;
  let overflow = false;
  let nonFinite = false;
  let nonFiniteReason = null;
  const props = {
    fillStyle: '#ffffff',
    strokeStyle: '#ffffff',
    globalAlpha: 1,
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '14px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)'
  };
  const numericProps = { globalAlpha: true, lineWidth: true, shadowBlur: true };

  function record() {
    totalOps += 1;
    if (totalOps > maxOps) overflow = true;
  }
  function check(label) {
    for (let i = 1; i < arguments.length; i++) {
      const v = arguments[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        nonFinite = true;
        if (!nonFiniteReason) nonFiniteReason = 'Non-finite argument in ctx.' + label;
        return false;
      }
    }
    return true;
  }

  const ctx = {
    save() { record(); },
    restore() { record(); },
    translate(x, y) { if (check('translate', x, y)) record(); },
    rotate(angle) { if (check('rotate', angle)) record(); },
    scale(x, y) { if (check('scale', x, y)) record(); },
    beginPath() { record(); },
    closePath() { record(); },
    moveTo(x, y) { if (check('moveTo', x, y)) record(); },
    lineTo(x, y) { if (check('lineTo', x, y)) record(); },
    arc(x, y, r, s, e) { if (check('arc', x, y, r, s, e)) record(); },
    ellipse(x, y, rx, ry, rot, s, e) { if (check('ellipse', x, y, rx, ry, rot, s, e)) record(); },
    rect(x, y, w, h) { if (check('rect', x, y, w, h)) record(); },
    roundRect(x, y, w, h, radii) {
      if (!check('roundRect', x, y, w, h)) return;
      if (radii === undefined) { record(); return; }
      if (Array.isArray(radii)) {
        for (let i = 0; i < radii.length; i++) {
          if (!check('roundRect', radii[i])) return;
        }
        record();
      } else if (check('roundRect', radii)) {
        record();
      }
    },
    quadraticCurveTo(cpx, cpy, x, y) { if (check('quadraticCurveTo', cpx, cpy, x, y)) record(); },
    bezierCurveTo(a, b, c, d, x, y) { if (check('bezierCurveTo', a, b, c, d, x, y)) record(); },
    fill() { record(); },
    stroke() { record(); },
    clip() { record(); },
    fillRect(x, y, w, h) { if (check('fillRect', x, y, w, h)) record(); },
    strokeRect(x, y, w, h) { if (check('strokeRect', x, y, w, h)) record(); },
    clearRect(x, y, w, h) { if (check('clearRect', x, y, w, h)) record(); },
    fillText(text, x, y, maxWidth) {
      if (!check('fillText', x, y)) return;
      if (maxWidth !== undefined && !check('fillText', maxWidth)) return;
      record();
    },
    strokeText(text, x, y, maxWidth) {
      if (!check('strokeText', x, y)) return;
      if (maxWidth !== undefined && !check('strokeText', maxWidth)) return;
      record();
    },
    setLineDash(segments) {
      if (!Array.isArray(segments)) { nonFinite = true; nonFiniteReason = 'setLineDash expects array'; return; }
      for (let i = 0; i < segments.length; i++) {
        if (!check('setLineDash', segments[i])) return;
      }
      record();
    }
  };

  const propNames = Object.keys(props);
  for (let i = 0; i < propNames.length; i++) {
    const key = propNames[i];
    Object.defineProperty(ctx, key, {
      enumerable: true,
      get() { return props[key]; },
      set(val) {
        if (numericProps[key]) {
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            nonFinite = true;
            if (!nonFiniteReason) nonFiniteReason = 'Non-finite value for ctx.' + key;
            return;
          }
          props[key] = val;
        } else {
          props[key] = String(val);
        }
        record();
      }
    });
  }

  return {
    ctx,
    getStats() { return { totalOps, overflow, nonFinite, nonFiniteReason }; }
  };
}

function createRenderApi(layerState) {
  return {
    state: layerState,
    drawCircle(ctx, x, y, r, color) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    },
    drawRoundedRect(ctx, x, y, w, h, r, color) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();
      ctx.restore();
    },
    drawText(ctx, text, x, y, opts) {
      ctx.save();
      const size = (opts && typeof opts.size === 'number') ? opts.size : 16;
      const weight = (opts && opts.bold) ? 'bold ' : '';
      ctx.font = weight + size + 'px sans-serif';
      ctx.fillStyle = (opts && opts.color) ? opts.color : '#ffffff';
      if (opts && opts.align) ctx.textAlign = opts.align;
      if (opts && opts.baseline) ctx.textBaseline = opts.baseline;
      ctx.fillText(String(text), x, y);
      ctx.restore();
    },
    drawAvatar(ctx, player) {
      if (!player) return;
      ctx.save();
      ctx.fillStyle = player.color || '#ffffff';
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.r || 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  };
}
`;
