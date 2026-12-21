import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPatchworkServer } from './server.js';

export * from './rooms/index.js';
export {
  createPatchworkServer,
  isOriginAllowed,
  type PatchworkServer,
  type PatchworkServerOptions,
  type RateLimitConfig,
} from './server.js';

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  createPatchworkServer()
    .then((srv) => {
      process.stdout.write(
        `Patchwork server listening on http://${srv.host}:${srv.port} (provider=${srv.roomManager.generator.name})\n`,
      );
      const shutdown = () => {
        void srv.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      process.stderr.write(
        `Failed to start Patchwork server: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
