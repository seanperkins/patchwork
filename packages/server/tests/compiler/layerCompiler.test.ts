import { describe, expect, it } from 'vitest';
import { CAPS } from '@patchwork/shared';
import { LayerCompileError, compileLayerSource, stripJsComments } from '../../src/compiler/index.js';

const FULL_LAYER = `
// A full test layer comment that must not appear in clientCode
/* block comment with secret note */
export const meta = {
  title: "Test Bouncers",
  summary: "Spawns glowing bouncy orbs every second.",
  tags: ["orbs", "physics"],
};

const MAX_ORBS = 5;

export function setup(world, api) {
  api.state.timer = 0;
}

export function beforeMove(world, dt, inputs, api) {
  // noop
}

export function update(world, dt, inputs, api) {
  api.state.timer = (api.state.timer || 0) + dt;
  if (api.state.timer >= 1 && world.entities.length < MAX_ORBS) {
    api.state.timer = 0;
    api.spawn({ kind: 'orb', x: 100, y: 100, r: 12, color: '#0ff' });
  }
}

export function renderBg(ctx, world, local, api) {
  ctx.fillStyle = 'rgba(0,0,0,0.05)';
  ctx.fillRect(0, 0, local.width, local.height);
}

export function render(ctx, world, local, api) {
  api.drawCircle(ctx, 100, 100, 12, '#0ff');
}

export function cleanup(world, api) {
  // cleanup
}
`;

describe('compileLayerSource — valid modules', () => {
  it('compiles a full layer into serverCode (CJS), clientCode (ESM stripped), and renderTestCode (CJS)', async () => {
    const compiled = await compileLayerSource(FULL_LAYER);
    expect(compiled.exports).toEqual({
      hasMeta: true,
      hasSetup: true,
      hasBeforeMove: true,
      hasUpdate: true,
      hasRenderBg: true,
      hasRender: true,
      hasCleanup: true,
    });
    expect(compiled.meta).toEqual({
      title: 'Test Bouncers',
      summary: 'Spawns glowing bouncy orbs every second.',
      tags: ['orbs', 'physics'],
    });

    // clientCode is ESM, stripped of meta, server hooks, and comments
    expect(compiled.clientCode).not.toContain('Test Bouncers');
    expect(compiled.clientCode).not.toContain('secret note');
    expect(compiled.clientCode).not.toContain('A full test layer comment');
    expect(compiled.clientCode).not.toContain('api.spawn');
    expect(compiled.clientCode).not.toContain('beforeMove');
    expect(compiled.clientCode).toContain('renderBg');
    expect(compiled.clientCode).toContain('render');

    // serverCode and renderTestCode are CJS
    expect(compiled.serverCode).toContain('exports');
    expect(compiled.renderTestCode).toContain('exports');
  });

  it('compiles update-only, render-only, and empty modules cleanly via dynamic virtual entries', async () => {
    const updateOnly = await compileLayerSource(`
      export function update(world, dt, inputs, api) {
        api.state.ticks = (api.state.ticks || 0) + 1;
      }
    `);
    expect(updateOnly.exports.hasUpdate).toBe(true);
    expect(updateOnly.exports.hasRender).toBe(false);
    expect(updateOnly.exports.hasRenderBg).toBe(false);
    expect(updateOnly.clientCode.trim()).not.toBe('');

    const renderOnly = await compileLayerSource(`
      export function render(ctx, world, local, api) {
        api.drawCircle(ctx, 10, 10, 5, '#fff');
      }
    `);
    expect(renderOnly.exports.hasRender).toBe(true);
    expect(renderOnly.exports.hasUpdate).toBe(false);

    const emptyMod = await compileLayerSource(`export {};`);
    expect(emptyMod.exports).toEqual({
      hasMeta: false,
      hasSetup: false,
      hasBeforeMove: false,
      hasUpdate: false,
      hasRenderBg: false,
      hasRender: false,
      hasCleanup: false,
    });
  });

  it('allows shadowed ordinary locals named top/parent/self/window and entity.ownerId === p.id', async () => {
    const source = `
      export function update(world, dt, inputs, api) {
        const top = world.arena.height - 10;
        const parent = 42;
        for (const p of Object.values(world.players)) {
          const owned = world.entities.filter((e) => e.ownerId === p.id && p.y < top);
          if (owned.length === 0 && parent > 0) {
            const other = world.entities.find((a) => a.id !== p.id);
            if (other) api.state.found = true;
          }
        }
      }
    `;
    const compiled = await compileLayerSource(source);
    expect(compiled.exports.hasUpdate).toBe(true);
  });

  it('sanitizes meta title <= 60 chars and summary <= 160 chars', async () => {
    const longTitle = 'T'.repeat(90);
    const longSummary = 'S'.repeat(250);
    const compiled = await compileLayerSource(`
      export const meta = {
        title: ${JSON.stringify(longTitle)},
        summary: ${JSON.stringify(longSummary)},
        tags: ["a", 123, "b"],
      };
    `);
    expect(compiled.meta.title).toHaveLength(60);
    expect(compiled.meta.summary).toHaveLength(160);
    expect(compiled.meta.tags).toEqual(['a', 'b']);
  });
});

