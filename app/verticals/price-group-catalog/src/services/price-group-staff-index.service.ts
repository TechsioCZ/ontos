import type { OperationContextUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect, Option } from 'effect';

import { PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';
import { priceGroupCatalogPersistenceForScope } from '../persistence/price-group-catalog-persistence.ts';
import type { PriceGroupCatalogPersistence } from '../persistence/price-group-catalog-persistence.ts';
import { findPriceGroupListRow, listPriceGroupPage } from '../persistence/price-group-list-rows.ts';
import type { PriceGroupListRow } from '../persistence/price-group-list-rows.ts';
import {
  backfillPriceGroupStaffIndexEntry,
  priceGroupStaffIndexUnit,
  tombstonePriceGroupStaffIndexEntry,
  upsertPriceGroupStaffIndexEntry,
} from '../search/price-group.staff-index.ts';
import type {
  PriceGroupStaffIndexContradictoryGrants,
  PriceGroupStaffIndexEntry,
} from '../search/price-group.staff-index.ts';

/*
 * The Price Group unit (`pricing.price-group-catalog.price-group`) of the OntOS Search staff corpus. A Price Group is
 * listed under the staff LIST read `pricing.price-group-catalog.price-group.list`, which lists every Price Group of the
 * Tenant, so an entry carries no legal entity and only the Price Group id as its record key. It shows what that list
 * shows: the display name (title and hit title), the classification purpose (secondary), the description (body) and
 * the business code (exact code), all of the latest definition revision. Creating a Price Group, revising its
 * definition and retiring it write the entry in the same transaction; a retired Price Group is tombstoned and the
 * first build skips it. The entry's version is the last catalog revision that changed the Price Group.
 */

/** Every indexed fact is shown in the Price Group list to every caller who may list Price Groups. */
const SHOWN = { display: true, match: true } as const;

/** The staff entry of one listed Price Group. */
export const priceGroupStaffIndexEntry = (priceGroup: PriceGroupListRow): PriceGroupStaffIndexEntry => ({
  fields: {
    businessCode: [{ grants: SHOWN, value: priceGroup.businessCode }],
    classificationPurpose: { grants: SHOWN, value: priceGroup.classificationPurpose },
    description: { grants: SHOWN, value: priceGroup.description },
    displayName: { grants: SHOWN, value: priceGroup.displayName },
  },
  listAccess: { recordKey: priceGroup.priceGroupId },
  resourceId: priceGroup.priceGroupId,
  title: priceGroup.displayName,
  version: priceGroup.version,
});

const unavailable = () =>
  new PriceGroupPersistenceUnavailable({
    code: 'price_group_persistence_unavailable',
    reason: 'Price Group Catalog persistence is temporarily unavailable',
    retryable: true,
  });

/** A refused staff write fails the Price Group change: the Price Group and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | PriceGroupStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Price Group staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

/**
 * Writes the staff entry of the Price Group `priceGroupId` in the business transaction `transaction`, from the Price
 * Group as that transaction left it, so the entry changes in the commit that changes the Price Group.
 */
export const writePriceGroupStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  priceGroupId: string,
): Effect.Effect<void, PriceGroupPersistenceUnavailable, CoreSearchStaffWriters> =>
  findPriceGroupListRow(transaction, priceGroupId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (priceGroup) =>
          withStaffWriterOf(
            transaction,
            priceGroup.lifecycleState === 'RETIRED'
              ? tombstonePriceGroupStaffIndexEntry(priceGroup.priceGroupId, priceGroup.version, scope)
              : upsertPriceGroupStaffIndexEntry(priceGroupStaffIndexEntry(priceGroup), scope),
          ).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
              PriceGroupStaffIndexContradictoryGrants: refused,
            }),
          ),
      }),
    ),
  );

/**
 * The Price Group persistence of the Price Group Actions: every change (create, definition revision, retire) also
 * writes the Price Group's staff entry in the same transaction, on the staff writers the Action runtime provides.
 */
export const priceGroupStaffSearchedPersistenceForScope = Effect.fn('PriceGroupStaffIndex.actionPersistence')(
  function* priceGroupStaffSearchedPersistenceForScope(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
  ): Effect.fn.Return<PriceGroupCatalogPersistence, OperationContextUnavailable, CoreSearchStaffWriters> {
    const persistence = yield* priceGroupCatalogPersistenceForScope(transaction, scope);
    const writers = yield* CoreSearchStaffWriters;
    const writeEntry = (priceGroupId: string) =>
      writePriceGroupStaffEntry(transaction, scope, priceGroupId).pipe(
        Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
      );
    const searched: PriceGroupCatalogPersistence = {
      ...persistence,
      createDefinitionRevision: (input) =>
        persistence
          .createDefinitionRevision(input)
          .pipe(Effect.tap(() => writeEntry(input.expectedCurrent.priceGroupRef.resourceId))),
      createPriceGroup: (input) =>
        persistence
          .createPriceGroup(input)
          .pipe(Effect.tap(({ businessResult }) => writeEntry(businessResult.identity.priceGroupRef.resourceId))),
      retirePriceGroup: (input) =>
        persistence
          .retirePriceGroup(input)
          .pipe(Effect.tap(() => writeEntry(input.expectedCurrent.priceGroupRef.resourceId))),
    };
    return Object.freeze(searched);
  },
);

/** Price Groups backfilled per short Tenant transaction of the first build. */
const PRICE_GROUP_STAFF_BUILD_PAGE_SIZE = 200;

/** The first build of the Price Group unit in every Tenant Core provisioned it in. */
export const PriceGroupStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (priceGroup: PriceGroupListRow, rebuildEpoch, scope) =>
    priceGroup.lifecycleState === 'RETIRED'
      ? Effect.void
      : backfillPriceGroupStaffIndexEntry(priceGroupStaffIndexEntry(priceGroup), rebuildEpoch, scope),
  pageSize: PRICE_GROUP_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: listPriceGroupPage,
  resourceId: (priceGroup) => priceGroup.priceGroupId,
  unit: priceGroupStaffIndexUnit,
});
