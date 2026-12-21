/**
 * Pure-JS CtxRecorder + render API source evaluated inside QuickJS-WASM
 * for Gate 2 render pre-flight with zero host JS references crossing the boundary.
 */
export const QUICKJS_CTX_RECORDER_SOURCE = `
const _recObjectKeys = Object.keys;
const _recObjectDefineProperty = Object.defineProperty;
const _recArrayIsArray = Array.isArray;
const _recNumberIsFinite = Number.isFinite;
const _recString = String;
const _recTwoPi = Math.PI * 2;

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
      if (typeof v !== 'number' || !_recNumberIsFinite(v)) {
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
      if (_recArrayIsArray(radii)) {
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
      if (!_recArrayIsArray(segments)) { nonFinite = true; nonFiniteReason = 'setLineDash expects array'; return; }
      for (let i = 0; i < segments.length; i++) {
        if (!check('setLineDash', segments[i])) return;
      }
      record();
    }
  };

  const propNames = _recObjectKeys(props);
  for (let i = 0; i < propNames.length; i++) {
    const key = propNames[i];
    _recObjectDefineProperty(ctx, key, {
      enumerable: true,
      get() { return props[key]; },
      set(val) {
        if (numericProps[key]) {
          if (typeof val !== 'number' || !_recNumberIsFinite(val)) {
            nonFinite = true;
            if (!nonFiniteReason) nonFiniteReason = 'Non-finite value for ctx.' + key;
            return;
          }
          props[key] = val;
        } else {
          props[key] = _recString(val);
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
      ctx.arc(x, y, r, 0, _recTwoPi);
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
      ctx.fillText(_recString(text), x, y);
      ctx.restore();
    },
    drawAvatar(ctx, player) {
      if (!player) return;
      ctx.save();
      ctx.fillStyle = player.color || '#ffffff';
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.r || 20, 0, _recTwoPi);
      ctx.fill();
      ctx.restore();
    }
  };
}
`;
