#!/usr/bin/env node
/** The live publisher already proved complete field paths. Validate the rest of the tags with its same
 * reader and compiler, without opening a fresh remote process and database connection for each one. */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, DateTime, Effect } from 'effect';
import { Argument, Command } from 'effect/cli';
import {
  buildAccessCatalogRelease,
  readAccessCatalogArtifact,
} from '../../packages/core-runtime/src/access/catalog/index.ts';

const command = Command.make(
  'validate-release-catalogs',
  { files: Argument.String('catalog').pipe(Argument.atLeast(1)) },
  ({ files }) =>
    Effect.forEach(
      files,
      (file) =>
        readAccessCatalogArtifact(file).pipe(
          Effect.flatMap((modules) =>
            Effect.fromResult(
              buildAccessCatalogRelease({ modules, publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)) }),
            ),
          ),
          Effect.tapError((cause) => Console.error(`${file}: ${cause.reason}`)),
        ),
      { discard: true },
    ),
);

if (import.meta.main) {
  NodeRuntime.runMain(Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer)));
}
