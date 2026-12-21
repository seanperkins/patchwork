import * as acorn from 'acorn';
import type { LayerMeta } from '@patchwork/shared';

export class LayerCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayerCompileError';
  }
}

export const HOOK_NAMES = [
  'meta',
  'setup',
  'beforeMove',
  'update',
  'renderBg',
  'render',
  'cleanup',
] as const;

export type HookName = (typeof HOOK_NAMES)[number];

export interface PreBundleResult {
  presentExports: Set<HookName>;
  meta: LayerMeta;
  clientSource: string;
}

export const FORBIDDEN_GLOBALS = new Set([
  'process',
  'require',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'eval',
  'Function',
  'globalThis',
  'global',
  'window',
  'self',
  'top',
  'parent',
  'frames',
  'document',
  'navigator',
  'location',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'caches',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'AudioContext',
  'WebAssembly',
  'Reflect',
  'Proxy',
  'Buffer',
  'SharedArrayBuffer',
  'Atomics',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'postMessage',
  'onmessage',
  'onmessageerror',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'close',
  'importScripts',
]);

const FORBIDDEN_PROPS = new Set(['constructor', '__proto__', 'prototype']);
// Runtime-constructed strings are outside static AST reach and contained by QuickJS-WASM (invariant 1).
const FORBIDDEN_OBJECT_METHODS = new Set([
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'getPrototypeOf',
  'setPrototypeOf',
  'defineProperty',
  'defineProperties',
]);
const TARGETED_PLAYER_PROPS = new Set(['name', 'id']);
const EQUALITY_OPS = new Set(['===', '!==', '==', '!=']);
const HOOK_SET = new Set<string>(HOOK_NAMES);

type AnyNode = acorn.AnyNode & { [key: string]: unknown };

function evalConstString(node: AnyNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral') {
    const exprs = node.expressions as AnyNode[];
    const quasis = node.quasis as Array<{ value: { cooked?: string | null } }>;
    if (exprs.length === 0 && quasis.length === 1 && typeof quasis[0].value.cooked === 'string') {
      return quasis[0].value.cooked;
    }
    return null;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = evalConstString(node.left as AnyNode);
    const right = evalConstString(node.right as AnyNode);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function isAlwaysTruthy(node: AnyNode | null | undefined): boolean {
  if (!node) return true;
  if (node.type === 'Literal') {
    return Boolean(node.value);
  }
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const arg = node.argument as AnyNode;
    if (arg.type === 'Literal') return !arg.value;
  }
  return false;
}

function sanitizePlainText(text: string, maxLen: number): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function validateStaticMetaObject(metaInit: AnyNode | null): LayerMeta {
  if (!metaInit || metaInit.type !== 'ObjectExpression') {
    throw new LayerCompileError('Exported meta must be a static object literal.');
  }

  let title = 'Untitled Mutation';
  let summary = '';
  const tags: string[] = [];

  for (const prop of metaInit.properties as AnyNode[]) {
    if (
      prop.type !== 'Property' ||
      prop.computed ||
      prop.method ||
      prop.shorthand ||
      prop.kind !== 'init'
    ) {
      throw new LayerCompileError('Exported meta must contain only static literal properties.');
    }
    const key = prop.key as AnyNode;
    const keyName =
      key.type === 'Identifier'
        ? (key.name as string)
        : key.type === 'Literal' && typeof key.value === 'string'
          ? key.value
          : null;
    if (!keyName || (keyName !== 'title' && keyName !== 'summary' && keyName !== 'tags')) {
      throw new LayerCompileError(
        `Exported meta contains unsupported property '${keyName ?? 'unknown'}'.`,
      );
    }

    if (keyName === 'title') {
      const val = evalConstString(prop.value as AnyNode);
      if (val === null) {
        throw new LayerCompileError('meta.title must be a static string literal.');
      }
      const cleaned = sanitizePlainText(val, 60);
      if (cleaned.length > 0) title = cleaned;
    } else if (keyName === 'summary') {
      const val = evalConstString(prop.value as AnyNode);
      if (val === null) {
        throw new LayerCompileError('meta.summary must be a static string literal.');
      }
      summary = sanitizePlainText(val, 160);
    } else {
      const arr = prop.value as AnyNode;
      if (arr.type !== 'ArrayExpression') {
        throw new LayerCompileError('meta.tags must be a static array of string literals.');
      }
      for (const el of arr.elements as Array<AnyNode | null>) {
        if (!el || el.type === 'SpreadElement') {
          throw new LayerCompileError('meta.tags must contain only static string literals.');
        }
        const val = evalConstString(el);
        if (val !== null) {
          if (tags.length < 10) {
            const cleaned = sanitizePlainText(val, 24);
            if (cleaned.length > 0) tags.push(cleaned);
          }
          continue;
        }
        if (el.type !== 'Literal') {
          throw new LayerCompileError('meta.tags must contain only static string literals.');
        }
      }
    }
  }

  return { title, summary, tags };
}

