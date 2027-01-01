import type { AnyRelations } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import type { APIError } from 'better-auth';
import { Context, Schema } from 'effect';
import type { Effect } from 'effect';

export type EffectDrizzleAuthTransaction = Parameters<Parameters<EffectPgDatabase<AnyRelations>['transaction']>[0]>[0];
export const ConsumedRowSchema = Schema.Record(Schema.String, Schema.Unknown);

const EffectDrizzleAuthWriteSchema = Schema.Literals([
  'consumeOne',
  'create',
  'delete',
  'deleteMany',
  'update',
  'updateMany',
]);
export type EffectDrizzleAuthWrite = typeof EffectDrizzleAuthWriteSchema.Type;

/**
 * `afterConsume` runs only for a successful native consume inside its owning transaction; failure rolls everything back.
 *
 * `beforeWrite` may return what must run first in the transaction of one write. A write outside a Better Auth
 * transaction then gets its own, except a consume, which runs as it is. An `APIError` refuses the write and reaches
 * Better Auth's caller unchanged. The hook is called synchronously in Better Auth's async context, before any connection wait.
 */
export class EffectDrizzleAuthTransactionHooks extends Context.Service<
  EffectDrizzleAuthTransactionHooks,
  {
    readonly afterConsume: (
      transaction: EffectDrizzleAuthTransaction,
      model: string,
      row: typeof ConsumedRowSchema.Type,
    ) => Effect.Effect<void>;
    readonly beforeWrite?: (
      operation: EffectDrizzleAuthWrite,
      model: string,
    ) =>
      | ((transaction: EffectDrizzleAuthTransaction) => Effect.Effect<void, APIError | EffectDrizzleQueryError>)
      | undefined;
  }
>()('@app/better-auth-effect-drizzle/transaction-hooks/EffectDrizzleAuthTransactionHooks') {}