describe('compileLayerSource — rejections', () => {
  const rejectedCases: Array<[string, string]> = [
    [
      'source > 16 KB',
      `export const big = "${'a'.repeat(CAPS.MAX_LAYER_SOURCE_BYTES + 10)}";`,
    ],
    ['ImportDeclaration', `import x from 'node:fs'; export function update() { return x; }`],
    ['ImportExpression', `export function update() { return import('node:fs'); }`],
    ['ExportAllDeclaration', `export * from 'node:fs';`],
    ['WithStatement', `export function update(world) { with (world) { return tick; } }`],
    ['DebuggerStatement', `export function update() { debugger; }`],
    ['async exported hook', `export async function update() {}`],
    ['generator exported hook', `export function* update() { yield 1; }`],
    ['mutable top-level let', `let counter = 0; export function update() { counter++; }`],
    ['mutable top-level var', `var counter = 0; export function update() { counter++; }`],
    ['literal p.name comparison', `export function update(w) { for (const p of Object.values(w.players)) { if (p.name === 'Sean') {} } }`],
    ['literal p.id comparison', `export function update(w) { for (const p of Object.values(w.players)) { if ('p1' === p.id) {} } }`],
    ['Unicode-escaped window', `export function update() { return win\\u0064ow; }`],
    ['dot constructor access', `export function update(w, dt, i, api) { return api.spawn.constructor; }`],
    ['dot __proto__ access', `export function update(w) { return w.__proto__; }`],
    ['dot prototype access', `export function update() { return Object.prototype; }`],
    ['computed string constructor access', `export function update(w, dt, i, api) { return api.spawn['constructor']; }`],
    ['folded computed constructor access', `export function update(w, dt, i, api) { return api.spawn['constr' + 'uctor']; }`],
    ['dynamic computed member call expression', `export function update(w, dt, i, api) { const k = 'spawn'; return api[k](); }`],
    ['while (true) infinite loop', `export function update() { while (true) {} }`],
    ['while (1) infinite loop', `export function update() { while (1) {} }`],
    ['for (;;) infinite loop', `export function update() { for (;;) {} }`],
    ['do {} while (true) infinite loop', `export function update() { do {} while (true); }`],
    ['unresolved process', `export function update() { return process.env; }`],
    ['unresolved fetch', `export function update() { return fetch('https://x'); }`],
    ['unresolved eval', `export function update() { return eval('1'); }`],
    ['unresolved Function', `export function update() { return Function('return 1'); }`],
    ['unresolved globalThis', `export function update() { return globalThis; }`],
    ['unresolved window', `export function update() { return window; }`],
    ['unresolved self', `export function update() { return self; }`],
    ['unresolved top', `export function update() { return top; }`],
    ['unresolved document', `export function update() { return document; }`],
    ['unresolved WebSocket', `export function update() { return WebSocket; }`],
    ['unresolved Reflect', `export function update() { return Reflect; }`],
    ['unresolved Proxy', `export function update() { return Proxy; }`],
    ['unresolved setTimeout', `export function update() { return setTimeout(() => {}, 0); }`],
    ['re-exported forbidden global', `export { window as render };`],
    ['destructuring constructor', `export function update(){ const { constructor: F } = () => 0; return F('return globalThis')(); }`],
    ['param destructuring constructor', `export function update({ constructor: F }) { return F; }`],
    ['top-level var in block', `{ var counter = 0; } export function update(){ counter++; }`],
    ['top-level var in if', `if (1) { var c2 = 0; } export function update(){ c2++; }`],
    ['top-level var in for', `for (var k = 0; k < 1; k++) {} export function update(){ k++; }`],
    ['reassigning top-level function', `function store(){} export function update(){ store = (store|0)+1; }`],
    ['export async function before decl', `export { f as update }; async function f(){}`],
    ['aliased async arrow export', `const a = async () => {}; export const update = a;`],
    ['ternary hook export', `export const update = 1 ? async () => {} : null;`],
    ['optional chaining p?.name', `export function update(w) { for (const p of Object.values(w.players)) { if (p?.name === 'bob') {} } }`],
    ['optional chaining p?.id', `export function update(w) { for (const p of Object.values(w.players)) { if (p?.id === 'p1') {} } }`],
    ['worker postMessage in render', `export function render(){ postMessage({type:'frame',ops:[]}); }`],
    ['worker onmessage in render', `export function render(){ return onmessage; }`],
    ['worker addEventListener in render', `export function render(){ addEventListener('message', () => {}); }`],
    ['worker close in render', `export function render(){ close(); }`],
    ['worker importScripts in render', `export function render(){ importScripts('x.js'); }`],
    ['assignment destructuring constructor', `export function update(w, dt, i, api){ let C; ({ constructor: C } = api.spawn); return C; }`],
    ['for-of destructuring constructor', `export function update(arr){ for (const { constructor: C } of arr) { return C; } }`],
    ['catch destructuring constructor', `export function update(){ try { throw () => 0; } catch ({ constructor: C }) { return C; } }`],
    ['destructuring __proto__', `export function update(){ const { __proto__: P } = {}; P.polluted = 1; }`],
    ['bare this in function', `function g() { return this; } export function update() { return g(); }`],
    ['bare this in arrow', `export function update() { return (() => this)(); }`],
    ['optional-chained computed call', `export function update(w, dt, i, api){ const k = 'spawn'; return (api.spawn?.[k])(); }`],
    ['new computed member expression', `export function update(w, dt, i, api){ const k = 'spawn'; return new api.spawn[k](); }`],
    ['tagged template computed call', `export function update(w, dt, i, api){ const k = 'spawn'; return api.spawn[k]\`x\`; }`],
    ['two-hop async alias re-export', `const a = async () => 1; const u = a; export { u as update };`],
    ['non-literal Object.freeze meta', `export const meta = Object.freeze({ title: "SECRET", tags: [] }); export function render() {}`],
    ['computed meta title', `export const meta = { title: ["SEC", "RET"].join(""), tags: [] }; export function render() {}`],
    ['unsupported meta property', `export const meta = { title: "Ok", authorNote: "SECRET" }; export function render() {}`],
    ['1000-deep member chain', `export function update(a) { return a${'.b'.repeat(1000)}; }`],
    ['3500 chained unary +a', `export function update(a) { return ${'+'.repeat(3500)}a; }`],
    ['reassigning top-level class', `class S {} export function update(){ S = (typeof S === 'number' ? S : 0) + 1; return S; }`],
    ['Object.getOwnPropertyDescriptor constructor escape', `export function update(){ const F = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(()=>0), 'constructor').value; return F('return this')(); }`],
    ['Object.getPrototypeOf call', `export function update(){ return Object.getPrototypeOf({}); }`],
    ['Object.defineProperty call', `export function update(o){ return Object.defineProperty(o, 'x', { value: 1 }); }`],
    ['folded constructor string literal', `export function update(){ return 'con' + 'structor'; }`],
    ['top-level non-declaration statement', `const T = []; for (let i = 0; i < 3; i++) T.push(i); export function render() {}`],
  ];

  for (const [label, src] of rejectedCases) {
    it(`rejects ${label}`, async () => {
      await expect(compileLayerSource(src)).rejects.toThrow(LayerCompileError);
    });
  }
});

