import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { Effect, Option, Schema } from 'effect';

import { ListedMarketSchema } from '../../shared/apis/list-markets.ts';
import { MarketAdministrationPersistenceUnavailable } from './market-administration-persistence.ts';

/**
 * One listed Market with its current definition and lifecycle, as the staff LIST read and its OntOS Search entry show
 * it, its selling legal entity and `version`: its aggregate revision (canonical decimal text).
 */
export const MarketListRowSchema = Schema.Struct({
  ...ListedMarketSchema.fields,
  /** When the Market is scheduled to retire, in Unix epoch milliseconds. */
  retirementEffectiveAtEpochMillis: Schema.optionalKey(Schema.Int),
  sellingLegalEntityId: LegalEntityIdSchema,
  version: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
export type MarketListRow = typeof MarketListRowSchema.Type;

/**
 * `commerce_market_catalog.list_markets`: a page after a Market id, or one Market, of the session's selling legal
 * entity, or of every seller of the tenant under a tenant-wide session.
 */
const listMarketsRoutine = defineScopedRoutine({
  name: 'list_markets',
  ownerModuleKey: 'commerce.market-catalog',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ payload: MarketListRowSchema }),
  routineKey: 'market-catalog.list-markets',
  schema: 'commerce_market_catalog',
});

const unavailable = (cause: unknown) => {
  const failure = new MarketAdministrationPersistenceUnavailable({
    code: 'market_administration_persistence_unavailable',
    reason: 'Market Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

const invokeList = (
  transaction: ScopedRoutineInvoker,
  afterMarketId: string | null,
  marketId: string | null,
  limit: number,
): Effect.Effect<readonly MarketListRow[], MarketAdministrationPersistenceUnavailable> =>
  transaction.invoke(listMarketsRoutine, [afterMarketId, marketId, limit]).pipe(
    Effect.map((rows) => rows.map(({ payload }) => payload)),
    Effect.mapError(unavailable),
  );

/** At most `limit` Markets of the session after `afterMarketId`, in Market id order. */
export const listMarketPage = (
  transaction: ScopedRoutineInvoker,
  afterMarketId: string | undefined,
  limit: number,
): Effect.Effect<readonly MarketListRow[], MarketAdministrationPersistenceUnavailable> =>
  invokeList(transaction, afterMarketId ?? null, null, limit);

/** The listed facts of one Market of the session, when it exists. */
export const findMarketListRow = (
  transaction: ScopedRoutineInvoker,
  marketId: string,
): Effect.Effect<Option.Option<MarketListRow>, MarketAdministrationPersistenceUnavailable> =>
  invokeList(transaction, null, marketId, 1).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));
