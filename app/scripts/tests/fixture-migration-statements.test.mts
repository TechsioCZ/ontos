import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { readFixtureMigrationStatements } from '../../packages/core-runtime/tests/support/access-scenarios/database.ts';

it.effect('reads migration statements in order from a checkout path containing spaces', () =>
  Effect.gen(function* readFromCheckout() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos checkout ' });
    const first = path.join(root, '20261101000000_first');
    const second = path.join(root, '20261101000001_second');
    yield* fs.makeDirectory(second);
    yield* fs.makeDirectory(first);
    yield* fs.writeFileString(path.join(second, 'migration.sql'), 'SELECT 3;');
    yield* fs.writeFileString(
      path.join(first, 'migration.sql'),
      'SELECT 1;--> statement-breakpointSELECT 2;--> statement-breakpoint',
    );
    expect(yield* readFixtureMigrationStatements(pathToFileURL(root + path.sep))).toEqual([
      'SELECT 1;',
      'SELECT 2;',
      'SELECT 3;',
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