describe('compileLayerSource — strict mode, secret stripping, and sync aliases', () => {
  it('emits strict-mode CJS prologue for serverCode and renderTestCode', async () => {
    const compiled = await compileLayerSource(`
      export function update() {
        return 42;
      }
      export function render() {}
    `);
    expect(compiled.serverCode.trimStart().startsWith('"use strict";')).toBe(true);
    expect(compiled.renderTestCode.trimStart().startsWith('"use strict";')).toBe(true);
    const mod = { exports: {} as { update?: () => number } };
    const run = new Function('exports', 'module', compiled.serverCode);
    run(mod.exports, mod);
    expect(mod.exports.update?.()).toBe(42);
  });

  it('strips server-only declarations (including impure Object.freeze) from clientCode', async () => {
    const compiled = await compileLayerSource(`
      export const meta = { title: "SECRET_TITLE", summary: "SECRET_SUMMARY", tags: ["secret"] };
      const CFG = Object.freeze({ trap: "SECRET_TRAP" });
      const PALETTE = { main: "#0ff" };
      export function update(w, dt, i, api) {
        api.state.x = CFG.trap;
      }
      export function render(ctx) {
        helper(ctx);
      }
      function helper(ctx) {
        ctx.fillStyle = PALETTE.main;
      }
    `);
    expect(compiled.clientCode).not.toContain('SECRET_TITLE');
    expect(compiled.clientCode).not.toContain('SECRET_SUMMARY');
    expect(compiled.clientCode).not.toContain('SECRET_TRAP');
    expect(compiled.clientCode).not.toContain('CFG');
    expect(compiled.clientCode).toContain('#0ff');
    expect(compiled.clientCode).toContain('helper');
  });

  it('allows hoisted sync function re-exports, class this, and local var inside hooks', async () => {
    const compiled = await compileLayerSource(`
      export { helper as update };
      class Counter {
        constructor(v) { this.v = v; }
        get() { return this.v; }
      }
      function helper() {
        var local = new Counter(1).get();
        return local;
      }
    `);
    expect(compiled.exports.hasUpdate).toBe(true);
  });
});

describe('stripJsComments', () => {
  it('strips line and block comments without mangling string literals containing // or /*', () => {
    const src = [
      '// leading comment',
      'const url = "https://example.com/*not-a-comment*/"; /* trailing */',
      "const path = '//also-not-a-comment'; // real comment",
      'const tpl = `http://test.local/a/*b*/`;',
    ].join('\n');

    const stripped = stripJsComments(src);
    expect(stripped).not.toContain('leading comment');
    expect(stripped).not.toContain('trailing');
    expect(stripped).not.toContain('real comment');
    expect(stripped).toContain('"https://example.com/*not-a-comment*/"');
    expect(stripped).toContain("'//also-not-a-comment'");
    expect(stripped).toContain('`http://test.local/a/*b*/`');
  });
});
