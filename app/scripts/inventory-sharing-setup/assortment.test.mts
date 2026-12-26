import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { StorefrontDefaultsResponseSchema } from '../../verticals/assortment/shared/apis/storefront-defaults.ts';
import type { StorefrontDefaultsResponse } from '../../verticals/assortment/shared/apis/storefront-defaults.ts';
import { ListStorefrontApplicationsResponseSchema } from '../../verticals/storefront-registry/shared/apis/list-storefront-applications.ts';
import { setupDefaults } from './assortment.mts';
import type { PolicyOwner } from './assortment.mts';
import { CurrentMarketCatalogResponseSchema } from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import { sellerAssociation, uniqueApplication } from './storefront.mts';
import { SetupFailure } from './operator.mts';

const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const target = { marketId: id(3), sellerId: id(2), storefrontApplicationId: id(4), tenantId: id(1) };
const app = {
  allowedChannels: ['B2C'],
  lifecycle: 'ACTIVE',
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: id(4),
};
const page = (storefrontApplications: readonly object[], nextAfterStorefrontApplicationId?: string) =>
  Effect.succeed(
    Schema.decodeUnknownSync(ListStorefrontApplicationsResponseSchema)(
      nextAfterStorefrontApplicationId === undefined
        ? { storefrontApplications }
        : { nextAfterStorefrontApplicationId, storefrontApplications },
    ),
  );
it.effect('resolves one active Registry application across all pages, never a partial match', () =>
  Effect.gen(function* lookup() {
    expect(
      yield* uniqueApplication(app.storefrontAppId, ({ afterStorefrontApplicationId }) =>
        afterStorefrontApplicationId === undefined
          ? page([{ ...app, storefrontAppId: 'other', storefrontApplicationId: id(3) }], id(3))
          : page([app]),
      ),
    ).toBe(id(4));
    for (const rows of [
      [],
      [{ ...app, lifecycle: 'SUSPENDED' }],
      [{ ...app, allowedChannels: ['B2B'] }],
      [app, { ...app, storefrontApplicationId: id(5) }],
    ]) {
      expect(yield* Effect.flip(uniqueApplication(app.storefrontAppId, () => page(rows)))).toBeInstanceOf(SetupFailure);
    }
    expect(yield* Effect.flip(uniqueApplication(app.storefrontAppId, () => page([app], id(5))))).toBeInstanceOf(
      SetupFailure,
    );
  }),
);

it('accepts only a unique live association on this exact seller, Market, channel and application', () => {
  const { marketId, sellerId, tenantId } = target;
  const requested = { ...target, shellOrigin: 'https://example.test', storefrontAppId: app.storefrontAppId };
  const instant = '2026-09-10T00:00:00.000Z';
  const at = DateTime.makeUnsafe(instant);
  const marketRef = {
    moduleId: 'commerce.market-catalog',
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  };
  const revision = {
    ...marketRef,
    resourceId: id(7),
    resourceType: 'commerce.market-catalog.market-definition-revision',
  };
  const common = {
    effectivePeriod: { startsAt: instant },
    marketRef,
    revision: 1,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: sellerId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  };
  const answer = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
    associations: [
      {
        ...common,
        associationRef: {
          ...marketRef,
          resourceId: id(8),
          resourceType: 'commerce.market-catalog.storefront-association',
        },
        channel: 'B2C',
        marketDefinitionRevisionRef: revision,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: 'source' },
        storefrontRef: { appId: app.storefrontAppId, tenantId },
      },
    ],
    completenessEvidence: {
      observedAt: instant,
      ownerRevision: 'generation:1',
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `commerce.market-catalog.current:v1:${tenantId}:${sellerId}:${instant}`,
      },
    },
    markets: [
      {
        ...common,
        channels: ['B2C'],
        definitionRevisionRef: revision,
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: 'CZ',
        purpose: 'Retail',
        supportedLocales: ['cs-CZ'],
      },
    ],
    observedAt: instant,
  });
  expect(sellerAssociation(requested, at, answer)).toBe(true);
  for (const other of [
    { sellerId: id(9) },
    { marketId: id(9) },
    { tenantId: id(9) },
    { storefrontAppId: 'another-shop' },
  ]) {
    expect(sellerAssociation({ ...requested, ...other }, at, answer)).toBe(false);
  }
  for (const associations of [
    [],
    [...answer.associations, ...answer.associations],
    answer.associations.map((a) => ({ ...a, channel: 'B2B' as const })),
    answer.associations.map((a) => ({
      ...a,
      marketDefinitionRevisionRef: { ...a.marketDefinitionRevisionRef, resourceId: id(9) },
    })),
  ]) {
    expect(sellerAssociation(requested, at, { ...answer, associations })).toBe(false);
  }
});

