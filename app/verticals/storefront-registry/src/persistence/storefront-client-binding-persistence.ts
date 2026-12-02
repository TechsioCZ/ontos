import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { ActionInvocationIdSchema, PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import type {
  CurrentStorefrontClientBindingRequest,
  CurrentStorefrontClientBindingResponse,
} from '@app/storefront-registry-contracts/current-storefront-client-binding';
import { CurrentStorefrontClientBindingResponseSchema } from '@app/storefront-registry-contracts/current-storefront-client-binding';
import { Effect, Schema } from 'effect';
import type { ConfigureStorefrontClientBindingPayload } from '../../shared/storefront-client-binding.ts';

const row = Schema.Struct({ payload: Schema.Unknown });
const parameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'input', type: 'jsonb' },
] as const;
export const configureStorefrontClientBindingRoutine = defineScopedRoutine({
  name: 'configure_storefront_client_binding',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters,
  resultSchema: row,
  routineKey: 'storefront-client-binding.configure',
  schema: 'storefront_registry',
});
export const currentStorefrontClientBindingRoutine = defineScopedRoutine({
  name: 'read_current_storefront_client_binding',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters,
  resultSchema: row,
  routineKey: 'storefront-client-binding.current',
  schema: 'storefront_registry',
});
const positiveRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const configureOutcome = Schema.Union([
  Schema.TaggedStruct('written', { revision: positiveRevision }),
  Schema.TaggedStruct('reused', { revision: positiveRevision }),
  Schema.TaggedStruct('binding_revision_conflict', {
    actualRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.TaggedStruct('binding_request_conflict', {}),
  Schema.TaggedStruct('binding_application_not_current', {}),
  Schema.TaggedStruct('binding_channel_not_allowed', {}),
]);

const commandContextSchema = Schema.Struct({
  actionInvocationId: Schema.toEncoded(ActionInvocationIdSchema),
  principalId: Schema.toEncoded(PrincipalIdSchema),
  recordedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
});
export type StorefrontClientBindingCommand = ConfigureStorefrontClientBindingPayload & typeof commandContextSchema.Type;
export interface StorefrontClientBindingPersistence {
  readonly configure: (
    command: StorefrontClientBindingCommand,
  ) => Effect.Effect<typeof configureOutcome.Type, PersistenceFailure>;
  readonly current: (
    input: CurrentStorefrontClientBindingRequest,
  ) => Effect.Effect<CurrentStorefrontClientBindingResponse, PersistenceFailure>;
}

const unavailable = (cause: unknown) =>
  new PersistenceFailure({ cause, reason: 'Storefront client binding persistence is temporarily unavailable' });

const invoke = <Value>(
  transaction: ScopedRoutineInvoker,
  routine: typeof configureStorefrontClientBindingRoutine,
  input: StorefrontClientBindingCommand | CurrentStorefrontClientBindingRequest,
  decoder: Schema.Decoder<Value>,
): Effect.Effect<Value, PersistenceFailure> =>
  transaction.invoke(routine, [input]).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap(([result]) =>
      result === undefined
        ? Effect.fail(unavailable('The binding routine returned no result'))
        : Schema.decodeUnknownEffect(decoder)(result.payload).pipe(Effect.mapError(unavailable)),
    ),
  );

export const storefrontClientBindingPersistence = (
  transaction: ScopedRoutineInvoker,
): StorefrontClientBindingPersistence => ({
  configure: (command) => invoke(transaction, configureStorefrontClientBindingRoutine, command, configureOutcome),
  current: (input) =>
    invoke(transaction, currentStorefrontClientBindingRoutine, input, CurrentStorefrontClientBindingResponseSchema),
});
