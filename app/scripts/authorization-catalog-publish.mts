#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { layerSecureRandom as secureRandomLayer } from '@effect/platform-node/NodeCrypto';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { AccessReleasePublicationStoreLive } from '@app/core-runtime/access/changes/persistence/publication-store';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import {
  publishAccessCatalogRelease,
  recordHistoricalFieldPaths,
} from '@app/core-runtime/access/changes/release-publication';
import type {
  AccessReleaseReport,
  HistoricalFieldPathReport,
  PublishAccessReleaseInput,
} from '@app/core-runtime/access/changes/release-publication';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  loadCheckedActiveApplicationComposition,
  checkActiveApplicationCompositionSnapshot,
} from '@app/core-runtime/modules/active-application-composition';
import {
  Array as Arr,
  Config,
  Console,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Command, Flag } from 'effect/cli';

import { FetchHttpClient } from 'effect/http';
import {
  approvedCatalogPins,
  readAccessCatalogArtifact,
  readApprovedAccessCatalog,
} from '@app/core-runtime/access/catalog';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { DatabaseConfig, DatabaseConfigLive, parseDatabaseConfig } from '../packages/core-runtime/src/db/config.ts';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../database/identity-enrollment.ts';
import { DatabaseIdentityEnrollmentContext } from '../packages/core-runtime/src/db/database-identities.ts';
import { readAccessCatalogRetirements } from './access-catalog-retirements.mts';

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
 * Only the administrative identity (`DATABASE_ADMIN_URL`) writes a release. Each tenant's intent is read under that
 * tenant's scope, which only an enrolled runtime identity installs, so the command also needs the shared runtime login
 * (`DATABASE_URL`); `--historical-declarations` reads no intent and needs only `DATABASE_ADMIN_URL`.
 *
 * `--check` plans the same run without publishing or recording anything and exits non-zero when the build
 * would be published as the next release, leaves declarations unpublished or freezes any tenant,
 * which is what the migrator logs as a reminder. A rollback passes when the current release has every
 * capability the build declares and each changed declaration was released before; the verdict says the kept
 * release is not verified equal. A deliberate return to an earlier declaration looks the same. A rollback
 * past a removal, rename or split fails, because that capability is not served. Every verdict covers only the
 * approved Composition revision it names. Before publishing, each
 * tenant is planned with the successor as its newest declaration; a tenant the compiler would then refuse
 * stops the publication until the incompatible configuration has been repaired.
 *
 * Declarations that equal a superseded release are refused. `--keep-superseded` keeps the current
 * release for unexplained removals, but allows explicit retirements; `--republish-superseded` rolls forward to that content on purpose. A kept run whose build also
 * adds a capability, or changes one in a way no release has published, publishes nothing and fails, so it
 * is never silently dropped: publish without `--keep-superseded` to release it together with the removal.
 *
 * `--reviewed-transition <json>` binds an omission publication to the reviewed check's
 * approvedRevision, predecessorDigest, successorDigest and missingFromBuild (array of exact keys).
 *
 * `--historical-declarations <authorization-catalog.json>` publishes nothing. It records, beside releases
 * published before releases carried field paths, the paths the build that published them declared; without
 * them every read with field groups of those parents stays unavailable. Pass the catalog file of that
 * build, once for every build that served such a release. A release is recorded only when the file
 * reproduces its stored digest, which covers everything but the paths: add `--check` to list the paths
 * without recording them.
 */

class AccessCatalogPublishError extends Schema.TaggedError<AccessCatalogPublishError>()('AccessCatalogPublishError', {
  reason: Schema.String,
}) {}

const publishFailure = (reason: string): AccessCatalogPublishError => new AccessCatalogPublishError({ reason });

/** A refusal is the reason alone: the entry point prints it once, without a stack trace. */
const refuse = (reason: string) => Effect.fail(publishFailure(reason));