function extractMetaFromAst(ast: AnyNode): LayerMeta {
  const defaultMeta: LayerMeta = { title: 'Untitled Mutation', summary: '', tags: [] };
  const body = ast.body as AnyNode[];
  let metaExported = false;
  let metaInit: AnyNode | null = null;

  for (const stmt of body) {
    if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
      const decl = stmt.declaration as AnyNode;
      if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations as AnyNode[]) {
          const id = d.id as AnyNode;
          if (id.type === 'Identifier' && id.name === 'meta') {
            metaExported = true;
            metaInit = (d.init as AnyNode | null) ?? null;
          }
        }
      }
    }
  }

  if (!metaExported) {
    let exportedLocal: string | null = null;
    for (const stmt of body) {
      if (stmt.type === 'ExportNamedDeclaration' && !stmt.declaration && stmt.specifiers) {
        for (const spec of stmt.specifiers as AnyNode[]) {
          const exp = spec.exported as AnyNode;
          const loc = spec.local as AnyNode;
          if (exp.type === 'Identifier' && exp.name === 'meta' && loc.type === 'Identifier') {
            metaExported = true;
            exportedLocal = loc.name as string;
          }
        }
      }
    }
    if (exportedLocal) {
      for (const stmt of body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const d of stmt.declarations as AnyNode[]) {
            const id = d.id as AnyNode;
            if (id.type === 'Identifier' && id.name === exportedLocal) {
              metaInit = (d.init as AnyNode | null) ?? null;
            }
          }
        }
      }
    }
  }

  if (!metaExported) return defaultMeta;
  return validateStaticMetaObject(metaInit);
}

function getMemberPropertyName(node: AnyNode): string | null {
  let cur: AnyNode = node;
  while (cur.type === 'ChainExpression') {
    cur = cur.expression as AnyNode;
  }
  if (cur.type !== 'MemberExpression') return null;
  if (!cur.computed) {
    const prop = cur.property as AnyNode;
    return prop.type === 'Identifier' ? (prop.name as string) : null;
  }
  return evalConstString(cur.property as AnyNode);
}

function getPropertyKeyName(prop: AnyNode): string | null {
  const key = prop.key as AnyNode;
  if (!prop.computed) {
    if (key.type === 'Identifier') return key.name as string;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  return evalConstString(key);
}

function walkAll(node: unknown, visit: (n: AnyNode) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAll(item, visit);
    return;
  }
  const n = node as AnyNode;
  if (typeof n.type !== 'string') return;
  visit(n);
  for (const key of Object.keys(n)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    const child = n[key];
    if (child && typeof child === 'object') {
      walkAll(child, visit);
    }
  }
}

function isAsyncOrGeneratorFn(node: AnyNode | null | undefined): boolean {
  if (!node) return false;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return Boolean(node.async || node.generator);
  }
  return false;
}

function rejectTopLevelVar(node: AnyNode | null | undefined): void {
  if (!node) return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  ) {
    return;
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    throw new LayerCompileError(
      "Mutable top-level 'var' bindings are forbidden; store persistent state in api.state.",
    );
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === 'object' && typeof (item as AnyNode).type === 'string') {
          rejectTopLevelVar(item as AnyNode);
        }
      }
    } else if (child && typeof child === 'object' && typeof (child as AnyNode).type === 'string') {
      rejectTopLevelVar(child as AnyNode);
    }
  }
}

function resolveTopLevelDecl(
  node: AnyNode | null | undefined,
  decls: Map<string, AnyNode>,
  seen = new Set<string>(),
): AnyNode | null {
  if (!node) return null;
  if (node.type === 'Identifier') {
    const name = node.name as string;
    if (seen.has(name)) return null;
    seen.add(name);
    return resolveTopLevelDecl(decls.get(name), decls, seen);
  }
  return node;
}

function assertSyncHook(
  hookName: HookName,
  node: AnyNode | null | undefined,
  decls: Map<string, AnyNode>,
): void {
  if (hookName === 'meta') return;
  const resolved = resolveTopLevelDecl(node, decls);
  if (
    !resolved ||
    (resolved.type !== 'FunctionDeclaration' &&
      resolved.type !== 'FunctionExpression' &&
      resolved.type !== 'ArrowFunctionExpression')
  ) {
    throw new LayerCompileError(
      `Exported hook '${hookName}' must be a synchronous function or arrow expression.`,
    );
  }
  if (isAsyncOrGeneratorFn(resolved)) {
    throw new LayerCompileError(`Exported hook '${hookName}' must be synchronous and non-generator.`);
  }
}

export function stripJsComments(source: string): string {
  const ranges: Array<{ start: number; end: number; block: boolean }> = [];
  try {
    const tokens = acorn.tokenizer(source, {
      ecmaVersion: 2022,
      sourceType: 'module',
      onComment: (block, _text, start, end) => {
        ranges.push({ start, end, block });
      },
    });
    while (tokens.getToken().type !== acorn.tokTypes.eof) {
    }
  } catch {
    return source;
  }

  if (ranges.length === 0) return source;
  let result = '';
  let cursor = 0;
  for (const r of ranges) {
    result += source.slice(cursor, r.start);
    if (r.block) {
      const newlines = source.slice(r.start, r.end).match(/\n/g);
      result += newlines ? newlines.join('') : ' ';
    }
    cursor = r.end;
  }
  result += source.slice(cursor);
  return result;
}

function wrapRangeError<T>(fn: () => T, label: string): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof RangeError) {
      throw new LayerCompileError(`[${label}] AST nesting limit exceeded.`);
    }
    throw err;
  }
}

export function runPreBundleGuard(source: string): PreBundleResult {
  return wrapRangeError(() => runPreBundleGuardInner(source), 'pre-bundle');
}

