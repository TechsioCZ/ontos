import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { ListedStorefrontApplicationSchema } from '../../shared/apis/list-storefront-applications.ts';

/**
 * One listed Storefront application with its current revision, as the staff LIST read and its OntOS Search entry show
 * it, and `version`: its current revision (canonical decimal text).
 */
export const StorefrontApplicationListRowSchema = Schema.Struct({
  ...ListedStorefrontApplicationSchema.fields,
  version: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
});
export type StorefrontApplicationListRow = typeof StorefrontApplicationListRowSchema.Type;

/** `storefront_registry.list_storefront_applications`: a page after an application id, or one application. */
const listStorefrontApplicationsRoutine = defineScopedRoutine({
  name: 'list_storefront_applications',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ payload: StorefrontApplicationListRowSchema }),
  routineKey: 'storefront-administration.list-applications',
  schema: 'storefront_registry',
});

type RoutineTransaction = Pick<ScopedTransactionExecutor, 'invoke'>;

const unavailable = (cause: unknown) =>
  new PersistenceFailure({ cause, reason: 'Storefront Registry persistence is temporarily unavailable' });

const invokeList = (
  transaction: RoutineTransaction,
  afterStorefrontApplicationId: string | null,
  storefrontApplicationId: string | null,
  limit: number,
): Effect.Effect<readonly StorefrontApplicationListRow[], PersistenceFailure> =>
  transaction
    .invoke(listStorefrontApplicationsRoutine, [afterStorefrontApplicationId, storefrontApplicationId, limit])
    .pipe(
      Effect.map((rows) => rows.map(({ payload }) => payload)),
      Effect.mapError(unavailable),
    );

/** At most `limit` Storefront applications of the tenant after `afterStorefrontApplicationId`, in id order. */
export const listStorefrontApplicationPage = (
  transaction: RoutineTransaction,
  afterStorefrontApplicationId: string | undefined,
  limit: number,
): Effect.Effect<readonly StorefrontApplicationListRow[], PersistenceFailure> =>
  invokeList(transaction, afterStorefrontApplicationId ?? null, null, limit);

/** The listed facts of one Storefront application of the tenant, when it exists. */
export const findStorefrontApplicationListRow = (
  transaction: RoutineTransaction,
  storefrontApplicationId: string,
): Effect.Effect<Option.Option<StorefrontApplicationListRow>, PersistenceFailure> =>
  invokeList(transaction, null, storefrontApplicationId, 1).pipe(Effect.map(([row]) => Option.fromUndefinedOr(row)));
