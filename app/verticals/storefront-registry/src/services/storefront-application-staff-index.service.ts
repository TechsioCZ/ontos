import type { OperationContextUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PersistenceFailure } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect, Option, Predicate } from 'effect';

import {
  findStorefrontApplicationListRow,
  listStorefrontApplicationPage,
} from '../persistence/storefront-application-list-rows.ts';
import type { StorefrontApplicationListRow } from '../persistence/storefront-application-list-rows.ts';
import { storefrontAdministrationPersistenceForScope } from '../persistence/storefront-administration-persistence.ts';
import type { StorefrontAdministrationPersistence } from '../persistence/storefront-administration-persistence.ts';
import {
  backfillStorefrontApplicationStaffIndexEntry,
  storefrontApplicationStaffIndexUnit,
  tombstoneStorefrontApplicationStaffIndexEntry,
  upsertStorefrontApplicationStaffIndexEntry,
} from '../search/storefront-application.staff-index.ts';
import type { StorefrontApplicationStaffIndexEntry } from '../search/storefront-application.staff-index.ts';

/*
 * The Storefront application unit (`commerce.storefront-registry.storefront-application`) of the OntOS Search staff
 * corpus. An application is listed under the staff LIST read `commerce.storefront-registry.storefront-application.list`,
 * which lists every application of the tenant, so an entry carries no legal entity and only the application id as its
 * record key. It shows what that list shows: the storefront app id (title and hit title), and the channels and
 * lifecycle of the current revision (secondary). Registering and revising an application write its entry in the same
 * transaction; a retired application is tombstoned and the first build skips it. The entry's version is the current
 * revision.
 */

/** Every indexed fact is shown in the application list to every caller who may list Storefront applications. */
const SHOWN = { display: true, match: true } as const;

/** The staff entry of one listed Storefront application. */
export const storefrontApplicationStaffIndexEntry = (
  application: StorefrontApplicationListRow,
): StorefrontApplicationStaffIndexEntry => ({
  fields: {
    allowedChannels: { grants: SHOWN, value: application.allowedChannels.join(' ') },
    lifecycle: { grants: SHOWN, value: application.lifecycle },
    storefrontAppId: { grants: SHOWN, value: application.storefrontAppId },
  },
  listAccess: { recordKey: application.storefrontApplicationId },
  resourceId: application.storefrontApplicationId,
  title: application.storefrontAppId,
  version: application.version,
});

/** A refused staff write fails the application change: the application and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure) =>
  Effect.logWarning('A Storefront application staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(
      Effect.fail(
        new PersistenceFailure({ cause: failure, reason: 'Storefront application staff search write failed' }),
      ),
    ),
  );

/**
 * Writes the staff entry of the Storefront application `storefrontApplicationId` in the business transaction
 * `transaction`, from the application as that transaction left it.
 */
export const writeStorefrontApplicationStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  storefrontApplicationId: string,
): Effect.Effect<void, PersistenceFailure, CoreSearchStaffWriters> =>
  findStorefrontApplicationListRow(transaction, storefrontApplicationId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (application) =>
          withStaffWriterOf(
            transaction,
            application.lifecycle === 'RETIRED'
              ? tombstoneStorefrontApplicationStaffIndexEntry(
                  application.storefrontApplicationId,
                  application.version,
                  undefined,
                  scope,
                )
              : upsertStorefrontApplicationStaffIndexEntry(storefrontApplicationStaffIndexEntry(application), scope),
          ).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
            }),
          ),
      }),
    ),
  );

/**
 * The Storefront administration services of the application Actions: registering and revising an application also
 * write its staff entry in the same transaction, on the staff writers the Action runtime provides.
 */
export const storefrontApplicationStaffSearchedService = Effect.fn('StorefrontApplicationStaffIndex.actionServices')(
  function* storefrontApplicationStaffSearchedService(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    compositionRevision: string,
  ): Effect.fn.Return<StorefrontAdministrationPersistence, OperationContextUnavailable, CoreSearchStaffWriters> {
    const persistence = yield* storefrontAdministrationPersistenceForScope(transaction, scope, compositionRevision);
    const writers = Context.make(CoreSearchStaffWriters, yield* CoreSearchStaffWriters);
    const writeEntry = (storefrontApplicationId: string) =>
      writeStorefrontApplicationStaffEntry(transaction, scope, storefrontApplicationId).pipe(
        Effect.provideContext(writers),
      );
    const searched: StorefrontAdministrationPersistence = {
      ...persistence,
      register: (command) =>
        persistence
          .register(command)
          .pipe(
            Effect.tap((outcome) =>
              Predicate.isTagged(outcome, 'created') || Predicate.isTagged(outcome, 'reused')
                ? writeEntry(outcome.storefrontApplicationId)
                : Effect.void,
            ),
          ),
      revise: (command) =>
        persistence
          .revise(command)
          .pipe(
            Effect.tap((outcome) =>
              Predicate.isTagged(outcome, 'revised') || Predicate.isTagged(outcome, 'reused')
                ? writeEntry(outcome.storefrontApplicationId)
                : Effect.void,
            ),
          ),
    };
    return Object.freeze(searched);
  },
);

/** Storefront applications backfilled per short tenant transaction of the first build. */
const STOREFRONT_APPLICATION_STAFF_BUILD_PAGE_SIZE = 200;

/** The first build of the Storefront application unit in every Tenant Core provisioned it in. */
export const StorefrontApplicationStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (application: StorefrontApplicationListRow, rebuildEpoch, scope) =>
    application.lifecycle === 'RETIRED'
      ? Effect.void
      : backfillStorefrontApplicationStaffIndexEntry(
          storefrontApplicationStaffIndexEntry(application),
          rebuildEpoch,
          scope,
        ),
  pageSize: STOREFRONT_APPLICATION_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: listStorefrontApplicationPage,
  resourceId: (application) => application.storefrontApplicationId,
  unit: storefrontApplicationStaffIndexUnit,
});