function runPreBundleGuardInner(source: string): PreBundleResult {
  let ast: AnyNode;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 2022,
      sourceType: 'module',
    }) as unknown as AnyNode;
  } catch (err) {
    throw new LayerCompileError(`Syntax error: ${(err as Error).message}`);
  }

  const presentExports = new Set<HookName>();
  const topLevelDecls = new Map<string, AnyNode>();
  const body = ast.body as AnyNode[];

  // Pass 1: reject top-level imports/re-exports/mutable bindings and collect all top-level declarations (hoisting)
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') {
      throw new LayerCompileError('Import declarations are forbidden in turn layers.');
    }
    if (stmt.type === 'ExportAllDeclaration') {
      throw new LayerCompileError('export * declarations are forbidden in turn layers.');
    }
    if (stmt.type === 'VariableDeclaration') {
      if (stmt.kind === 'let' || stmt.kind === 'var') {
        throw new LayerCompileError(
          `Mutable top-level '${stmt.kind}' bindings are forbidden; store persistent state in api.state.`,
        );
      }
      for (const d of stmt.declarations as AnyNode[]) {
        const id = d.id as AnyNode;
        if (id.type === 'Identifier' && d.init) {
          topLevelDecls.set(id.name as string, d.init as AnyNode);
        }
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      const id = stmt.id as AnyNode;
      topLevelDecls.set(id.name as string, stmt);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.source) {
        throw new LayerCompileError('Re-exporting from external modules is forbidden.');
      }
      if (stmt.declaration) {
        const decl = stmt.declaration as AnyNode;
        if (decl.type === 'VariableDeclaration') {
          if (decl.kind === 'let' || decl.kind === 'var') {
            throw new LayerCompileError(
              `Mutable top-level 'export ${decl.kind}' bindings are forbidden; store persistent state in api.state.`,
            );
          }
          for (const d of decl.declarations as AnyNode[]) {
            const id = d.id as AnyNode;
            if (id.type === 'Identifier' && d.init) {
              topLevelDecls.set(id.name as string, d.init as AnyNode);
            }
          }
        } else if (decl.type === 'FunctionDeclaration' && decl.id) {
          const id = decl.id as AnyNode;
          topLevelDecls.set(id.name as string, decl);
        }
      }
    } else if (stmt.type === 'ClassDeclaration') {
      continue;
    } else if (stmt.type === 'EmptyStatement') {
      continue;
    } else {
      rejectTopLevelVar(stmt);
      throw new LayerCompileError(
        'Top-level statements other than declarations and exports are forbidden in turn layers.',
      );
    }
  }

  // Pass 2: validate exported hooks against the complete top-level declaration map
  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration') continue;
    if (stmt.declaration) {
      const decl = stmt.declaration as AnyNode;
      if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations as AnyNode[]) {
          const id = d.id as AnyNode;
          if (id.type === 'Identifier') {
            const name = id.name as string;
            if (HOOK_SET.has(name)) {
              presentExports.add(name as HookName);
              assertSyncHook(name as HookName, d.init as AnyNode, topLevelDecls);
            }
          }
        }
      } else if (decl.type === 'FunctionDeclaration' && decl.id) {
        const id = decl.id as AnyNode;
        const name = id.name as string;
        if (HOOK_SET.has(name)) {
          presentExports.add(name as HookName);
          assertSyncHook(name as HookName, decl, topLevelDecls);
        }
      }
    }
    if (stmt.specifiers) {
      for (const spec of stmt.specifiers as AnyNode[]) {
        const exp = spec.exported as AnyNode;
        const loc = spec.local as AnyNode;
        const expName = exp.type === 'Identifier' ? (exp.name as string) : null;
        const locName = loc.type === 'Identifier' ? (loc.name as string) : null;
        if (expName && HOOK_SET.has(expName)) {
          presentExports.add(expName as HookName);
          assertSyncHook(
            expName as HookName,
            locName ? topLevelDecls.get(locName) : null,
            topLevelDecls,
          );
        }
      }
    }
  }

  walkAll(ast, (node) => {
    if (node.type === 'ImportExpression') {
      throw new LayerCompileError('Dynamic import() is forbidden in turn layers.');
    }
    if (node.type === 'WithStatement') {
      throw new LayerCompileError('with statements are forbidden in turn layers.');
    }
    if (node.type === 'DebuggerStatement') {
      throw new LayerCompileError('debugger statements are forbidden in turn layers.');
    }
    if (node.type === 'ObjectPattern') {
      for (const prop of node.properties as AnyNode[]) {
        if (prop.type !== 'Property') continue;
        const keyName = getPropertyKeyName(prop);
        if (keyName !== null && FORBIDDEN_PROPS.has(keyName)) {
          throw new LayerCompileError(`Destructuring key '${keyName}' is forbidden.`);
        }
      }
    }
    if (node.type === 'BinaryExpression' && EQUALITY_OPS.has(node.operator as string)) {
      const leftProp = getMemberPropertyName(node.left as AnyNode);
      const rightProp = getMemberPropertyName(node.right as AnyNode);
      const leftLit = evalConstString(node.left as AnyNode);
      const rightLit = evalConstString(node.right as AnyNode);
      if (
        (leftProp !== null && TARGETED_PLAYER_PROPS.has(leftProp) && rightLit !== null) ||
        (rightProp !== null && TARGETED_PLAYER_PROPS.has(rightProp) && leftLit !== null)
      ) {
        throw new LayerCompileError(
          'Comparing .name or .id against a string literal is forbidden for player fairness.',
        );
      }
    }
    if (node.type === 'SwitchStatement') {
      const discProp = getMemberPropertyName(node.discriminant as AnyNode);
      if (discProp !== null && TARGETED_PLAYER_PROPS.has(discProp)) {
        for (const c of node.cases as AnyNode[]) {
          if (c.test && evalConstString(c.test as AnyNode) !== null) {
            throw new LayerCompileError(
              'Switching on .name or .id with string literals is forbidden for player fairness.',
            );
          }
        }
      }
    }
  });

  checkNode(ast, createScope(null, true, false), 'pre-bundle');

  const meta = extractMetaFromAst(ast);
  const clientSource = extractClientSourceFromAst(ast, source);
  return { presentExports, meta, clientSource };
}