const world = () => {
  const writes: string[] = [];
  const policies = new Map<string, StorefrontDefaultsResponse['policy']>();
  const owner: PolicyOwner = {
    bind: (binding) =>
      Effect.sync(() => {
        expect(binding.audience).toEqual({ kind: 'SHARED' });
        expect(binding.commercialScope).toMatchObject({
          channelRef: { resourceId: 'B2C' },
          commerceMarketRef: { resourceId: target.marketId },
          sellingLegalEntityRef: { resourceId: target.sellerId },
          storefrontRef: { resourceId: target.storefrontApplicationId },
        });
        const purpose = binding.ruleRevisionRef.sourceRef.resourceId === id(5) ? 'PURCHASE' : 'VISIBILITY';
        writes.push(`binding:${purpose}`);
        policies.set(purpose, { state: 'CURRENT' });
      }),
    create: (rule) =>
      Effect.sync(() => {
        expect(rule.selector).toEqual({ kind: 'ALL' });
        expect(rule.effect).toBe('ALLOW');
        writes.push(`rule:${rule.purpose}`);
        policies.set(rule.purpose, {
          ruleRevisionRef: {
            ownerModuleId: 'commerce.assortment',
            revision: '1',
            sourceRef: {
              moduleId: 'commerce.assortment',
              resourceId: id(rule.purpose === 'PURCHASE' ? 5 : 6),
              resourceType: 'commerce.assortment.rule-revision',
              tenantId: target.tenantId,
            },
          },
          state: 'UNBOUND',
        });
      }),
    inspect: (request) =>
      Effect.succeed(
        Schema.decodeUnknownSync(StorefrontDefaultsResponseSchema)({
          policy: policies.get(request.purpose) ?? { state: 'MISSING' },
          request,
        }),
      ),
  };
  return { owner, policies, writes };
};
it.effect('dry-runs both defaults, resumes an unbound revision and changes nothing on a second apply', () =>
  Effect.gen(function* rerun() {
    const { owner, writes } = world();
    expect((yield* setupDefaults(target, owner, false)).map(({ state }) => state)).toEqual(['MISSING', 'MISSING']);
    expect(writes).toEqual([]);
    yield* Effect.flip(
      setupDefaults(target, { ...owner, bind: () => Effect.fail(new SetupFailure({ reason: 'interrupted' })) }, true),
    );
    expect(writes).toEqual(['rule:PURCHASE']);
    yield* setupDefaults(target, owner, true);
    expect((yield* setupDefaults(target, owner, true)).map(({ state }) => state)).toEqual(['CURRENT', 'CURRENT']);
    expect(writes).toEqual(['rule:PURCHASE', 'binding:PURCHASE', 'rule:VISIBILITY', 'binding:VISIBILITY']);
  }),
);
it.effect('stops before either write on a conflicting rule or a misbound inspection', () =>
  Effect.gen(function* refused() {
    const { owner, policies, writes } = world();
    policies.set('VISIBILITY', { state: 'BLOCKED' });
    yield* Effect.flip(setupDefaults(target, owner, true));
    yield* Effect.flip(
      setupDefaults(
        target,
        {
          ...owner,
          inspect: (request) =>
            owner.inspect(
              Schema.decodeUnknownSync(StorefrontDefaultsResponseSchema.fields.request)({
                ...request,
                marketId: id(9),
              }),
            ),
        },
        true,
      ),
    );
    expect(writes).toEqual([]);
  }),
);
