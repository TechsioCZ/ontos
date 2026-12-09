import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { ListedPriceGroupSchema } from '../../shared/apis/list-price-groups.ts';
import { PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';

/**
 * One listed Price Group with its latest definition revision, as the staff LIST read and its OntOS Search entry show
 * it, and `version`: the last catalog revision that changed it (canonical decimal text).
 */
export const PriceGroupListRowSchema = Schema.Struct({
  ...ListedPriceGroupSchema.fields,
  version: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
export type PriceGroupListRow = typeof PriceGroupListRowSchema.Type;

/** `price_group_catalog.list_price_groups`: a page after a Price Group id, or one Price Group. */
const listPriceGroupsRoutine = defineScopedRoutine({
  name: 'list_price_groups',
  ownerModuleKey: 'pricing.price-group-catalog',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ payload: PriceGroupListRowSchema }),
  routineKey: 'catalog.list-price-groups',
  schema: 'price_group_catalog',
});

type RoutineTransaction = Pick<ScopedTransactionExecutor, 'invoke'>;

const unavailable = (cause: unknown) => {
  const failure = new PriceGroupPersistenceUnavailable({
    code: 'price_group_persistence_unavailable',
    reason: 'Price Group Catalog persistence is temporarily unavailable',
    retryable: true,
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

const invokeList = (
  transaction: RoutineTransaction,
  afterPriceGroupId: string | null,
  priceGroupId: string | null,
  limit: number,
): Effect.Effect<readonly PriceGroupListRow[], PriceGroupPersistenceUnavailable> =>
  transaction.invoke(listPriceGroupsRoutine, [afterPriceGroupId, priceGroupId, limit]).pipe(
    Effect.map((rows) => rows.map(({ payload }) => payload)),
    Effect.mapError(unavailable),
  );

/** At most `limit` Price Groups of the Tenant after `afterPriceGroupId`, in Price Group id order. */
export const listPriceGroupPage = (
  transaction: RoutineTransaction,
  afterPriceGroupId: string | undefined,
  limit: number,
): Effect.Effect<readonly PriceGroupListRow[], PriceGroupPersistenceUnavailable> =>
  invokeList(transaction, afterPriceGroupId ?? null, null, limit);

/** The listed facts of one Price Group of the Tenant, when it exists. */
export const findPriceGroupListRow = (
  transaction: RoutineTransaction,
  priceGroupId: string,
): Effect.Effect<Option.Option<PriceGroupListRow>, PriceGroupPersistenceUnavailable> =>
  invokeList(transaction, null, priceGroupId, 1).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));