interface Scope {
  parent: Scope | null;
  bindings: Set<string>;
  immutableBindings: Set<string>;
  isFunction: boolean;
  allowThis: boolean;
}

function createScope(
  parent: Scope | null,
  isFunction: boolean,
  allowThis = parent?.allowThis ?? false,
): Scope {
  return {
    parent,
    bindings: new Set<string>(),
    immutableBindings: new Set<string>(),
    isFunction,
    allowThis,
  };
}

function isTopLevelImmutableBinding(scope: Scope, name: string): boolean {
  let cur: Scope | null = scope;
  while (cur) {
    if (cur.bindings.has(name)) {
      return cur.parent === null && cur.immutableBindings.has(name);
    }
    cur = cur.parent;
  }
  return false;
}

function nearestFunctionScope(scope: Scope): Scope {
  let cur: Scope | null = scope;
  while (cur && !cur.isFunction) cur = cur.parent;
  return cur ?? scope;
}

function isBound(scope: Scope, name: string): boolean {
  let cur: Scope | null = scope;
  while (cur) {
    if (cur.bindings.has(name)) return true;
    cur = cur.parent;
  }
  return false;
}

function collectPatternBindings(pattern: AnyNode | null | undefined, target: Set<string>): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      target.add(pattern.name as string);
      break;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left as AnyNode, target);
      break;
    case 'RestElement':
      collectPatternBindings(pattern.argument as AnyNode, target);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements as Array<AnyNode | null>) {
        collectPatternBindings(el, target);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties as AnyNode[]) {
        if (prop.type === 'RestElement') {
          collectPatternBindings(prop.argument as AnyNode, target);
        } else if (prop.type === 'Property') {
          collectPatternBindings(prop.value as AnyNode, target);
        }
      }
      break;
    default:
      break;
  }
}

function hoistDeclarations(node: AnyNode, blockScope: Scope, fnScope: Scope): void {
  switch (node.type) {
    case 'FunctionDeclaration': {
      const id = node.id as AnyNode | null;
      if (id && id.type === 'Identifier') {
        const name = id.name as string;
        blockScope.bindings.add(name);
        if (blockScope.parent === null) {
          blockScope.immutableBindings.add(name);
        }
      }
      return;
    }
    case 'ClassDeclaration': {
      const id = node.id as AnyNode | null;
      if (id && id.type === 'Identifier') {
        const name = id.name as string;
        blockScope.bindings.add(name);
        if (blockScope.parent === null) {
          blockScope.immutableBindings.add(name);
        }
      }
      return;
    }
    case 'VariableDeclaration': {
      const target = node.kind === 'var' ? fnScope.bindings : blockScope.bindings;
      for (const decl of node.declarations as AnyNode[]) {
        collectPatternBindings(decl.id as AnyNode, target);
      }
      return;
    }
    case 'ExportNamedDeclaration':
      if (node.declaration) {
        hoistDeclarations(node.declaration as AnyNode, blockScope, fnScope);
      }
      return;
    case 'ExportDefaultDeclaration':
      if (node.declaration) {
        hoistDeclarations(node.declaration as AnyNode, blockScope, fnScope);
      }
      return;
    case 'IfStatement':
      hoistVarOnly(node.consequent as AnyNode, fnScope);
      if (node.alternate) hoistVarOnly(node.alternate as AnyNode, fnScope);
      return;
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
      if (node.init && (node.init as AnyNode).type === 'VariableDeclaration') {
        const init = node.init as AnyNode;
        if (init.kind === 'var') hoistVarOnly(init, fnScope);
      }
      if (node.left && (node.left as AnyNode).type === 'VariableDeclaration') {
        const left = node.left as AnyNode;
        if (left.kind === 'var') hoistVarOnly(left, fnScope);
      }
      hoistVarOnly(node.body as AnyNode, fnScope);
      return;
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'LabeledStatement':
      hoistVarOnly(node.body as AnyNode, fnScope);
      return;
    case 'SwitchStatement':
      for (const c of node.cases as AnyNode[]) {
        for (const s of c.consequent as AnyNode[]) {
          hoistVarOnly(s, fnScope);
        }
      }
      return;
    case 'TryStatement':
      hoistVarOnly(node.block as AnyNode, fnScope);
      if (node.handler) hoistVarOnly((node.handler as AnyNode).body as AnyNode, fnScope);
      if (node.finalizer) hoistVarOnly(node.finalizer as AnyNode, fnScope);
      return;
    case 'BlockStatement':
      for (const s of node.body as AnyNode[]) {
        hoistVarOnly(s, fnScope);
      }
      return;
    default:
      return;
  }
}

