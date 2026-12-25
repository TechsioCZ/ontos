import { amountMinor, scopedFixedTariffs, tariffChange } from '../../src/routes/tariff-change.ts';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MethodConfigurationSchema } from '../../shared/domain/configuration.ts';
import type { Configuration, MethodConfiguration, ProviderConfiguration } from '../../shared/domain/configuration.ts';
import { reduceProviderAlerts } from '../../src/domain/provider.ts';
import { configureDelivery, safeObservation } from '../../src/domain/configuration.ts';
import { DeliveryConfigurationResponseSchema } from '../../shared/apis/delivery-configuration.ts';

const scope = {
  channel: 'B2B',
  legalEntityId: 'seller',
  marketId: 'market',
  storefrontId: 'shop',
  tenantId: 'tenant',
} as const;
const proof = { revision: '1', serviceRef: 'service', sourceRef: 'PPL', state: 'CURRENT', validUntil: 100 } as const;
const tariff = {
  ...scope,
  amountBasis: 'NET',
  amountMinor: 100,
  audience: 'COMMON',
  country: 'CZ',
  currency: 'CZK',
  methodRef: 'method',
  revision: 1,
  tariffId: 'common',
  validFrom: 1,
  validUntil: 100,
} as const;
const configuration = Schema.decodeUnknownSync(MethodConfigurationSchema)({
  language: 'cs',
  method: {
    ...proof,
    countries: ['CZ'],
    enabled: true,
    excludedSelections: [],
    excludedVariants: [],
    geography: { ...proof, authority: 'CARRIER', carrierProvidesRules: true, requirement: 'COUNTRY' },
    kind: 'HOME',
    methodRef: 'method',
    prepaymentOnly: false,
    providerRef: 'PPL',
    quantityLimits: [],
    scopes: [scope],
  },
  requiresPhone: false,
  revision: 1,
  shortName: 'PPL',
  tariffs: [tariff],
});
const initial: Configuration = { methods: [configuration], providers: [] };
const write = (state: Configuration, next: MethodConfiguration | ProviderConfiguration) =>
  configureDelivery(state, scope, {
    configuration: next,
    expectedRevision: next.revision - 1,
    legalEntityId: scope.legalEntityId,
  });
const route = {
  ...scope,
  ...proof,
  accountRef: 'account',
  country: 'CZ',
  credentialRef: 'vault-ref',
  enabled: true,
  environment: 'TEST',
  family: 'SERVICE',
  kind: 'HOME',
  methodRef: 'method',
  path: 'SYMMY',
  routeRef: 'route',
  symmyAvailable: true,
} as const;
it.effect('preserves service proof on rename and refuses a concurrent edit', () =>
  Effect.gen(function* rename() {
    const next = { ...configuration, revision: 2, shortName: 'Address' };
    const renamed = yield* write(initial, next);
    expect(renamed.changes).toEqual(['PRESENTATION']);
    expect(renamed.state.methods[0]?.method.revision).toBe('1');
    expect((yield* Effect.flip(write(renamed.state, next))).code).toBe('delivery_revision_conflict');
  }),
);
it.effect('never revives the disabled proof on re-enablement', () =>
  Effect.gen(function* reenable() {
    const disabled = yield* write(initial, {
      ...configuration,
      method: { ...configuration.method, enabled: false },
      revision: 2,
    });
    const enabled = yield* write(disabled.state, { ...configuration, revision: 3 });
    expect(disabled.state.methods[0]?.method.enabled).toBe(false);
    expect(enabled.state.methods[0]?.method.revision).toBe('3');
  }),
);
it.effect('rejects identity reuse, duplicate services, foreign scopes and unsupported TOPTRANS pickup', () =>
  Effect.gen(function* invalidIdentities() {
    for (const method of [
      { ...configuration.method, providerRef: 'DPD' },
      { ...configuration.method, scopes: [{ ...scope, tenantId: 'foreign' }] },
    ]) {
      yield* Effect.flip(write(initial, { ...configuration, method, revision: 2 }));
    }
    yield* Effect.flip(
      write(initial, { ...configuration, method: { ...configuration.method, methodRef: 'other' }, tariffs: [] }),
    );
    yield* Effect.flip(
      write(
        { methods: [], providers: [] },
        { ...configuration, method: { ...configuration.method, kind: 'PICKUP', providerRef: 'TOPTRANS' } },
      ),
    );
  }),
);
it.effect('allows B2B alongside common, rejects overlap and records removal', () =>
  Effect.gen(function* tariffs() {
    const special = { ...tariff, amountMinor: 50, audience: 'B2B', tariffId: 'override' } as const;
    const changed = yield* write(initial, { ...configuration, revision: 2, tariffs: [tariff, special] });
    expect(changed.changes).toEqual(['TARIFFS', 'B2B_CHANGED']);
    yield* Effect.flip(
      write(initial, { ...configuration, revision: 2, tariffs: [tariff, { ...tariff, tariffId: 'duplicate' }] }),
    );
    const ended = yield* write(changed.state, { ...configuration, revision: 3 });
    expect(ended.changes).toEqual(['TARIFFS', 'B2B_REMOVED']);
    expect(ended.state.methods[0]?.tariffs).toHaveLength(1);
    const reissued = { ...configuration, revision: 4, tariffs: [tariff, special] };
    yield* Effect.flip(write(ended.state, reissued));
    yield* write(ended.state, { ...reissued, tariffs: [tariff, { ...special, revision: 2 }] });
  }),
);
it.effect('keeps vault references out of audit and governed output and rejects fallback', () =>
  Effect.gen(function* provider() {
    const active = yield* write(initial, { revision: 1, route });
    expect(active.changes).toEqual(['ROUTE_ENABLED', 'ACCOUNT', 'CREDENTIAL_REFERENCE']);
    expect(active.target).not.toContain(route.credentialRef);
    const edited = yield* write(active.state, {
      revision: 2,
      route: { ...route, environment: 'PRODUCTION', routeRef: 'replacement', validUntil: 90 },
    });
    expect(edited.changes).toEqual(['ENVIRONMENT', 'ROUTE_REFERENCE', 'VALIDITY']);
    const view = yield* Schema.decodeUnknownEffect(DeliveryConfigurationResponseSchema)({
      ...active.state,
      canConfigureMethod: false,
    });
    expect(view.providers[0]?.route).not.toHaveProperty('credentialRef');
    yield* Effect.flip(write(active.state, { revision: 2, route: { ...route, path: 'DIRECT' } }));
  }),
);
it.effect('reserves one identity per merchant location and rejects swapping a location in place', () =>
  Effect.gen(function* merchant() {
    const { providerRef: _carrier, ...base } = configuration.method;
    const pickup = { ...configuration, method: { ...base, kind: 'MERCHANT' as const, locationRef: 'shop' } };
    const created = yield* write({ methods: [], providers: [] }, pickup);
    yield* Effect.flip(
      write(created.state, { ...pickup, method: { ...pickup.method, locationRef: 'warehouse' }, revision: 2 }),
    );
    yield* Effect.flip(
      write(created.state, { ...pickup, method: { ...pickup.method, methodRef: 'copy' }, tariffs: [] }),
    );
  }),
);

