export type DrawOp =
  | { op: 'set'; prop: string; value: string | number }
  | { op: 'save' }
  | { op: 'restore' }
  | { op: 'translate'; x: number; y: number }
  | { op: 'rotate'; angle: number }
  | { op: 'scale'; x: number; y: number }
  | { op: 'beginPath' }
  | { op: 'closePath' }
  | { op: 'moveTo'; x: number; y: number }
  | { op: 'lineTo'; x: number; y: number }
  | {
      op: 'arc';
      x: number;
      y: number;
      r: number;
      start: number;
      end: number;
      ccw?: boolean;
    }
  | {
      op: 'ellipse';
      x: number;
      y: number;
      rx: number;
      ry: number;
      rot: number;
      start: number;
      end: number;
      ccw?: boolean;
    }
  | { op: 'rect'; x: number; y: number; w: number; h: number }
  | {
      op: 'roundRect';
      x: number;
      y: number;
      w: number;
      h: number;
      radii: number | number[];
    }
  | { op: 'quadraticCurveTo'; cpx: number; cpy: number; x: number; y: number }
  | {
      op: 'bezierCurveTo';
      cp1x: number;
      cp1y: number;
      cp2x: number;
      cp2y: number;
      x: number;
      y: number;
    }
  | { op: 'fill' }
  | { op: 'stroke' }
  | { op: 'clip' }
  | { op: 'fillRect'; x: number; y: number; w: number; h: number }
  | { op: 'strokeRect'; x: number; y: number; w: number; h: number }
  | { op: 'clearRect'; x: number; y: number; w: number; h: number }
  | { op: 'fillText'; text: string; x: number; y: number; maxWidth?: number }
  | { op: 'strokeText'; text: string; x: number; y: number; maxWidth?: number }
  | { op: 'setLineDash'; segments: number[] };

export const ALLOWED_DRAW_PROPS = new Set([
  'fillStyle',
  'strokeStyle',
  'globalAlpha',
  'lineWidth',
  'lineCap',
  'lineJoin',
  'font',
  'textAlign',
  'textBaseline',
  'shadowBlur',
  'shadowColor',
]);