function hoistVarOnly(node: AnyNode | null | undefined, fnScope: Scope): void {
  if (!node) return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  ) {
    return;
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations as AnyNode[]) {
      collectPatternBindings(decl.id as AnyNode, fnScope.bindings);
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === 'object' && typeof (item as AnyNode).type === 'string') {
          hoistVarOnly(item as AnyNode, fnScope);
        }
      }
    } else if (child && typeof child === 'object' && typeof (child as AnyNode).type === 'string') {
      hoistVarOnly(child as AnyNode, fnScope);
    }
  }
}

function isNumericLiteral(node: AnyNode | null | undefined): boolean {
  return Boolean(node && node.type === 'Literal' && typeof node.value === 'number');
}

function checkNode(node: AnyNode | null | undefined, scope: Scope, label: string): void {
  if (!node) return;

  switch (node.type) {
    case 'Program': {
      for (const stmt of node.body as AnyNode[]) {
        hoistDeclarations(stmt, scope, scope);
      }
      for (const stmt of node.body as AnyNode[]) {
        checkNode(stmt, scope, label);
      }
      return;
    }

    case 'BlockStatement': {
      const blockScope = createScope(scope, false);
      const fnScope = nearestFunctionScope(scope);
      for (const stmt of node.body as AnyNode[]) {
        hoistDeclarations(stmt, blockScope, fnScope);
      }
      for (const stmt of node.body as AnyNode[]) {
        checkNode(stmt, blockScope, label);
      }
      return;
    }

    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      const nextAllowThis = node.type === 'ArrowFunctionExpression' ? scope.allowThis : false;
      const fnScope = createScope(scope, true, nextAllowThis);
      if (node.type === 'FunctionExpression' && node.id && (node.id as AnyNode).type === 'Identifier') {
        fnScope.bindings.add((node.id as AnyNode).name as string);
      }
      for (const param of node.params as AnyNode[]) {
        collectPatternBindings(param, fnScope.bindings);
      }
      for (const param of node.params as AnyNode[]) {
        checkPatternExpressions(param, fnScope, label);
      }
      const body = node.body as AnyNode;
      if (body.type === 'BlockStatement') {
        for (const stmt of body.body as AnyNode[]) {
          hoistDeclarations(stmt, fnScope, fnScope);
        }
        for (const stmt of body.body as AnyNode[]) {
          checkNode(stmt, fnScope, label);
        }
      } else {
        checkNode(body, fnScope, label);
      }
      return;
    }

    case 'CatchClause': {
      const catchScope = createScope(scope, false);
      if (node.param) {
        collectPatternBindings(node.param as AnyNode, catchScope.bindings);
        checkPatternExpressions(node.param as AnyNode, catchScope, label);
      }
      const body = node.body as AnyNode;
      const fnScope = nearestFunctionScope(scope);
      for (const stmt of body.body as AnyNode[]) {
        hoistDeclarations(stmt, catchScope, fnScope);
      }
      for (const stmt of body.body as AnyNode[]) {
        checkNode(stmt, catchScope, label);
      }
      return;
    }

    case 'ForStatement': {
      if (!node.test || isAlwaysTruthy(node.test as AnyNode)) {
        throw new LayerCompileError(`[${label}] Literal infinite loop (for) is forbidden.`);
      }
      const loopScope = createScope(scope, false);
      const init = node.init as AnyNode | null;
      if (init) {
        if (init.type === 'VariableDeclaration' && init.kind !== 'var') {
          for (const d of init.declarations as AnyNode[]) {
            collectPatternBindings(d.id as AnyNode, loopScope.bindings);
          }
        }
        checkNode(init, loopScope, label);
      }
      checkNode(node.test as AnyNode, loopScope, label);
      checkNode(node.update as AnyNode | null, loopScope, label);
      checkNode(node.body as AnyNode, loopScope, label);
      return;
    }

    case 'ForInStatement':
    case 'ForOfStatement': {
      const loopScope = createScope(scope, false);
      const left = node.left as AnyNode;
      if (left.type === 'VariableDeclaration') {
        if (left.kind !== 'var') {
          for (const d of left.declarations as AnyNode[]) {
            collectPatternBindings(d.id as AnyNode, loopScope.bindings);
          }
        }
        for (const d of left.declarations as AnyNode[]) {
          checkPatternExpressions(d.id as AnyNode, loopScope, label);
        }
      } else {
        checkPatternRefs(left, loopScope, label);
      }
      checkNode(node.right as AnyNode, loopScope, label);
      checkNode(node.body as AnyNode, loopScope, label);
      return;
    }

    case 'WhileStatement': {
      if (isAlwaysTruthy(node.test as AnyNode)) {
        throw new LayerCompileError(`[${label}] Literal infinite loop (while) is forbidden.`);
      }
      checkNode(node.test as AnyNode, scope, label);
      checkNode(node.body as AnyNode, scope, label);
      return;
    }

    case 'DoWhileStatement': {
      if (isAlwaysTruthy(node.test as AnyNode)) {
        throw new LayerCompileError(`[${label}] Literal infinite loop (do..while) is forbidden.`);
      }
      checkNode(node.body as AnyNode, scope, label);
      checkNode(node.test as AnyNode, scope, label);
      return;
    }

    case 'ImportDeclaration':
    case 'ImportExpression':
      throw new LayerCompileError(`[${label}] Imports are forbidden in compiled layer bundle.`);

    case 'ExportAllDeclaration':
      throw new LayerCompileError(`[${label}] export * is forbidden in compiled layer bundle.`);

    case 'WithStatement':
      throw new LayerCompileError(`[${label}] with statements are forbidden.`);

    case 'DebuggerStatement':
      throw new LayerCompileError(`[${label}] debugger statements are forbidden.`);

    case 'ThisExpression': {
      if (!scope.allowThis) {
        throw new LayerCompileError(`[${label}] 'this' is forbidden outside class bodies.`);
      }
      return;
    }

    case 'Identifier': {
      const name = node.name as string;
      if (FORBIDDEN_GLOBALS.has(name) && !isBound(scope, name)) {
        throw new LayerCompileError(`[${label}] Forbidden global reference '${name}'.`);
      }
      return;
    }

    case 'Literal': {
      if (typeof node.value === 'string' && FORBIDDEN_PROPS.has(node.value)) {
        throw new LayerCompileError(`[${label}] String literal '${node.value}' is forbidden.`);
      }
      return;
    }

    case 'TemplateLiteral': {
      const folded = evalConstString(node);
      if (folded !== null && FORBIDDEN_PROPS.has(folded)) {
        throw new LayerCompileError(`[${label}] Template literal '${folded}' is forbidden.`);
      }
      for (const expr of node.expressions as AnyNode[]) {
        checkNode(expr, scope, label);
      }
      return;
    }

    case 'BinaryExpression': {
      if (node.operator === '+') {
        const folded = evalConstString(node);
        if (folded !== null && FORBIDDEN_PROPS.has(folded)) {
          throw new LayerCompileError(`[${label}] Folded string '${folded}' is forbidden.`);
        }
      }
      checkNode(node.left as AnyNode, scope, label);
      checkNode(node.right as AnyNode, scope, label);
      return;
    }

    case 'MemberExpression': {
      checkNode(node.object as AnyNode, scope, label);
      if (!node.computed) {
        const prop = node.property as AnyNode;
        if (
          prop.type === 'Identifier' &&
          (FORBIDDEN_PROPS.has(prop.name as string) ||
            FORBIDDEN_OBJECT_METHODS.has(prop.name as string))
        ) {
          throw new LayerCompileError(`[${label}] Access to '.${prop.name}' is forbidden.`);
        }
      } else {
        const folded = evalConstString(node.property as AnyNode);
        if (
          folded !== null &&
          (FORBIDDEN_PROPS.has(folded) || FORBIDDEN_OBJECT_METHODS.has(folded))
        ) {
          throw new LayerCompileError(`[${label}] Computed access to '${folded}' is forbidden.`);
        }
        checkNode(node.property as AnyNode, scope, label);
      }
      return;
    }

    case 'CallExpression':
    case 'NewExpression': {
      let callee = node.callee as AnyNode;
      while (callee.type === 'ChainExpression') callee = callee.expression as AnyNode;
      if (callee.type === 'MemberExpression' && callee.computed) {
        const prop = callee.property as AnyNode;
        if (!isNumericLiteral(prop)) {
          throw new LayerCompileError(
            `[${label}] Dynamic computed member call expression is forbidden.`,
          );
        }
      }
      checkNode(node.callee as AnyNode, scope, label);
      for (const arg of node.arguments as AnyNode[]) {
        checkNode(arg, scope, label);
      }
      return;
    }

    case 'TaggedTemplateExpression': {
      let tag = node.tag as AnyNode;
      while (tag.type === 'ChainExpression') tag = tag.expression as AnyNode;
      if (tag.type === 'MemberExpression' && tag.computed) {
        const prop = tag.property as AnyNode;
        if (!isNumericLiteral(prop)) {
          throw new LayerCompileError(
            `[${label}] Dynamic computed tagged template call is forbidden.`,
          );
        }
      }
      checkNode(node.tag as AnyNode, scope, label);
      checkNode(node.quasi as AnyNode, scope, label);
      return;
    }

    case 'Property': {
      const key = node.key as AnyNode;
      if (!node.computed) {
        if (key.type === 'Identifier' && key.name === '__proto__') {
          throw new LayerCompileError(`[${label}] '__proto__' property is forbidden.`);
        }
        if (key.type === 'Literal' && key.value === '__proto__') {
          throw new LayerCompileError(`[${label}] '__proto__' property is forbidden.`);
        }
      } else {
        const folded = evalConstString(key);
        if (folded !== null && FORBIDDEN_PROPS.has(folded)) {
          throw new LayerCompileError(`[${label}] Computed property key '${folded}' is forbidden.`);
        }
        checkNode(key, scope, label);
      }
      checkNode(node.value as AnyNode, scope, label);
      return;
    }

    case 'VariableDeclarator': {
      checkPatternExpressions(node.id as AnyNode, scope, label);
      checkNode(node.init as AnyNode | null, scope, label);
      return;
    }

    case 'AssignmentExpression': {
      const left = node.left as AnyNode;
      if (
        left.type === 'ArrayPattern' ||
        left.type === 'ObjectPattern' ||
        left.type === 'AssignmentPattern' ||
        left.type === 'RestElement'
      ) {
        checkPatternExpressions(left, scope, label);
        checkPatternRefs(left, scope, label);
      } else {
        if (left.type === 'Identifier' && isTopLevelImmutableBinding(scope, left.name as string)) {
          throw new LayerCompileError(
            `[${label}] Reassigning top-level binding '${left.name}' is forbidden.`,
          );
        }
        checkNode(left, scope, label);
      }
      checkNode(node.right as AnyNode, scope, label);
      return;
    }

    case 'UpdateExpression': {
      const arg = node.argument as AnyNode;
      if (arg.type === 'Identifier' && isTopLevelImmutableBinding(scope, arg.name as string)) {
        throw new LayerCompileError(
          `[${label}] Mutating top-level binding '${arg.name}' is forbidden.`,
        );
      }
      checkNode(arg, scope, label);
      return;
    }

    case 'LabeledStatement':
      checkNode(node.body as AnyNode, scope, label);
      return;

    case 'BreakStatement':
    case 'ContinueStatement':
      return;

    case 'ExportNamedDeclaration':
      if (node.declaration) {
        checkNode(node.declaration as AnyNode, scope, label);
      }
      if (!node.source && Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers as AnyNode[]) {
          if (spec.local) {
            checkNode(spec.local as AnyNode, scope, label);
          }
        }
      }
      return;

    case 'MethodDefinition':
    case 'PropertyDefinition': {
      if (node.computed) {
        const folded = evalConstString(node.key as AnyNode);
        if (folded !== null && FORBIDDEN_PROPS.has(folded)) {
          throw new LayerCompileError(`[${label}] Computed class key '${folded}' is forbidden.`);
        }
        checkNode(node.key as AnyNode, scope, label);
      }
      const val = node.value as AnyNode | null;
      if (val) {
        if (node.type === 'MethodDefinition' && val.type === 'FunctionExpression') {
          const methodScope = createScope(scope, true, true);
          for (const param of val.params as AnyNode[]) {
            collectPatternBindings(param, methodScope.bindings);
          }
          for (const param of val.params as AnyNode[]) {
            checkPatternExpressions(param, methodScope, label);
          }
          const body = val.body as AnyNode;
          for (const stmt of body.body as AnyNode[]) {
            hoistDeclarations(stmt, methodScope, methodScope);
          }
          for (const stmt of body.body as AnyNode[]) {
            checkNode(stmt, methodScope, label);
          }
        } else {
          checkNode(val, createScope(scope, false, true), label);
        }
      }
      return;
    }

    case 'ClassDeclaration':
    case 'ClassExpression': {
      const classScope = createScope(scope, false);
      if (node.id && (node.id as AnyNode).type === 'Identifier') {
        classScope.bindings.add((node.id as AnyNode).name as string);
      }
      checkNode(node.superClass as AnyNode | null, scope, label);
      const body = node.body as AnyNode;
      for (const el of body.body as AnyNode[]) {
        checkNode(el, classScope, label);
      }
      return;
    }

    case 'SwitchStatement': {
      checkNode(node.discriminant as AnyNode, scope, label);
      const switchScope = createScope(scope, false);
      const fnScope = nearestFunctionScope(scope);
      for (const c of node.cases as AnyNode[]) {
        for (const s of c.consequent as AnyNode[]) {
          hoistDeclarations(s, switchScope, fnScope);
        }
      }
      for (const c of node.cases as AnyNode[]) {
        checkNode(c.test as AnyNode | null, switchScope, label);
        for (const s of c.consequent as AnyNode[]) {
          checkNode(s, switchScope, label);
        }
      }
      return;
    }

    default: {
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
        const child = node[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === 'object' && typeof (item as AnyNode).type === 'string') {
              checkNode(item as AnyNode, scope, label);
            }
          }
        } else if (child && typeof child === 'object' && typeof (child as AnyNode).type === 'string') {
          checkNode(child as AnyNode, scope, label);
        }
      }
    }
  }
}

