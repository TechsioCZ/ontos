import { randomUUID } from 'node:crypto';

import type { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { StorefrontApplicationResourceIdSchema } from '../../../../verticals/storefront-registry/shared/resources/storefront-application.ts';

const applicationResult = Schema.Struct({ storefrontApplicationId: StorefrontApplicationResourceIdSchema });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const written = Schema.TaggedStruct('written', { revision: Schema.Int });
const effectiveInterval = { effectiveFrom: '2020-01-01T00:00:00.000Z' };
const reason = 'Native Storefront Search acceptance fixture';
const command = (principalId: string, recordedAt: string) => ({
  actionInvocationId: randomUUID(),
  effectiveInterval,
  principalId,
  reason,
  recordedAt,
});

/** Uses Registry's own registration and binding routines in the disposable owner database. */
export const prepareStorefrontRegistry = Effect.fn('CommerceSearchStorefrontOAuth.registryFacts')(
  function* prepareStorefrontRegistry({
    actorPrincipalId,
    admin,
    allowedApp,
    otherApp,
    principalId,
    tenantId,
  }: {
    readonly actorPrincipalId: string;
    readonly admin: PgClient.PgClient;
    readonly allowedApp: string;
    readonly otherApp: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) {
    const scoped = <A, E, R>(run: Effect.Effect<A, E, R>) =>
      admin.withTransaction(admin`select set_config('ontos.tenant_id', ${tenantId}, true)`.pipe(Effect.andThen(run)));
    const register = (storefrontAppId: string) =>
      scoped(
        Effect.gen(function* registerActualApplication() {
          const payload = yield* encodeJson({
            ...command(actorPrincipalId, DateTime.formatIso(yield* DateTime.now)),
            allowedChannels: ['B2C', 'B2B'],
            lifecycle: 'ACTIVE',
            storefrontAppId,
          });
          const [row] = yield* admin<{ readonly payload: unknown }>`select payload from
        storefront_registry.register_storefront_application(${tenantId}::uuid, ${payload}::jsonb)`;
          return yield* Schema.decodeUnknownEffect(applicationResult)(row?.payload);
        }),
      );
    const app = yield* register(allowedApp);
    yield* register(otherApp);
    const configure = (status: 'ACTIVE' | 'REVOKED', expectedRevision: number) =>
      scoped(
        Effect.gen(function* configureActualBinding() {
          const payload = yield* encodeJson({
            ...command(actorPrincipalId, DateTime.formatIso(yield* DateTime.now)),
            allowedChannels: ['B2C'],
            expectedRevision,
            principalRef: { principalId, tenantId },
            status,
            storefrontApplicationRef: {
              moduleId: 'commerce.storefront-registry',
              resourceId: app.storefrontApplicationId,
              resourceType: 'commerce.storefront-registry.storefront-application',
              tenantId,
            },
          });
          const [row] = yield* admin<{ readonly payload: unknown }>`select payload from
          storefront_registry.configure_storefront_client_binding(${tenantId}::uuid, ${payload}::jsonb)`;
          const result = yield* Schema.decodeUnknownEffect(written)(row?.payload);
          expect(result.revision).toBe(expectedRevision + 1);
        }),
      );
    yield* configure('ACTIVE', 0);
    return { configure };
  },
);
