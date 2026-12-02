import type { ReadServiceFactory, ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryResourceIdSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { StorefrontClientSellingLegalEntityIdSchema } from '@app/storefront-registry-contracts/resolve-storefront-client-binding';
import { Effect, Match, Option, Schema } from 'effect';

const BindingPayloadSchema = Schema.Union([
  Schema.TaggedStruct('bound', {
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    sellingLegalEntityIds: Schema.Array(StorefrontClientSellingLegalEntityIdSchema).check(Schema.isMinLength(1)),
    storefrontAppId: StorefrontApplicationIdSchema,
    storefrontApplicationId: StorefrontRegistryResourceIdSchema,
  }),
  Schema.TaggedStruct('not_bound', {}),
]);
const RowSchema = Schema.Struct({ payload: Schema.Unknown });

const readBindingRoutine = defineScopedRoutine({
  name: 'read_storefront_client_binding',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: RowSchema,
  routineKey: 'storefront-client-binding.read',
  schema: 'storefront_registry',
});

type BoundPayload = Extract<typeof BindingPayloadSchema.Type, { readonly _tag: 'bound' }>;
export type StorefrontClientBinding = Omit<BoundPayload, '_tag'>;

export interface ResolveStorefrontClientBindingPersistence {
  readonly load: (request: {
    readonly principalId: string;
    readonly storefrontAppId?: string;
  }) => Effect.Effect<Option.Option<StorefrontClientBinding>, PersistenceFailure>;
}

const unavailable = (cause: unknown): PersistenceFailure =>
  new PersistenceFailure({ cause, reason: 'Storefront client binding authority is temporarily unavailable' });

export const resolveStorefrontClientBindingPersistence = (
  transaction: ScopedRoutineInvoker,
): ResolveStorefrontClientBindingPersistence => ({
  load: (request) =>
    transaction.invoke(readBindingRoutine, [request]).pipe(
      Effect.mapError((cause: ScopedRoutineInvocationError) => unavailable(cause)),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(unavailable('The Storefront Registry owner routine returned no binding answer'))
          : Schema.decodeUnknownEffect(BindingPayloadSchema)(row.payload).pipe(Effect.mapError(unavailable)),
      ),
      Effect.map((payload) =>
        Match.value(payload).pipe(
          Match.tag('bound', ({ revision, sellingLegalEntityIds, storefrontAppId, storefrontApplicationId }) =>
            Option.some({ revision, sellingLegalEntityIds, storefrontAppId, storefrontApplicationId }),
          ),
          Match.tag('not_bound', () => Option.none<StorefrontClientBinding>()),
          Match.exhaustive,
        ),
      ),
    ),
});

export const resolveStorefrontClientBindingPersistenceForScope: ReadServiceFactory<
  ResolveStorefrontClientBindingPersistence
> = (transaction) => Effect.succeed(resolveStorefrontClientBindingPersistence(transaction));
