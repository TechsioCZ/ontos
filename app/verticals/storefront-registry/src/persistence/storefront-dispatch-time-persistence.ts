import type { ReadServiceFactory, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import { StorefrontDispatchTimeResponseSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import type {
  StorefrontDispatchTimeRequest,
  StorefrontDispatchTimeResponse,
} from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { Effect, Schema } from 'effect';

const readDispatchTimeRoutine = defineScopedRoutine({
  name: 'read_storefront_dispatch_time',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'storefront-dispatch-time.read',
  schema: 'storefront_registry',
});

export interface StorefrontDispatchTimePersistence {
  readonly load: (
    request: StorefrontDispatchTimeRequest,
  ) => Effect.Effect<StorefrontDispatchTimeResponse, PersistenceFailure>;
}

const unavailable = (cause: unknown): PersistenceFailure =>
  new PersistenceFailure({ cause, reason: 'Storefront dispatch time authority is temporarily unavailable' });

export const storefrontDispatchTimePersistence = (
  transaction: ScopedRoutineInvoker,
): StorefrontDispatchTimePersistence => ({
  load: (request) =>
    transaction.invoke(readDispatchTimeRoutine, [request]).pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(unavailable('The Storefront Registry owner routine returned no dispatch time answer'))
          : Schema.decodeUnknownEffect(StorefrontDispatchTimeResponseSchema)(row.payload).pipe(
              Effect.mapError(unavailable),
            ),
      ),
    ),
});

export const storefrontDispatchTimePersistenceForScope: ReadServiceFactory<StorefrontDispatchTimePersistence> = (
  transaction,
) => Effect.succeed(storefrontDispatchTimePersistence(transaction));