// The operator may supply the exact promoted snapshot on a migrator without a runtime source.
// Either path requires a live, validated snapshot and a matching target database authority.
const approvedComposition = Effect.fn('AccessCatalogPublication.approvedComposition')(
  function* approvedCompositionEffect(file: Option.Option<string>) {
    if (Option.isNone(file)) {
      return yield* ActiveApplicationCompositionService.pipe(
        Effect.flatMap(loadCheckedActiveApplicationComposition),
        Effect.mapError(() => publishFailure('Cannot load the approved active Application Composition')),
      );
    }
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(file.value).pipe(
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema), {
          onExcessProperty: 'error',
        }),
      ),
      Effect.flatMap(checkActiveApplicationCompositionSnapshot),
      Effect.mapError(() => publishFailure('Invalid, expired or missing approved Application Composition snapshot')),
    );
  },
);

/**
 * One operator pool over one login, in a layer of its own. The two logins of one publication must not share
 * `CoreDatabaseLive`: a layer is memoized, so both would get the pool built first.
 */
const operatorDatabase = <E,>(login: Layer.Layer<DatabaseConfig, E>) =>
  Layer.merge(
    Layer.effect(
      CoreDatabase,
      Effect.gen(function* operatorDatabaseService() {
        const configuration = yield* DatabaseConfig;
        return yield* makeCoreDatabase(configuration, DATABASE_POOLS.operator);
      }),
    ).pipe(Layer.provide(login)),
    Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
  );

/** The catalog and Novinky stores over the administrative login, the only writer of a release; they install no scope. */
const releaseStores = <E,>(administrative: Layer.Layer<DatabaseConfig, E>) =>
  Layer.mergeAll(AccessChangesStoreLive, AccessReleasePublicationStoreLive).pipe(
    Layer.provide(operatorDatabase(administrative)),
  );

/**
 * The publication services; no request composes them. Each tenant's intent is read under that tenant's scope, which
 * only an enrolled runtime login installs, so the loader reads over the shared runtime login, as
 * `release-full-access.mts` follows the release; the administrative login never carries a scope.
 */
export const publicationServices = <EA, ER>(logins: {
  readonly administrative: Layer.Layer<DatabaseConfig, EA>;
  readonly runtime: Layer.Layer<DatabaseConfig, ER>;
}) =>
  Layer.merge(
    releaseStores(logins.administrative),
    TenantIntentLoaderLive.pipe(Layer.provide(operatorDatabase(logins.runtime))),
  );

/** The administrative login the operator passed in `DATABASE_ADMIN_URL`. */
const administrativeLogin = Effect.fn('AccessCatalogPublication.administrativeLogin')(
  function* administrativeLoginEffect(databaseAdminUrl: string) {
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: databaseAdminUrl }).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    return Layer.succeed(DatabaseConfig, configuration);
  },
);

const catalogFailures = {
  AccessCatalogReleaseError: (error: { readonly code: string; readonly reason: string }) =>
    publishFailure(`${error.code}: ${error.reason}`),
  DatabaseConnectionError: (error: { readonly reason: string }) => publishFailure(error.reason),
};

/** A publication also opens the shared runtime login. The historical run cannot fail so, and `catchTags` refuses it. */
const publicationFailures = {
  ...catalogFailures,
  DatabaseConfigError: (error: { readonly reason: string }) =>
    publishFailure(`The shared runtime login (DATABASE_URL) that reads tenant intent is unusable: ${error.reason}`),
};

const runHistoricalFieldPaths = Effect.fn('AccessCatalogPublication.historicalFieldPaths')(
  function* runHistoricalFieldPathsEffect(input: {
    readonly check: boolean;
    readonly databaseAdminUrl: string;
    readonly file: string;
  }) {
    const modules = yield* readAccessCatalogArtifact(input.file).pipe(
      Effect.mapError((error) => publishFailure(error.reason)),
    );
    const administrative = yield* administrativeLogin(input.databaseAdminUrl);
    const stores = releaseStores(administrative);
    const report = yield* Deferred.make<HistoricalFieldPathReport>();
    yield* Layer.build(
      Layer.effectDiscard(
        recordHistoricalFieldPaths({ check: input.check, modules }).pipe(
          Effect.flatMap((recorded) => Deferred.succeed(report, recorded)),
        ),
      ).pipe(Layer.provide(stores)),
    ).pipe(Effect.catchTags(catalogFailures));
    return yield* Deferred.await(report);
  },
  Effect.scoped,
);

