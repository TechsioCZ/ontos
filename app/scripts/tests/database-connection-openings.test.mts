import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import { workspaceRoot } from '../zerops/hosted-units.mts';

/** A client or pool of its own, beside the shared pools of the process (`openDatabaseClient`). */
const OPENS_CONNECTIONS = /PgClient\.(?:make|makeClient|layer|layerConfig)\(/u;

/**
 * The code of the running processes that may open connections itself. The app host counts what two releases may open
 * (`overlappingReleases` in scripts/zerops/http-processes.mts): a new entry must be counted there first.
 */
const COUNTED = [
  // One connection of the Shell that listens for committed changes.
  'apps/shell-super-app/api/live-changes/listener.ts',
  // A session advisory lock holds state past its transaction: one connection while an administrator changes an agent.
  'packages/core-runtime/src/db/client.ts',
  // The shared pools themselves.
  'packages/core-runtime/src/db/database-client.ts',
];

/** The sources under one directory of the workspace; none when an owner has no such directory. */
const sourcesUnder = Effect.fnUntraced(function* sourcesUnder(root: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = `${workspaceRoot}/${root}`;
  const names = (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory, { recursive: true }) : [];
  return names.flatMap((name) => (/\.m?tsx?$/u.test(name) ? [`${root}/${name}`] : []));
});

/** The source directories of every application, package and owner. */
const processRoots = Effect.gen(function* processRoots() {
  const fs = yield* FileSystem.FileSystem;
  const roots = ['scripts/zerops'];
  for (const group of ['apps', 'packages', 'verticals']) {
    const names = yield* fs.readDirectory(`${workspaceRoot}/${group}`);
    roots.push(...names.flatMap((name) => [`${group}/${name}/api`, `${group}/${name}/src`]));
  }
  return roots;
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('no code of a running process opens database connections outside the shared pools', () =>
    Effect.gen(function* scanSources() {
      const fs = yield* FileSystem.FileSystem;
      const files = (yield* Effect.forEach(yield* processRoots, sourcesUnder, { concurrency: 8 })).flat();
      const texts = yield* Effect.forEach(files, (file) => fs.readFileString(`${workspaceRoot}/${file}`), {
        concurrency: 16,
      });
      expect(files.length).toBeGreaterThan(1000);
      expect(files.filter((_, index) => OPENS_CONNECTIONS.test(texts[index] ?? '')).toSorted()).toEqual(COUNTED);
    }),
  );
});