function checkPatternExpressions(pattern: AnyNode | null | undefined, scope: Scope, label: string): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      checkPatternExpressions(pattern.left as AnyNode, scope, label);
      checkNode(pattern.right as AnyNode, scope, label);
      break;
    case 'RestElement':
      checkPatternExpressions(pattern.argument as AnyNode, scope, label);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements as Array<AnyNode | null>) {
        checkPatternExpressions(el, scope, label);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties as AnyNode[]) {
        if (prop.type === 'RestElement') {
          checkPatternExpressions(prop.argument as AnyNode, scope, label);
        } else if (prop.type === 'Property') {
          const keyName = getPropertyKeyName(prop);
          if (keyName !== null && FORBIDDEN_PROPS.has(keyName)) {
            throw new LayerCompileError(`[${label}] Destructuring key '${keyName}' is forbidden.`);
          }
          if (prop.computed) {
            checkNode(prop.key as AnyNode, scope, label);
          }
          checkPatternExpressions(prop.value as AnyNode, scope, label);
        }
      }
      break;
    default:
      break;
  }
}

function checkPatternRefs(
  pattern: AnyNode | null | undefined,
  scope: Scope,
  label: string,
): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      if (isTopLevelImmutableBinding(scope, pattern.name as string)) {
        throw new LayerCompileError(
          `[${label}] Reassigning top-level binding '${pattern.name}' is forbidden.`,
        );
      }
      checkNode(pattern, scope, label);
      break;
    case 'MemberExpression':
      checkNode(pattern, scope, label);
      break;
    case 'AssignmentPattern':
      checkPatternRefs(pattern.left as AnyNode, scope, label);
      break;
    case 'RestElement':
      checkPatternRefs(pattern.argument as AnyNode, scope, label);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements as Array<AnyNode | null>) {
        checkPatternRefs(el, scope, label);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties as AnyNode[]) {
        if (prop.type === 'RestElement') {
          checkPatternRefs(prop.argument as AnyNode, scope, label);
        } else if (prop.type === 'Property') {
          checkPatternRefs(prop.value as AnyNode, scope, label);
        }
      }
      break;
    default:
      break;
  }
}