const reviewedCodec = Schema.fromJsonString(
  Schema.Struct({
    approvedRevision: Schema.NonEmptyString,
    missingFromBuild: Schema.NonEmptyArray(Schema.NonEmptyString),
    predecessorDigest: Schema.NonEmptyString,
    successorDigest: Schema.NonEmptyString,
  }),
);
export const reviewedOptions = Effect.fnUntraced(function* reviewedOptionsEffect(input: {
  readonly applicationLive: boolean;
  readonly check: boolean;
  readonly historicalDeclarations: Option.Option<string>;
  readonly keepSuperseded: boolean;
  readonly republishSuperseded: boolean;
  readonly reviewedTransition: Option.Option<string>;
}) {
  if (input.keepSuperseded && input.republishSuperseded) {
    return yield* refuse('Choose one of --keep-superseded and --republish-superseded');
  }
  if (
    Option.isSome(input.reviewedTransition) &&
    (!input.applicationLive ||
      input.check ||
      Option.isSome(input.historicalDeclarations) ||
      input.keepSuperseded ||
      input.republishSuperseded)
  ) {
    return yield* refuse(
      '--reviewed-transition requires --application-live and cannot combine with check, historical declarations, keep or republish',
    );
  }
  return Option.isNone(input.reviewedTransition)
    ? {}
    : {
        reviewedTransition: yield* Schema.decodeEffect(reviewedCodec, { onExcessProperty: 'error' })(
          input.reviewedTransition.value,
        ).pipe(Effect.mapError(() => publishFailure('Invalid --reviewed-transition JSON'))),
      };
});

const runAccessCatalogPublication = Effect.fn('AccessCatalogPublication.run')(
  function* runAccessCatalogPublicationEffect(input: {
    readonly approvedSnapshot: Option.Option<string>;
    readonly check: boolean;
    readonly databaseAdminUrl: string;
    readonly reviewedTransition?: NonNullable<PublishAccessReleaseInput['reviewedTransition']>;
    readonly root: string;
    readonly superseded: 'keep' | 'publish' | 'refuse';
  }) {
    const { catalog, snapshot } = yield* approvedComposition(input.approvedSnapshot);
    const { revision, shell } = snapshot.composition;
    const modules = yield* readApprovedAccessCatalog(
      input.root,
      approvedCatalogPins(catalog.contracts, shell.accessCatalogSha256),
    ).pipe(Effect.mapError((error) => publishFailure(error.reason)));
    const random = yield* SecureRandom.SecureRandom;
    const attempt = yield* random.uuidV4();
    yield* Console.log(
      `Access catalog attempt=${attempt} composition=${revision} shell=${shell.deployment.buildMarker}`,
    );
    const retired = yield* readAccessCatalogRetirements(input.root).pipe(
      Effect.mapError((error) => publishFailure(error.message)),
    );
    const administrative = yield* administrativeLogin(input.databaseAdminUrl);
    const stores = publicationServices({ administrative, runtime: DatabaseConfigLive });
    const publication = {
      approvedCompositionRevision: revision,
      check: input.check,
      modules,
      retired,
      superseded: input.superseded,
    };
    const report = yield* Deferred.make<AccessReleaseReport>();
    yield* Layer.build(
      Layer.effectDiscard(
        publishAccessCatalogRelease(
          input.reviewedTransition === undefined
            ? publication
            : { ...publication, reviewedTransition: input.reviewedTransition },
        ).pipe(Effect.flatMap((published) => Deferred.succeed(report, published))),
      ).pipe(Layer.provide(stores)),
    ).pipe(Effect.catchTags(publicationFailures));
    return { attempt, result: yield* Deferred.await(report), revision };
  },
  Effect.scoped,
);

export const candidateCheckSummary = (
  report: Pick<AccessReleaseReport, 'outcome' | 'candidateCheck'>,
  revision: string,
): string | undefined => {
  if (report.outcome === 'kept_current') {
    return 'Current release held; candidate not evaluated.';
  }
  if (report.outcome !== 'publication_required' || !report.candidateCheck) {
    return undefined;
  }
  const { frozenCount, predecessorDigest, predecessorId } = report.candidateCheck;
  return `Candidate check: predecessorId=${predecessorId} predecessorDigest=${predecessorDigest} approvedRevision=${revision} frozen=${frozenCount}`;
};

