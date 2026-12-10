import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, DateTime, Effect, Option } from 'effect';

import { MarketAdministrationPersistenceUnavailable } from '../persistence/market-administration-persistence.ts';
import { findMarketListRow, listMarketPage } from '../persistence/market-list-rows.ts';
import type { MarketListRow } from '../persistence/market-list-rows.ts';
import {
  backfillMarketStaffIndexEntry,
  marketStaffIndexUnit,
  tombstoneMarketStaffIndexEntry,
  upsertMarketStaffIndexEntry,
} from '../search/market.staff-index.ts';
import type { MarketStaffIndexContradictoryGrants, MarketStaffIndexEntry } from '../search/market.staff-index.ts';
import { marketAdministrationService } from './market-administration.service.ts';
import type { MarketAdministrationService } from './market-administration.service.ts';

/*
 * The Market unit (`commerce.market-catalog.market`) of the OntOS Search staff corpus. A Market is listed under the
 * seller-scoped staff LIST read `commerce.market-catalog.market.list`, which lists every Market the selected legal
 * entity sells in, so an entry carries the selling legal entity and only the Market id as its record key. It shows
 * what that list shows: the purpose (title and hit title), the jurisdictions, channels and supported locales of the
 * current definition (secondary) and the market code (exact code). Creating a Market, revising its definition and
 * every lifecycle change write the entry in the same transaction; a retired Market is tombstoned and the first build
 * skips it. The entry's version is the Market's aggregate revision.
 */

/** Every indexed fact is shown in the Market list to every caller who may list the seller's Markets. */
const SHOWN = { display: true, match: true } as const;

/** The staff entry of one listed Market. */
export const marketStaffIndexEntry = (market: MarketListRow): MarketStaffIndexEntry => {
  const entry: MarketStaffIndexEntry = {
    fields: {
      channels: { grants: SHOWN, value: market.channels.join(' ') },
      jurisdictions: { grants: SHOWN, value: market.jurisdictions.join(' ') },
      marketCode: [{ grants: SHOWN, value: market.marketCode }],
      purpose: { grants: SHOWN, value: market.purpose },
      supportedLocales: { grants: SHOWN, value: market.supportedLocales.join(' ') },
    },
    legalEntityId: market.sellingLegalEntityId,
    listAccess: { recordKey: market.marketId },
    resourceId: market.marketId,
    title: market.purpose,
    version: market.version,
  };
  return market.retirementEffectiveAt === undefined
    ? entry
    : { ...entry, expiresAtEpochMillis: DateTime.toEpochMillis(market.retirementEffectiveAt) };
};

const unavailable = () =>
  new MarketAdministrationPersistenceUnavailable({
    code: 'market_administration_persistence_unavailable',
    reason: 'Market Catalog persistence is temporarily unavailable',
  });

/** A refused staff write fails the Market change: the Market and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | MarketStaffIndexContradictoryGrants) =>
  Effect.logWarning('A Market staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

/**
 * Writes the staff entry of the Market `marketId` in the business transaction `transaction`, from the Market as that
 * transaction left it, so the entry changes in the commit that changes the Market.
 */
export const writeMarketStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  marketId: string,
): Effect.Effect<void, MarketAdministrationPersistenceUnavailable, CoreSearchStaffWriters> =>
  findMarketListRow(transaction, marketId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (market) =>
          withStaffWriterOf(
            transaction,
            market.lifecycle === 'RETIRED'
              ? tombstoneMarketStaffIndexEntry(market.marketId, market.version, market.sellingLegalEntityId, scope)
              : upsertMarketStaffIndexEntry(marketStaffIndexEntry(market), scope),
          ).pipe(
            Effect.asVoid,
            Effect.catchTags({
              CoreSearchProjectionInvalid: refused,
              CoreSearchProjectionUnavailable: refused,
              CoreSearchStaffNotProvisioned: refused,
              MarketStaffIndexContradictoryGrants: refused,
            }),
          ),
      }),
    ),
  );

/**
 * The Market administration services of the Market Actions: creating a Market, revising its definition and every
 * lifecycle change also write the Market's staff entry in the same transaction, on the staff writers the Action
 * runtime provides.
 */
export const marketStaffSearchedService = Effect.fn('MarketStaffIndex.actionServices')(
  function* marketStaffSearchedService(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    compositionRevision: string,
  ) {
    const [administration, writers] = yield* Effect.all(
      [marketAdministrationService(transaction, scope, compositionRevision), CoreSearchStaffWriters],
      { concurrency: 1 },
    );
    const writeEntry = (marketId: string) =>
      writeMarketStaffEntry(transaction, scope, marketId).pipe(
        Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
      );
    const searched: MarketAdministrationService = {
      ...administration,
      createMarket: (input) => administration.createMarket(input).pipe(Effect.tap(() => writeEntry(input.marketId))),
      reviseMarketDefinition: (input) =>
        administration.reviseMarketDefinition(input).pipe(Effect.tap(() => writeEntry(input.marketRef.resourceId))),
      transitionLifecycle: (input) =>
        administration.transitionLifecycle(input).pipe(Effect.tap(() => writeEntry(input.marketId))),
    };
    return Object.freeze(searched);
  },
);

/** Markets backfilled per short tenant-wide transaction of the first build. */
const MARKET_STAFF_BUILD_PAGE_SIZE = 200;

/**
 * The first build of the Market unit in every Tenant Core provisioned it in. It runs tenant-wide, so the owner routine
 * lists every seller's Markets and each entry names its own selling legal entity.
 */
export const MarketStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (market: MarketListRow, rebuildEpoch, scope) =>
    market.lifecycle === 'RETIRED'
      ? Effect.void
      : backfillMarketStaffIndexEntry(marketStaffIndexEntry(market), rebuildEpoch, scope),
  pageSize: MARKET_STAFF_BUILD_PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: listMarketPage,
  resourceId: (market) => market.marketId,
  unit: marketStaffIndexUnit,
});
