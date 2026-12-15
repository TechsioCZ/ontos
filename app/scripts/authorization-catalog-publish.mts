#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { AccessReleasePublicationStoreLive } from '@app/core-runtime/access/changes/persistence/publication-store';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { publishAccessCatalogRelease } from '@app/core-runtime/access/changes/release-publication';
import type { AccessReleaseReport } from '@app/core-runtime/access/changes/release-publication';
import { CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { DatabaseConfig, parseDatabaseConfig } from '@app/core-runtime';
import { Config, Console, Deferred, Effect, Exit, Layer, Option, Path, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { readAccessCatalogRetirements } from './access-catalog-retirements.mts';
import { followPublishedRelease } from './release-full-access.mts';
import { readAccessCatalogArtifact } from './authorization-catalog-artifact.mts';

/**
 * `authorization:catalog:publish` — the access catalog step of a promotion (#1553).
 *
 * Run it once per environment as the LAST step of a promotion: after `db:migrate` and after every
 * instance of the application serves the build being promoted, with the administrative identity and the
 * artifact of that build. The migrator never runs it. An instance of the previous build cannot read the
 * items a release records (it does not know their kinds), so publishing while one still serves would
 * break Novinky and the role editor for the tenants concerned, and an application rollback to a build
 * without this change after publishing would do the same; roll forward instead. `--application-live`
 * states that the order was kept, and the command refuses to run without it.
 *
 * It publishes the successor release when the build's declarations differ and records each tenant's
 * pending Novinky items, then follows unchanged full-access roles and applies declared retirements. Running it again repairs an interrupted run and changes
 * nothing else. No request can publish a release.
 *
 * `--check` plans the same run without publishing or recording anything and exits non-zero when the build
 * would be published as the next release, which is what the migrator logs as a reminder; an older build that
 * keeps the current release owes nothing. Before publishing, each
 * tenant is planned with the successor as its newest declaration; a tenant the compiler would then refuse
 * stops the publication unless `--accept-frozen-tenants <id,...>` names it.
 *
 * Declarations that equal a superseded release are refused. `--keep-superseded` keeps the current
 * release whenever the build does not declare everything the current release declares (an older build,
 * or one without a released module or capability), so an application rollback is never followed by a
 * removal; `--republish-superseded` rolls forward to that content on purpose. A kept run whose build also
 * adds a capability publishes nothing and fails, so the addition is never silently dropped: publish
 * without `--keep-superseded` to release the addition together with the removal.
 */

class AccessCatalogPublishError extends Schema.TaggedError<AccessCatalogPublishError>()('AccessCatalogPublishError', {
  reason: Schema.String,
}) {}

const publishFailure = (reason: string): AccessCatalogPublishError => new AccessCatalogPublishError({ reason });

/** A refusal is the reason alone: the entry point prints it once, without a stack trace. */
const refuse = (reason: string) => Effect.fail(publishFailure(reason));

const runAccessCatalogPublication = Effect.fn('AccessCatalogPublication.run')(
  function* runAccessCatalogPublicationEffect(input: {
    readonly acceptFrozen: readonly string[];
    readonly check: boolean;
    readonly databaseAdminUrl: string;
    readonly root: string;
    readonly superseded: 'keep' | 'publish' | 'refuse';
  }) {
    const modules = yield* readAccessCatalogArtifact(input.root).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    const retired = yield* readAccessCatalogRetirements(input.root).pipe(
      Effect.mapError((error) => publishFailure(error.message)),
    );
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: input.databaseAdminUrl }).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    const database = CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(DatabaseConfig, configuration)),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    );
    const stores = Layer.mergeAll(
      AccessChangesStoreLive,
      AccessReleasePublicationStoreLive,
      TenantIntentLoaderLive,
    ).pipe(Layer.provide(database));
    const report = yield* Deferred.make<AccessReleaseReport>();
    yield* Layer.build(
      Layer.effectDiscard(
        publishAccessCatalogRelease({
          acceptFrozen: input.acceptFrozen,
          check: input.check,
          modules,
          retired,
          superseded: input.superseded,
        }).pipe(Effect.flatMap((published) => Deferred.succeed(report, published))),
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
    acceptFrozenTenants: Flag.String('accept-frozen-tenants').pipe(Flag.optional),
    applicationLive: Flag.Boolean('application-live').pipe(Flag.withDefault(false)),
    check: Flag.Boolean('check').pipe(Flag.withDefault(false)),
    keepSuperseded: Flag.Boolean('keep-superseded').pipe(Flag.withDefault(false)),
    republishSuperseded: Flag.Boolean('republish-superseded').pipe(Flag.withDefault(false)),
    root: Flag.String('root').pipe(Flag.optional),
  },
  ({ acceptFrozenTenants, applicationLive, check, keepSuperseded, republishSuperseded, root }) =>
    Effect.gen(function* accessCatalogPublishCommand() {
      if (!check && !applicationLive) {
        return yield* refuse(
          'Publish after every instance serves this build and pass --application-live; an older instance cannot read the items a release records',
        );
      }
      if (keepSuperseded && republishSuperseded) {
        return yield* refuse('Choose one of --keep-superseded and --republish-superseded');
      }
      const path = yield* Path.Path;
      const databaseAdminUrl = yield* Config.Redacted('DATABASE_ADMIN_URL');
      const report = yield* runAccessCatalogPublication({
        acceptFrozen: Option.match(acceptFrozenTenants, {
          onNone: () => [],
          onSome: (tenants) => tenants.split(',').flatMap((tenant) => (tenant.trim() === '' ? [] : [tenant.trim()])),
        }),
        check,
        databaseAdminUrl: Redacted.value(databaseAdminUrl),
        root: Option.getOrElse(root, () => path.join(import.meta.dirname, '..')),
        superseded: supersededChoiceOf(keepSuperseded, republishSuperseded),
      });
      yield* Console.log(
        `Access catalog publication${check ? ' (check)' : ''}: ${report.outcome} release=${report.catalogSnapshotId ?? 'none'} tenants=${report.tenants} newItems=${report.recordedItems}`,
      );
      for (const { issue, tenantId } of report.frozen) {
        yield* Console.log(
          `Tenant ${tenantId} could not reconcile once the release is the newest declaration: ${issue}`,
        );
      }
      if (report.unpublished.length > 0) {
        // The build adds capabilities but also lacks something released, so nothing was published.
        return yield* refuse(
          `The current release was kept, so these capabilities reach no tenant: ${report.unpublished.join(', ')}. Run again without --keep-superseded to publish them with the removal`,
        );
      }
      if (check && report.outcome === 'publication_required') {
        // A kept release (an older build, with --keep-superseded) owes nothing: it is never published.
        return yield* refuse(
          `This build would be published as the next release (${report.outcome}). After every instance serves it, run: node scripts/authorization-catalog-publish.mts --keep-superseded --application-live`,
        );
      }
      // Bootstrap owns the first release. Unchanged and kept releases still repair interrupted follows.
      if (!check && report.catalogSnapshotId !== undefined) {
        yield* Layer.build(followPublishedRelease(report.catalogSnapshotId, report.frozen)).pipe(
          Effect.scoped,
          Effect.mapError((error) =>
            publishFailure(`Full-access follow failed: ${'reason' in error ? error.reason : String(error)}`),
          ),
        );
      }
      return yield* Effect.void;
    }),
);

const isPublishFailure = Schema.is(AccessCatalogPublishError);

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      // A refusal prints its reason alone, never the stack of a failure the operator can act on.
      Effect.tapError((error) =>
        Console.error(`Access catalog publication failed: ${isPublishFailure(error) ? error.reason : String(error)}`),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
  process.exitCode = Exit.match(exit, { onFailure: () => 1, onSuccess: () => 0 });
}