const logCatalogDiagnostics = (report: AccessReleaseReport, revision: string, check: boolean) =>
  Effect.gen(function* catalogDiagnostics() {
    if (check) {
      const summary = candidateCheckSummary(report, revision);
      if (summary !== undefined) {
        yield* Console.log(summary);
        if (
          report.candidateCheck &&
          Arr.isReadonlyArrayNonEmpty(report.missingFromBuild) &&
          report.frozen.length === 0
        ) {
          const { predecessorDigest, successorDigest } = report.candidateCheck;
          yield* Console.log(
            `Reviewed transition: ${yield* Schema.encodeEffect(reviewedCodec)({ approvedRevision: revision, missingFromBuild: report.missingFromBuild, predecessorDigest, successorDigest }).pipe(Effect.mapError((failure) => publishFailure(failure.message)))}`,
          );
        }
      }
    }
    if (report.missingFromBuild.length > 0) {
      yield* Console.log(
        `Released capabilities missing from this build (${report.missingFromBuild.length}): ${report.missingFromBuild.join(', ')}.`,
      );
    }
  });

/** What the run established about the approved revision it read; a kept release is never called a match. */
const verdictOf = (report: AccessReleaseReport, revision: string): string => {
  const composition = `approved Composition ${revision}`;
  const release = `release ${report.catalogSnapshotId ?? 'none'}`;
  const held =
    report.heldAtCurrent.length === 0
      ? ''
      : ` These capabilities keep the current declaration, not the earlier one of this build: ${report.heldAtCurrent.join(', ')}.`;
  const verdicts = {
    kept_current: `Kept ${release}; it is not verified equal to ${composition} and nothing was published.${held}`,
    no_release_yet: `No release exists yet, so nothing was compared with ${composition}.`,
    publication_required: `The ${release} differs from ${composition}.`,
    published: `Published ${release} from ${composition}.`,
    unchanged: `The ${release} matches ${composition}. A build that revision does not approve was not checked.`,
  } satisfies Record<AccessReleaseReport['outcome'], string>;
  return verdicts[report.outcome];
};

const supersededChoiceOf = (keep: boolean, republish: boolean): 'keep' | 'publish' | 'refuse' => {
  if (republish) {
    return 'publish';
  }
  return keep ? 'keep' : 'refuse';
};

const refusalsOf = (report: AccessReleaseReport, check: boolean) => {
  const refusals: string[] = [];
  if (check && report.frozen.length > 0) {
    refusals.push(
      `Repair incompatible Roles for frozen tenants: ${report.frozen.map(({ tenantId }) => tenantId).join(', ')}.`,
    );
  }
  if (report.incompleteTenants.length > 0) {
    refusals.push(
      `${check ? 'Checked the current release only. No candidate was published.' : 'Catalog release verified.'} Incomplete Novinky for ${report.incompleteTenants.join(', ')}. Retry this approved release to reconcile missing items.`,
    );
  }
  if (report.unpublished.length > 0) {
    // The build adds or changes capabilities but also lacks something released, so nothing was published.
    refusals.push(
      `The current release was kept, so these capabilities reach no tenant as this build declares them: ${report.unpublished.join(', ')}. During an application rollback, publish nothing and recover forward. To release a deliberate removal or change, run again without --keep-superseded`,
    );
  }
  return refusals;
};

