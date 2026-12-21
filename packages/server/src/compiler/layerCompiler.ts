import esbuild from 'esbuild';
import { CAPS, type LayerMeta } from '@patchwork/shared';
import {
  LayerCompileError,
  extractClientSource,
  runPostBundleGuard,
  runPreBundleGuard,
  type HookName,
} from './astGuard.js';

export interface CompiledLayerExports {
  hasMeta: boolean;
  hasSetup: boolean;
  hasBeforeMove: boolean;
  hasUpdate: boolean;
  hasRenderBg: boolean;
  hasRender: boolean;
  hasCleanup: boolean;
}

export interface CompiledLayer {
  serverCode: string;
  clientCode: string;
  renderTestCode: string;
  exports: CompiledLayerExports;
  meta: LayerMeta;
}

const SERVER_HOOKS: readonly HookName[] = ['meta', 'setup', 'beforeMove', 'update', 'cleanup'];
const CLIENT_HOOKS: readonly HookName[] = ['renderBg', 'render'];

function buildVirtualEntry(hooks: readonly HookName[], present: Set<HookName>): string {
  const names = hooks.filter((h) => present.has(h));
  if (names.length === 0) return 'export {};\n';
  return `export { ${names.join(', ')} } from 'virtual:layer-source';\n`;
}

function makeVirtualPlugin(entryCode: string, layerSource: string): esbuild.Plugin {
  return {
    name: 'patchwork-virtual-layer',
    setup(build) {
      build.onResolve({ filter: /^virtual:layer-entry$/ }, () => ({
        path: 'virtual:layer-entry',
        namespace: 'patchwork',
      }));
      build.onResolve({ filter: /^virtual:layer-source$/ }, () => ({
        path: 'virtual:layer-source',
        namespace: 'patchwork',
      }));
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === 'patchwork') {
          return {
            errors: [{ text: `External imports are forbidden in turn layers: '${args.path}'` }],
          };
        }
        return null;
      });
      build.onLoad({ filter: /^virtual:layer-entry$/, namespace: 'patchwork' }, () => ({
        contents: entryCode,
        loader: 'js',
      }));
      build.onLoad({ filter: /^virtual:layer-source$/, namespace: 'patchwork' }, () => ({
        contents: layerSource,
        loader: 'js',
      }));
    },
  };
}

async function bundleEsm(
  entryCode: string,
  layerSource: string,
  platform: 'neutral' | 'browser',
  label: string,
): Promise<string> {
  try {
    const result = await esbuild.build({
      entryPoints: ['virtual:layer-entry'],
      bundle: true,
      write: false,
      format: 'esm',
      platform,
      target: 'es2022',
      legalComments: 'none',
      minifySyntax: true,
      treeShaking: true,
      logLevel: 'silent',
      plugins: [makeVirtualPlugin(entryCode, layerSource)],
    });
    const text = result.outputFiles?.[0]?.text ?? '';
    return text.trim().length === 0 ? 'export {};\n' : text;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new LayerCompileError(`[${label}] Bundle error: ${message}`);
  }
}

async function convertEsmToCjs(esmCode: string, label: string): Promise<string> {
  try {
    const result = await esbuild.transform(esmCode, {
      format: 'cjs',
      loader: 'js',
      target: 'es2022',
      legalComments: 'none',
      banner: '"use strict";\n',
    });
    return result.code;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new LayerCompileError(`[${label}] CJS transform error: ${message}`);
  }
}

export async function compileLayerSource(source: string): Promise<CompiledLayer> {
  if (typeof source !== 'string') {
    throw new LayerCompileError('Layer source must be a string.');
  }
  const byteLen = Buffer.byteLength(source, 'utf8');
  if (byteLen > CAPS.MAX_LAYER_SOURCE_BYTES) {
    throw new LayerCompileError(
      `Layer source exceeds ${CAPS.MAX_LAYER_SOURCE_BYTES} UTF-8 bytes (${byteLen} bytes).`,
    );
  }

  const { presentExports, meta } = runPreBundleGuard(source);

  const serverEntry = buildVirtualEntry(SERVER_HOOKS, presentExports);
  const clientEntry = buildVirtualEntry(CLIENT_HOOKS, presentExports);
  const clientSource = extractClientSource(source);

  const [serverEsm, clientCode] = await Promise.all([
    bundleEsm(serverEntry, source, 'neutral', 'server'),
    bundleEsm(clientEntry, clientSource, 'browser', 'client'),
  ]);

  // Run scope-aware AST validation on ESM bundles BEFORE CJS conversion
  runPostBundleGuard(serverEsm, 'server');
  runPostBundleGuard(clientCode, 'client');

  const [serverCode, renderTestCode] = await Promise.all([
    convertEsmToCjs(serverEsm, 'server-cjs'),
    convertEsmToCjs(clientCode, 'render-test-cjs'),
  ]);

  return {
    serverCode,
    clientCode,
    renderTestCode,
    exports: {
      hasMeta: presentExports.has('meta'),
      hasSetup: presentExports.has('setup'),
      hasBeforeMove: presentExports.has('beforeMove'),
      hasUpdate: presentExports.has('update'),
      hasRenderBg: presentExports.has('renderBg'),
      hasRender: presentExports.has('render'),
      hasCleanup: presentExports.has('cleanup'),
    },
    meta,
  };
}