it.effect('rejects a provider binding for a different source or company', () =>
  Effect.gen(function* wrongBinding() {
    for (const foreign of [
      { ...route, sourceRef: 'DPD' },
      { ...route, legalEntityId: 'other' },
    ]) {
      const failure = yield* Effect.flip(write(initial, { revision: 1, route: foreign }));
      expect(failure.code).toBe('delivery_configuration_invalid');
    }
  }),
);

it.effect('admits only current owner observations and redacts the credential before storage', () =>
  Effect.gen(function* health() {
    const active = yield* write(initial, { revision: 1, route });
    const outage = {
      correlationRef: 'trace-17',
      coverage: 'NONE',
      observedAt: 2,
      operation: 'SERVICE',
      origin: 'UNKNOWN',
      outcome: 'OUTAGE',
      retryable: true,
      route,
      validUntil: 5,
    } as const;
    const safe = yield* safeObservation(active.state, outage);
    expect(safe.route.credentialRef).toBe('withheld');
    expect(reduceProviderAlerts([safe])[0]).toMatchObject({
      nextStep: 'RETRY',
      origin: 'UNKNOWN',
      serviceRef: route.serviceRef,
    });
    yield* Effect.flip(safeObservation(active.state, { ...outage, route: { ...route, accountRef: 'foreign' } }));
    yield* Effect.flip(safeObservation(active.state, { ...outage, correlationRef: route.credentialRef }));
  }),
);

it.effect('builds scoped Admin changes against the displayed revision and restores the common fixed tariff', () =>
  Effect.gen(function* adminTariff() {
    expect(amountMinor('89,05')).toBe(8905);
    expect(amountMinor('89.001')).toBeNull();
    expect(amountMinor('-1')).toBeNull();
    const [common] = scopedFixedTariffs(configuration);
    expect(common).toBeDefined();
    if (common === undefined) {
      return;
    }
    const add = tariffChange(configuration, common, { amountMinor: 8900, tariffId: 'admin-price' });
    expect(add).toBeDefined();
    if (add === undefined) {
      return;
    }
    const changed = yield* configureDelivery(initial, scope, add);
    expect(changed.changes).toContain('B2B_CHANGED');
    yield* Effect.flip(configureDelivery(changed.state, scope, add));
    const [updated] = changed.state.methods;
    const special = updated?.tariffs.find((item) => item.audience === 'B2B');
    expect(special).toEqual({ ...common, amountMinor: 8900, audience: 'B2B', tariffId: 'admin-price' });
    if (updated === undefined || special === undefined) {
      return;
    }
    expect(tariffChange(updated, common, { amountMinor: 0, tariffId: 'duplicate' })).toBeUndefined();
    const end = tariffChange(updated, special);
    expect(end).toBeDefined();
    if (end === undefined) {
      return;
    }
    const ended = yield* configureDelivery(changed.state, scope, end);
    expect(ended.changes).toContain('B2B_REMOVED');
    expect(ended.state.methods[0]?.tariffs).toEqual([common]);
    expect(scopedFixedTariffs({ ...configuration, tariffs: [{ ...common, bandRef: 'weight' }] })).toEqual([]);
  }),
);
