import type { OperationalScope } from '@app/core-runtime';
import { STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD_KEY } from '@app/shared-contracts';
import { PersistenceFailure, ScopedRoutineInvocationError } from '@app/core-runtime';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import {
  StorefrontClientSellingLegalEntityIdSchema,
  ResolveStorefrontClientBindingRequestSchema,
  ResolveStorefrontClientBindingResponseSchema,
} from '@app/storefront-registry-contracts/resolve-storefront-client-binding';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import {
  handleResolveStorefrontClientBinding,
  resolveStorefrontClientBindingRead,
} from '../../src/api/resolve-storefront-client-binding.read.ts';
import { resolveStorefrontClientBindingPersistence } from '../../src/persistence/resolve-storefront-client-binding-persistence.ts';
import type { ResolveStorefrontClientBindingPersistence } from '../../src/persistence/resolve-storefront-client-binding-persistence.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-22222222222a';
const scope: OperationalScope = {
  authMethod: 'api_key',
  correlationId: 'storefront-client-binding-read',
  principalId: clientId,
  tenantId,
};
const storefrontAppId = Schema.decodeSync(StorefrontApplicationIdSchema)('shop-cz');
const bound = {
  revision: 3,
  sellingLegalEntityIds: Schema.decodeSync(Schema.Array(StorefrontClientSellingLegalEntityIdSchema))([
    '33333333-3333-4333-8333-333333333333',
  ]),
  storefrontAppId,
  storefrontApplicationId: '44444444-4444-4444-8444-444444444444',
} as const;
const context = (services: ResolveStorefrontClientBindingPersistence) => ({
  readKey: 'commerce.storefront-registry.api.resolve-storefront-client-binding',
  scope,
  services,
});
const decode = Schema.decodeSync(ResolveStorefrontClientBindingRequestSchema);

describe('Resolve Storefront client binding governed owner read', () => {
  it('admits only the enrolled client workload and no human capability', () => {
    expect(resolveStorefrontClientBindingRead.descriptor.accessWorkload?.workloads).toEqual([
      STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD_KEY,
    ]);
    expect(resolveStorefrontClientBindingRead.descriptor.accessDeclaration).toBeUndefined();
  });

  it.effect('answers the caller Principal its own active binding, asking by the trusted scope', () =>
    Effect.gen(function* answerOwnBinding() {
      const seen: unknown[] = [];
      const output = yield* handleResolveStorefrontClientBinding(
        decode({ storefrontAppId: 'shop-cz' }),
        context({
          load: (request) => {
            seen.push(request);
            return Effect.succeed(Option.some(bound));
          },
        }),
      );
      expect(seen).toEqual([{ principalId: clientId, storefrontAppId: 'shop-cz' }]);
      expect(output.result).toEqual({ ...bound, outcome: 'BOUND' });
      expect(Schema.is(ResolveStorefrontClientBindingResponseSchema)(output.result)).toBe(true);
    }),
  );

  it.effect(
    'answers NOT_BOUND for a Principal with no active binding and UNAVAILABLE when the owner is unreadable',
    () =>
      Effect.gen(function* answerOutcomes() {
        const unbound = yield* handleResolveStorefrontClientBinding(
          decode({}),
          context({ load: () => Effect.succeed(Option.none()) }),
        );
        expect(unbound.result).toEqual({ outcome: 'NOT_BOUND' });
        const unavailable = yield* handleResolveStorefrontClientBinding(
          decode({}),
          context({ load: () => Effect.fail(new PersistenceFailure({ cause: 'down', reason: 'down' })) }),
        );
        expect(unavailable.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
      }),
  );

  it.effect('decodes the owner routine row and keeps the driver failure as the cause', () =>
    Effect.gen(function* decodeRow() {
      const found = yield* resolveStorefrontClientBindingPersistence({
        invoke: () => Effect.succeed([{ payload: { _tag: 'bound', ...bound } }]),
      }).load({ principalId: clientId });
      expect(found).toEqual(Option.some(bound));
      const none = yield* resolveStorefrontClientBindingPersistence({
        invoke: () => Effect.succeed([{ payload: { _tag: 'not_bound' } }]),
      }).load({ principalId: clientId });
      expect(Option.isNone(none)).toBe(true);
      const driverError = new ScopedRoutineInvocationError({
        code: 'scoped_routine_invocation_failed',
        constraint: Option.none(),
        ownerModuleKey: 'commerce.storefront-registry',
        postgresCode: Option.some('08006'),
        reason: 'connection lost',
        routineKey: 'storefront-client-binding.read',
      });
      const failure = yield* Effect.flip(
        resolveStorefrontClientBindingPersistence({ invoke: () => Effect.fail(driverError) }).load({
          principalId: clientId,
        }),
      );
      expect(failure.cause).toBe(driverError);
    }),
  );
});
