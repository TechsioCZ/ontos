#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { AccessReleasePublicationStoreLive } from '@app/core-runtime/access/changes/persistence/publication-store';
import { publishAccessCatalogRelease } from '@app/core-runtime/access/changes/release-publication';
import type { AccessReleaseReport } from '@app/core-runtime/access/changes/release-publication';
import { CoreDatabaseLive } from '@app/core-runtime/db/client';
import { DatabaseConfig, parseDatabaseConfig } from '@app/core-runtime';
import { Config, Console, Deferred, Effect, Layer, Option, Path, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { readAccessCatalogArtifact } from './authorization-catalog-artifact.mts';

/**
 * `authorization:catalog:publish` — the access catalog step of a promotion (#1553).
 *
 * Run it once per environment after `db:migrate`, with the administrative identity and the artifact of
 * the build being promoted. It publishes the successor release when the build's declarations differ and
 * records each tenant's pending Novinky items; it grants nothing. Running it again repairs an
 * interrupted run and changes nothing else. No request can publish a release.
 *
 * Declarations that equal a superseded release are refused. `--keep-superseded` keeps the current
 * release whenever the build does not declare everything the current release declares (an older build,
 * or one without a released module or capability), so an application rollback is never blocked and the
 * migrator never records a removal; `--republish-superseded` rolls forward to that content on purpose.
 */

class AccessCatalogPublishError extends Schema.TaggedError<AccessCatalogPublishError>()('AccessCatalogPublishError', {
  reason: Schema.String,
}) {}

const publishFailure = (reason: string): AccessCatalogPublishError => new AccessCatalogPublishError({ reason });

const runAccessCatalogPublication = Effect.fn('AccessCatalogPublication.run')(
  function* runAccessCatalogPublicationEffect(input: {
    readonly databaseAdminUrl: string;
    readonly root: string;
    readonly superseded: 'keep' | 'publish' | 'refuse';
  }) {
    const modules = yield* readAccessCatalogArtifact(input.root).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: input.databaseAdminUrl }).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    const database = CoreDatabaseLive.pipe(Layer.provide(Layer.succeed(DatabaseConfig, configuration)));
    const stores = Layer.mergeAll(AccessChangesStoreLive, AccessReleasePublicationStoreLive).pipe(
      Layer.provide(database),
    );
    const report = yield* Deferred.make<AccessReleaseReport>();
    yield* Layer.build(
      Layer.effectDiscard(
        publishAccessCatalogRelease({ modules, superseded: input.superseded }).pipe(
          Effect.flatMap((published) => Deferred.succeed(report, published)),
        ),
      ).pipe(Layer.provide(stores)),
    ).pipe(
      Effect.catchTags({
        AccessCatalogReleaseError: (error) => publishFailure(`${error.code}: ${error.reason}`),
        DatabaseConnectionError: (error) => publishFailure(error.reason),
      }),
    );
    return yield* Deferred.await(report);
  },
  Effect.scoped,
);

const supersededChoiceOf = (keep: boolean, republish: boolean): 'keep' | 'publish' | 'refuse' => {
  if (republish) {
    return 'publish';
  }
  return keep ? 'keep' : 'refuse';
};

const command = Command.make(
  'authorization-catalog-publish',
  {
    keepSuperseded: Flag.Boolean('keep-superseded').pipe(Flag.withDefault(false)),
    republishSuperseded: Flag.Boolean('republish-superseded').pipe(Flag.withDefault(false)),
    root: Flag.String('root').pipe(Flag.optional),
  },
  ({ keepSuperseded, republishSuperseded, root }) =>
    Effect.gen(function* accessCatalogPublishCommand() {
      if (keepSuperseded && republishSuperseded) {
        return yield* publishFailure('Choose one of --keep-superseded and --republish-superseded');
      }
      const path = yield* Path.Path;
      const databaseAdminUrl = yield* Config.Redacted('DATABASE_ADMIN_URL');
      const report = yield* runAccessCatalogPublication({
        databaseAdminUrl: Redacted.value(databaseAdminUrl),
        root: Option.getOrElse(root, () => path.join(import.meta.dirname, '..')),
        superseded: supersededChoiceOf(keepSuperseded, republishSuperseded),
      }).pipe(Effect.tapError((failure) => Console.error(`Access catalog publication failed: ${failure.reason}`)));
      yield* Console.log(
        `Access catalog publication: ${report.outcome} release=${report.catalogSnapshotId ?? 'none'} tenants=${report.tenants} newItems=${report.recordedItems}`,
      );
      return yield* Effect.void;
    }),
);

const [, invokedPath] = process.argv;
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const mainLayer = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(Effect.scoped(Layer.build(mainLayer)).pipe(Effect.asVoid));
}
