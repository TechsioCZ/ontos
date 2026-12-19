import { StorefrontAddressesRequestSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { handleStorefrontAddresses } from '../../src/api/storefront-addresses.read.ts';
import type { OperationalScope } from '@app/core-runtime';
import { PersistenceFailure, ScopedRoutineInvocationError } from '@app/core-runtime';
import { STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD_KEY } from '@app/shared-contracts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import {
  STOREFRONT_APPLICATION_HOSTS_LIMIT,
  StorefrontApplicationHostSchema,
  StorefrontApplicationHostsRequestSchema,
  StorefrontApplicationHostsResponseSchema,
} from '@app/storefront-registry-contracts/storefront-application-hosts';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import {
  handleStorefrontApplicationHosts,
  storefrontApplicationHostsRead,
} from '../../src/api/storefront-application-hosts.read.ts';
import { storefrontApplicationHostsPersistence } from '../../src/persistence/storefront-application-hosts-persistence.ts';
import type { StorefrontApplicationHostsPersistence } from '../../src/persistence/storefront-application-hosts-persistence.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-22222222222a';
const scope: OperationalScope = {
  authMethod: 'api_key',
  correlationId: 'storefront-application-hosts-read',
  principalId: clientId,
  tenantId,
};
const found = {
  hosts: Schema.decodeUnknownSync(Schema.Array(StorefrontApplicationHostSchema))([
    { host: 'obchod.example.cz', revision: 1, state: 'CURRENT' },
    { host: 'stary.example.cz', revision: 2, state: 'RELEASED' },
  ]),
  lifecycle: 'ACTIVE',
  storefrontAppId: Schema.decodeSync(StorefrontApplicationIdSchema)('shop-cz'),
  storefrontApplicationId: '44444444-4444-4444-8444-444444444444',
  tenantId,
} as const;
const context = (services: StorefrontApplicationHostsPersistence) => ({
  readKey: 'commerce.storefront-registry.api.storefront-application-hosts',
  scope,
  services,
});
const decode = Schema.decodeSync(StorefrontApplicationHostsRequestSchema);
const decodeResponse = Schema.decodeUnknownSync(StorefrontApplicationHostsResponseSchema);
const listing = (index: number) => ({ host: `h${index}.example.cz`, revision: 1, state: 'CURRENT' });