export function runPostBundleGuard(esmCode: string, label: string): void {
  wrapRangeError(() => {
    let ast: AnyNode;
    try {
      ast = acorn.parse(esmCode, {
        ecmaVersion: 2022,
        sourceType: 'module',
      }) as unknown as AnyNode;
    } catch (err) {
      if (err instanceof RangeError) throw err;
      throw new LayerCompileError(`[${label}] Post-bundle parse error: ${(err as Error).message}`);
    }
    checkNode(ast, createScope(null, true, false), label);
  }, label);
}

function collectReferencedIds(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectReferencedIds(item, out);
    return;
  }
  const n = node as AnyNode;
  if (typeof n.type !== 'string') return;
  if (n.type === 'Identifier') {
    out.add(n.name as string);
    return;
  }
  if (n.type === 'MemberExpression') {
    collectReferencedIds(n.object, out);
    if (n.computed) collectReferencedIds(n.property, out);
    return;
  }
  if (n.type === 'Property') {
    if (n.computed) collectReferencedIds(n.key, out);
    collectReferencedIds(n.value, out);
    return;
  }
  for (const key of Object.keys(n)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    const child = n[key];
    if (child && typeof child === 'object') collectReferencedIds(child, out);
  }
}

export function extractClientSource(source: string): string {
  return wrapRangeError(() => {
    const ast = acorn.parse(source, {
      ecmaVersion: 2022,
      sourceType: 'module',
    }) as unknown as AnyNode;
    return extractClientSourceFromAst(ast, source);
  }, 'client-extract');
}

