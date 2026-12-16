import { cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Effect } from 'effect';
import { build } from 'esbuild';

export const APP = fileURLToPath(new URL('../../', import.meta.url));

/** The application's own files a served copy needs next to its build. */
const COPIED_FILES = ['package.json', 'modern.config.ts', 'tsconfig.json'] as const;

/**
 * The import of one of the application's sources, as the bundle of the world wrote it (`../../src/bff/x.ts`), is left to the
 * copy's own build of that file (`../bff/x.js`, beside the bundle in `dist/src/runtime`): the world and the guard then share
 * one module each, as they do in the real server, and a service of one is the service of the other.
 */
const ownBuildOf = (bundle: string): string =>
  bundle.replaceAll(/(?<quote>["'])(?:\.\.\/)+src\/(?<rest>[^"']+)\.ts\k<quote>/gu, '$<quote>../$<rest>.js$<quote>');

/**
 * A copy of the build whose runtime is the served world's: the build's server, bundles and templates are copied as they
 * are, and only `src/runtime/storefront-server-runtime.js` is replaced by the bundle of the world.
 */
const copiedBuild = async (): Promise<string> => {
  const root = path.join(APP, '.cache', `served-product-${process.pid}`);
  await rm(root, { force: true, recursive: true });
  await mkdir(path.join(root, 'server'), { recursive: true });
  await Promise.all([
    cp(path.join(APP, 'dist'), path.join(root, 'dist'), { recursive: true }),
    cp(path.join(APP, 'server', 'storefront-port.ts'), path.join(root, 'server', 'storefront-port.ts')),
    symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules')),
    ...COPIED_FILES.map(async (file) => await cp(path.join(APP, file), path.join(root, file))),
  ]);
  const outfile = path.join(root, 'dist', 'src', 'runtime', 'storefront-server-runtime.js');
  const { outputFiles } = await build({
    bundle: true,
    entryPoints: [fileURLToPath(new URL('served-product-runtime.ts', import.meta.url))],
    external: ['../../src/*'],
    format: 'esm',
    logLevel: 'error',
    outfile,
    packages: 'external',
    platform: 'node',
    target: 'node24',
    write: false,
  });
  await writeFile(outfile, ownBuildOf(outputFiles.map(({ text }) => text).join('')));
  await writeFile(path.join(root, '.gitignore'), '*\n');
  return root;
};

/** The served copy of the build, which is removed when the scope that serves it ends. */
export const servedCopy = Effect.acquireRelease(Effect.promise(copiedBuild), (root) =>
  Effect.promise(async () => await rm(root, { force: true, recursive: true })),
);