describe('Storefront application hosts governed owner read', () => {
  it('admits only the enrolled client workload and no human capability', () => {
    expect(storefrontApplicationHostsRead.descriptor.accessWorkload?.workloads).toEqual([
      STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD_KEY,
    ]);
    expect(storefrontApplicationHostsRead.descriptor.accessDeclaration).toBeUndefined();
  });

  it('admits the Storefront API edge to relay the same read for the verified client, and no other module', () => {
    expect(storefrontApplicationHostsRead.descriptor.accessActor).toMatchObject({
      callers: ['commerce-storefront-api'],
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    });
  });

  it.effect('asks by the trusted scope and answers the hosts of the caller own application', () =>
    Effect.gen(function* answerOwnHosts() {
      const seen: unknown[] = [];
      const output = yield* handleStorefrontApplicationHosts(
        decode({}),
        context({
          load: (request) => {
            seen.push(request);
            return Effect.succeed(Option.some(found));
          },
        }),
      );
      expect(seen).toEqual([{ principalId: clientId }]);
      expect(output.result).toEqual({ ...found, outcome: 'BOUND' });
      expect(Schema.is(StorefrontApplicationHostsResponseSchema)(output.result)).toBe(true);
    }),
  );

  it.effect('answers NOT_BOUND without a binding and UNAVAILABLE when the Registry is unreadable', () =>
    Effect.gen(function* answerOutcomes() {
      const unbound = yield* handleStorefrontApplicationHosts(
        decode({}),
        context({ load: () => Effect.succeed(Option.none()) }),
      );
      expect(unbound.result).toEqual({ outcome: 'NOT_BOUND' });
      const unavailable = yield* handleStorefrontApplicationHosts(
        decode({}),
        context({ load: () => Effect.fail(new PersistenceFailure({ cause: 'down', reason: 'down' })) }),
      );
      expect(unavailable.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    }),
  );

  it('refuses an answer that lists more hosts than an application may hold or a host that is not normalized', () => {
    const base = { ...found, outcome: 'BOUND' };
    expect(() =>
      decodeResponse({
        ...base,
        hosts: Array.from({ length: STOREFRONT_APPLICATION_HOSTS_LIMIT + 1 }, (_, index) => listing(index)),
      }),
    ).toThrow();
    expect(() =>
      decodeResponse({ ...base, hosts: [{ host: 'Obchod.Example.CZ', revision: 1, state: 'CURRENT' }] }),
    ).toThrow();
    expect(() => decodeResponse({ ...base, lifecycle: 'DELETED' })).toThrow();
  });

  it.effect(
    'decodes the owner routine row, fails an invalid one closed and keeps the driver failure as the cause',
    () =>
      Effect.gen(function* decodeRow() {
        const loaded = yield* storefrontApplicationHostsPersistence({
          invoke: () => Effect.succeed([{ payload: { _tag: 'bound', ...found } }]),
        }).load({ principalId: clientId });
        expect(loaded).toEqual(Option.some(found));
        const none = yield* storefrontApplicationHostsPersistence({
          invoke: () => Effect.succeed([{ payload: { _tag: 'not_bound' } }]),
        }).load({ principalId: clientId });
        expect(Option.isNone(none)).toBe(true);
        const invalid = yield* Effect.flip(
          storefrontApplicationHostsPersistence({
            invoke: () => Effect.succeed([{ payload: { _tag: 'bound', ...found, lifecycle: 'DELETED' } }]),
          }).load({ principalId: clientId }),
        );
        expect(invalid).toBeInstanceOf(PersistenceFailure);
        const driverError = new ScopedRoutineInvocationError({
          code: 'scoped_routine_invocation_failed',
          constraint: Option.none(),
          ownerModuleKey: 'commerce.storefront-registry',
          postgresCode: Option.some('08006'),
          reason: 'connection lost',
          routineKey: 'storefront-application-hosts.read',
        });
        const failure = yield* Effect.flip(
          storefrontApplicationHostsPersistence({ invoke: () => Effect.fail(driverError) }).load({
            principalId: clientId,
          }),
        );
        expect(failure.cause).toBe(driverError);
      }),
  );
});

describe('Storefront address inventory scope', () => {
  const request = Schema.decodeUnknownSync(StorefrontAddressesRequestSchema)({
    application: {
      storefrontAppId: found.storefrontAppId,
      storefrontApplicationId: found.storefrontApplicationId,
      tenantId,
    },
    query: { _tag: 'INVENTORY', area: { host: 'obchod.example.cz', pathPrefix: '/' }, limit: 10 },
  });
  const verified = {
    ...scope,
    legalEntityId: clientId,
    trustedStorefrontId: found.storefrontAppId,
    trustedStorefrontResourceId: found.storefrontApplicationId,
  };
  it.effect('denies a tenant-only workload and foreign identities before invoking storage', () =>
    Effect.gen(function* deny() {
      const seen: unknown[] = [];
      const services = {
        admitted: false,
        load: () => {
          seen.push(request);
          return Effect.succeed({ _tag: 'COMPLETE', addresses: [], revision: 0 } as const);
        },
      };
      const read = (actor: OperationalScope) =>
        handleStorefrontAddresses(request, {
          readKey: 'commerce.storefront-registry.api.storefront-addresses',
          scope: actor,
          services,
        });
      const rejected = yield* Effect.forEach(
        [
          scope,
          { ...scope, authMethod: 'system' as const },
          { ...verified, tenantId: clientId },
          { ...verified, trustedStorefrontId: 'other' },
          { ...verified, trustedStorefrontResourceId: clientId },
        ],
        (actor) => Effect.flip(read(actor)),
      );
      expect(rejected.map(({ code }) => code)).toEqual(Array.from({ length: 5 }, () => 'read_permission_denied'));
      expect(seen).toHaveLength(0);
      services.admitted = true;
      expect((yield* read(verified)).evidence).toEqual({ resultCount: 0 });
      expect(seen).toHaveLength(1);
      expect((yield* read({ ...scope, authMethod: 'system' })).evidence).toEqual({ resultCount: 0 });
      expect(seen).toHaveLength(2);
    }),
  );
});