const command = Command.make(
  'authorization-catalog-publish',
  {
    applicationLive: Flag.Boolean('application-live').pipe(Flag.withDefault(false)),
    approvedSnapshot: Flag.String('approved-snapshot').pipe(Flag.optional),
    check: Flag.Boolean('check').pipe(Flag.withDefault(false)),
    historicalDeclarations: Flag.String('historical-declarations').pipe(Flag.optional),
    keepSuperseded: Flag.Boolean('keep-superseded').pipe(Flag.withDefault(false)),
    republishSuperseded: Flag.Boolean('republish-superseded').pipe(Flag.withDefault(false)),
    reviewedTransition: Flag.String('reviewed-transition').pipe(Flag.optional),
    root: Flag.String('root').pipe(Flag.optional),
  },
  ({
    applicationLive,
    approvedSnapshot,
    check,
    historicalDeclarations,
    keepSuperseded,
    republishSuperseded,
    reviewedTransition,
    root,
  }) =>
    Effect.gen(function* accessCatalogPublishCommand() {
      const reviewed = yield* reviewedOptions({
        applicationLive,
        check,
        historicalDeclarations,
        keepSuperseded,
        republishSuperseded,
        reviewedTransition,
      });
      if (Option.isSome(historicalDeclarations)) {
        const url = yield* Config.Redacted('DATABASE_ADMIN_URL');
        const recorded = yield* runHistoricalFieldPaths({
          check,
          databaseAdminUrl: Redacted.value(url),
          file: historicalDeclarations.value,
        });
        for (const { capabilityKey, catalogSnapshotId, fieldPath } of recorded.paths) {
          yield* Console.log(`Release ${catalogSnapshotId}: ${capabilityKey} governs ${fieldPath}`);
        }
        return yield* Console.log(
          `${check ? 'Would record' : 'Recorded'} ${recorded.paths.length} field path(s) for release(s) ${recorded.matchedReleases.join(', ')}. Releases still without paths: ${recorded.unrecordedReleases.join(', ') || 'none'}.`,
        );
      }
      if (!check && !applicationLive) {
        return yield* refuse(
          'Publish after every instance serves this build and pass --application-live; an older instance cannot read the items a release records',
        );
      }
      const path = yield* Path.Path;
      const databaseAdminUrl = yield* Config.Redacted('DATABASE_ADMIN_URL');
      // Check and history never project access. Load the live writer before any publication can commit.
      const follow = check
        ? undefined
        : (yield* Effect.promise(async () => await import('./release-full-access.mts'))).followPublishedRelease;
      const {
        attempt,
        result: report,
        revision,
      } = yield* runAccessCatalogPublication({
        approvedSnapshot,
        check,
        databaseAdminUrl: Redacted.value(databaseAdminUrl),
        ...reviewed,
        root: Option.getOrElse(root, () => path.join(import.meta.dirname, '..')),
        superseded: supersededChoiceOf(keepSuperseded, republishSuperseded),
      });
      yield* Console.log(
        `Access catalog publication${check ? ' (check)' : ''}: ${report.outcome} release=${report.catalogSnapshotId ?? 'none'} attempt=${attempt} composition=${revision} tenants=${report.tenants} newItems=${report.recordedItems}`,
      );
      yield* Console.log(verdictOf(report, revision));
      yield* logCatalogDiagnostics(report, revision, check);
      for (const { admits, key } of report.adminAdmissionChanges) {
        yield* Console.log(
          `Administration admission change: ${key} ${admits ? 'now admits' : 'no longer admits'} a company administrator to the tenant administration surface in this build.`,
        );
      }
      for (const { issue, tenantId } of report.frozen) {
        yield* Console.log(
          `Tenant ${tenantId} could not reconcile once the release is the newest declaration: ${issue}`,
        );
      }
      const refusals = refusalsOf(report, check);
      if (refusals.length > 0) {
        return yield* refuse(refusals.join(' '));
      }
      if (check && report.outcome === 'publication_required') {
        if (republishSuperseded) {
          return yield* refuse(
            'After every instance serves this build, repeat with --republish-superseded --application-live instead of --check',
          );
        }
        if (report.missingFromBuild.length > 0) {
          return yield* refuse(
            'Review the predecessor, approved revision and missing keys before publishing with --application-live --reviewed-transition <json>',
          );
        }
        // A kept release with nothing unpublished passes; the verdict says it is not a match.
        return yield* refuse(
          `This build would be published as the next release (${report.outcome}). After every instance serves it, run: node scripts/authorization-catalog-publish.mts --keep-superseded --application-live`,
        );
      }
      // Bootstrap owns the first release. Unchanged and kept releases still repair interrupted follows.
      if (follow !== undefined && report.catalogSnapshotId !== undefined) {
        yield* Layer.build(follow(report.catalogSnapshotId, report.frozen)).pipe(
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
      Effect.provide(
        ActiveApplicationCompositionConfigLive.pipe(
          Layer.provide(ActiveApplicationCompositionSourceLive),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provide(Layer.mergeAll(nodeServicesLayer, secureRandomLayer)),
    ),
  );
  process.exitCode = Exit.match(exit, { onFailure: () => 1, onSuccess: () => 0 });
}