function extractClientSourceFromAst(ast: AnyNode, source: string): string {
  interface DeclUnit {
    index: number;
    snippet: string;
    refs: Set<string>;
  }

  const units: DeclUnit[] = [];
  const nameToUnit = new Map<string, DeclUnit>();
  const clientExports: Array<{ local: string; exported: 'render' | 'renderBg' }> = [];

  const registerUnit = (node: AnyNode, names: Set<string>, snippet: string): void => {
    const refs = new Set<string>();
    collectReferencedIds(node, refs);
    const unit: DeclUnit = { index: units.length, snippet, refs };
    units.push(unit);
    for (const name of names) nameToUnit.set(name, unit);
  };

  for (const stmt of ast.body as AnyNode[]) {
    const decl =
      stmt.type === 'ExportNamedDeclaration' && stmt.declaration
        ? (stmt.declaration as AnyNode)
        : stmt;

    if (stmt.type === 'ExportNamedDeclaration' && !stmt.declaration && stmt.specifiers) {
      for (const spec of stmt.specifiers as AnyNode[]) {
        const exp = spec.exported as AnyNode;
        const loc = spec.local as AnyNode;
        if (
          exp.type === 'Identifier' &&
          loc.type === 'Identifier' &&
          (exp.name === 'render' || exp.name === 'renderBg')
        ) {
          clientExports.push({ local: loc.name as string, exported: exp.name });
        }
      }
      continue;
    }

    if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
      const id = decl.id as AnyNode | null;
      if (!id || id.type !== 'Identifier') continue;
      const name = id.name as string;
      registerUnit(decl, new Set([name]), source.slice(decl.start as number, decl.end as number));
      if (stmt.type === 'ExportNamedDeclaration' && (name === 'render' || name === 'renderBg')) {
        clientExports.push({ local: name, exported: name });
      }
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations as AnyNode[]) {
        const names = new Set<string>();
        collectPatternBindings(d.id as AnyNode, names);
        if (names.size === 0) continue;
        registerUnit(d, names, `const ${source.slice(d.start as number, d.end as number)};`);
        if (stmt.type === 'ExportNamedDeclaration') {
          for (const name of names) {
            if (name === 'render' || name === 'renderBg') {
              clientExports.push({ local: name, exported: name });
            }
          }
        }
      }
    }
  }

  if (clientExports.length === 0) return 'export {};\n';

  const reachable = new Set<DeclUnit>();
  const queue: DeclUnit[] = [];
  for (const exp of clientExports) {
    const unit = nameToUnit.get(exp.local);
    if (unit && !reachable.has(unit)) {
      reachable.add(unit);
      queue.push(unit);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const ref of cur.refs) {
      const target = nameToUnit.get(ref);
      if (target && !reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }

  const ordered = [...reachable].sort((a, b) => a.index - b.index);
  const exportSpecs = clientExports.map((e) =>
    e.local === e.exported ? e.exported : `${e.local} as ${e.exported}`,
  );
  return `${ordered.map((u) => u.snippet).join('\n')}\nexport { ${exportSpecs.join(', ')} };\n`;
}
