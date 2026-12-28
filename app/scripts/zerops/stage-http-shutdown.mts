import { fileURLToPath } from 'node:url';
import { Effect, FileSystem, Path } from 'effect';

const CREATE_SERVER = 'const app = await createProdServer(prodServerOptions);';

const SHUTDOWN_IMPORT = "const { httpShutdownPlugin, waitForHttpShutdown } = await import('./http-shutdown.mjs');";
const SHUTDOWN_START = [
  SHUTDOWN_IMPORT,
  'prodServerOptions.plugins = [...(prodServerOptions.plugins ?? []), httpShutdownPlugin];',
  CREATE_SERVER,
  "const { Effect } = await import('effect');",
  'Effect.runFork(waitForHttpShutdown(app));',
].join('\n    ');

const withHttpShutdown = (entry: string): string =>
  entry.includes(SHUTDOWN_IMPORT) ? entry : entry.replace(CREATE_SERVER, SHUTDOWN_START);

export const stageHttpShutdown = (directory: string) =>
  Effect.gen(function* installNodeShutdown() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entry = path.join(directory, 'index.js');
    const original = yield* fs.readFileString(entry);
    const updated = withHttpShutdown(original);
    if (original === updated) {
      return false;
    }
    const source = yield* fs.readFileString(fileURLToPath(new URL('http-shutdown.mjs', import.meta.url)));
    yield* fs.writeFileString(path.join(directory, 'http-shutdown.mjs'), source);
    yield* fs.writeFileString(entry, updated);
    return true;
  });
