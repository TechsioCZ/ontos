import { randomUUID } from 'node:crypto';

import { DateTime, Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { CreateApplicabilityBindingPayloadSchema } from '../../verticals/assortment/shared/actions/create-applicability-binding.ts';
import { assortmentMeaningFingerprint } from '../../verticals/assortment/shared/domain/policy-fingerprint.ts';
import {
  AssociateStorefrontPayloadSchema,
  CreateMarketPayloadSchema,
  SuspendMarketPayloadSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import {
  discoveryLimitCorpus,
  discoveryMaximumCorpus,
  discoveryRankingCorpus,
} from '../integration/support/commerce-search-discovery-expected.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import {
  seedDiscoveryCompanyPolicy,
  seedDiscoveryMetricPolicy,
  seedDiscoveryPolicy,
  seedDiscoverySecondPolicy,
} from '../integration/support/commerce-search-discovery-policy.mts';

const unexpectedAuthorization = () => Effect.die('unexpected authorization');
const unexpectedReplacement = 'unexpected replacement';
const duplicateReceipts = 'duplicate policy receipts';
const catalogModule = 'commerce.catalog';
const tenantId = randomUUID();
const seedRequestCount =
  2 +
  2 *
    (4 +
      discoveryLimitCorpus.products.length +
      discoveryRankingCorpus.products.length +
      discoveryMaximumCorpus.products.length);
const fixture = {
  compositionRevision: 'a'.repeat(64),
  deniedProductId: randomUUID(),
  hiddenProductId: randomUUID(),
  legalEntityId: randomUUID(),
  limitProductIds: discoveryLimitCorpus.products.map(() => randomUUID()),
  maximumProductIds: discoveryMaximumCorpus.products.map(() => randomUUID()),
  ownerBaseUrl: (appId: string) => `https://fixture.invalid/${appId}-api`,
  permittedProductId: randomUUID(),
  rankingProductIds: discoveryRankingCorpus.products.map(() => randomUUID()),
  retailProfileId: randomUUID(),
  storefrontAppId: 'native-shop-cz',
  storefrontRegistrationId: randomUUID(),
  tenantId,
};
const ref = (moduleId: string, type: string, resourceId: string, ownerTenant = tenantId) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${type}`,
  tenantId: ownerTenant,
});
const market = 'commerce.market-catalog';
const assortment = 'commerce.assortment';
const createMarket = '/commerce-market-catalog-api/commerce-market-catalog/actions/create-market';
const suspend = '/commerce-market-catalog-api/commerce-market-catalog/actions/suspend-market';
const associate = '/commerce-market-catalog-api/commerce-market-catalog/actions/associate-storefront';
const createRule = '/assortment-api/assortment/actions/create-rule';
const createBinding = '/assortment-api/assortment/actions/create-applicability-binding';

const createRevision = `${createRule}-revision`;
const replaceBinding = '/assortment-api/assortment/actions/replace-applicability-binding';

const policyReceipt = (ownerTenant = tenantId) => ({
  binding: {
    applicabilityBindingRef: ref(assortment, 'applicability-binding', randomUUID(), ownerTenant),
    created: true,
  },
  rule: {
    created: true,
    initialRuleRevisionRef: {
      ownerModuleId: assortment,
      revision: '1',
      sourceRef: ref(assortment, 'rule-revision', randomUUID(), ownerTenant),
    },
    stableRuleRef: ref(assortment, 'stable-rule', randomUUID(), ownerTenant),
  },
});

/** Only replace the fetch transport: the real generated clients encode requests and decode replies. */
const exercise = (
  override?: { readonly path: string; readonly respond: (body: Schema.Json) => Response },
  ownerTenant = tenantId,
  lateReply?: Response,
) => {
  const requests: { body: Schema.Json; headers: Headers; path: string }[] = [];
  const denied = policyReceipt(ownerTenant);
  const hidden = policyReceipt(ownerTenant);
  const permitted = policyReceipt(ownerTenant);
  const limits = fixture.limitProductIds.map((productId) => ({ productId, ...policyReceipt(ownerTenant) }));
  const rankings = fixture.rankingProductIds.map((productId) => ({ productId, ...policyReceipt(ownerTenant) }));
  const maximum = fixture.maximumProductIds.map((productId) => ({ productId, ...policyReceipt(ownerTenant) }));
  const retail = policyReceipt(ownerTenant);
  const first = policyReceipt(ownerTenant);
  const second = policyReceipt(ownerTenant);
  const lastLimit = limits.at(-1);
  const lastRanking = rankings.at(-1);
  if (!lastLimit || !lastRanking) {
    throw new Error('Missing limit or ranking control');
  }
  const revision = {
    created: true,
    revisionNumber: 2,
    ruleRevisionRef: { ...policyReceipt(ownerTenant).rule.initialRuleRevisionRef, revision: '2' },
  };
  const replacement = {
    createdBindingRef: policyReceipt(ownerTenant).binding.applicabilityBindingRef,
    endedBindingRef: permitted.binding.applicabilityBindingRef,
    replaced: true,
  };
  const definitionRevisionRef = ref(market, 'market-definition-revision', randomUUID(), ownerTenant);
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    requests.push({ body, headers: request.headers, path });
    if (path === override?.path) {
      return override.respond(body);
    }
    if (path === createMarket) {
      const { marketId } = Schema.decodeUnknownSync(CreateMarketPayloadSchema)(body);
      return Response.json({
        created: true,
        definitionRevisionRef,
        marketRef: ref(market, 'market', marketId, ownerTenant),
        revision: 1,
      });
    }
    if (path === associate) {
      const { associationId, marketRef } = Schema.decodeUnknownSync(AssociateStorefrontPayloadSchema)(body);
      return Response.json({
        associationRef: ref(market, 'storefront-association', associationId, ownerTenant),
        changed: true,
        marketRef,
        revision: 1,
      });
    }
    if (path === createRevision) {
      return Response.json(revision);
    }
    if (path === replaceBinding) {
      if (lateReply && requests.filter((call) => call.path === replaceBinding).length === 2) {
        return lateReply;
      }
      return Response.json(replacement);
    }
    if (path !== createRule && path !== createBinding) {
      return new Response(null, { status: 404 });
    }
    const receipt = [hidden, permitted, ...limits, ...rankings, ...maximum, denied, retail, first, second][
      requests.filter((call) => call.path === path).length - 1
    ];
    if (!receipt) {
      throw new Error('unexpected policy request');
    }
    return Response.json(path === createRule ? receipt.rule : receipt.binding);
  };
  let assertions = 0;
  const provideOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, transport));
  const seed = seedDiscoveryPolicy({
    ...fixture,
    signBuyer: (audience, legalEntity) =>
      Effect.sync(() => {
        assertions += 1;
        return Redacted.make(`Bearer ${audience}-${legalEntity ? 'seller' : 'tenant'}-${assertions}`);
      }),
  }).pipe(provideOwner);
  return {
    assertionCount: () => assertions,
    definitionRevisionRef,
    denied,
    first,
    hidden,
    lastLimit,
    lastRanking,
    limits,
    maximum,
    permitted,
    provideOwner,
    rankings,
    replacement,
    requests,
    retail,
    revision,
    second,
    seed,
  };
};

describe('Guest Czech Mug owner policy', () => {
  const secondInput = {
    compositionRevision: fixture.compositionRevision,
    legalEntityId: randomUUID(),
    ownerBaseUrl: fixture.ownerBaseUrl,
    productIds: [randomUUID(), randomUUID()] as const,
    signBuyer: () => Effect.sync(() => Redacted.make(`Bearer ${randomUUID()}`)),
    storefrontAppId: fixture.storefrontAppId,
    storefrontRegistrationId: randomUUID(),
    tenantId: randomUUID(),
  };

  it.effect('denies the shared bilingual B2B binding without replacing the Guest binding', () =>
    Effect.gen(function* denyShared() {
      const { permitted, provideOwner, requests } = exercise(undefined, secondInput.tenantId);
      const policy = yield* provideOwner(seedDiscoveryCompanyPolicy(secondInput));
      const [shared] = secondInput.productIds;
      yield* provideOwner(policy.allow(shared, 'B2C'));
      const deny = yield* provideOwner(policy.shareUntilDenied(shared));
      expect(requests[0]?.body).toMatchObject({ channels: ['B2C', 'B2B'], supportedLocales: ['cs-CZ', 'en-US'] });
      expect(requests.filter(({ path }) => path === createBinding).map(({ body }) => body)).toMatchObject(
        ['B2C', 'B2B'].map((resourceId) => ({
          audience: { kind: 'SHARED' },
          commercialScope: { channelRef: { resourceId } },
        })),
      );
      expect(requests.some(({ path }) => path === replaceBinding)).toBe(false);
      yield* provideOwner(deny);
      expect(requests.at(-2)?.body).toMatchObject({ effect: 'DENY', stableRuleRef: permitted.rule.stableRuleRef });
      expect(requests.at(-1)?.body).toMatchObject({
        existingBindingRef: permitted.binding.applicabilityBindingRef,
        proposedCommercialScope: { channelRef: { resourceId: 'B2B' } },
      });
    }),
  );

  const suspension = (
    change: {
      readonly changed?: boolean;
      readonly definitionId?: string;
      readonly foreign?: boolean;
      readonly lifecycle?: string;
      readonly marketId?: string;
      readonly revision?: number;
    } = {},
  ) =>
    exercise(
      {
        path: suspend,
        respond: (body) => {
          const { expectedCurrentDefinitionRevisionRef, marketRef } =
            Schema.decodeUnknownSync(SuspendMarketPayloadSchema)(body);
          return Response.json({
            changed: change.changed ?? true,
            definitionRevisionRef: {
              ...expectedCurrentDefinitionRevisionRef,
              resourceId: change.definitionId ?? expectedCurrentDefinitionRevisionRef.resourceId,
              tenantId: change.foreign === true ? tenantId : expectedCurrentDefinitionRevisionRef.tenantId,
            },
            lifecycle: change.lifecycle ?? 'SUSPENDED',
            marketRef: {
              ...marketRef,
              resourceId: change.marketId ?? marketRef.resourceId,
              tenantId: change.foreign === true ? tenantId : marketRef.tenantId,
            },
            revision: change.revision ?? 2,
          });
        },
      },
      secondInput.tenantId,
    );

  it.effect('suspends only the second Market once with fresh seller authorization after seeding', () =>
    Effect.gen(function* suspendSecond() {
      const { definitionRevisionRef, provideOwner, requests } = suspension();
      let assertions = 0;
      const { marketId, suspendMarket } = yield* provideOwner(
        seedDiscoverySecondPolicy({
          ...secondInput,
          signBuyer: (audience, seller) =>
            Effect.sync(() => {
              assertions += 1;
              return Redacted.make(`Bearer ${audience}-${seller ? 'seller' : 'tenant'}-${assertions}`);
            }),
        }),
      );
      expect(assertions).toBe(6);
      yield* provideOwner(suspendMarket);
      yield* provideOwner(suspendMarket);
      expect(requests.slice(6).map(({ path }) => path)).toEqual([suspend]);
      expect(requests[6]?.headers.get('authorization')).toBe('Bearer commerce-market-catalog-seller-7');
      expect(requests[6]?.body).toMatchObject({
        expectedCurrentDefinitionRevisionRef: definitionRevisionRef,
        expectedRevision: 1,
        marketRef: ref(market, 'market', marketId, secondInput.tenantId),
      });
    }),
  );

  it.effect('rejects no-op, stale, misdirected and foreign suspension receipts', () =>
    Effect.gen(function* rejectSuspension() {
      for (const change of [
        { changed: false },
        { lifecycle: 'ACTIVE' },
        { revision: 1 },
        { revision: 3 },
        { marketId: randomUUID() },
        { definitionId: randomUUID() },
        { foreign: true },
      ]) {
        const { provideOwner } = suspension(change);
        const { suspendMarket } = yield* provideOwner(seedDiscoverySecondPolicy(secondInput));
        expect((yield* Effect.flip(provideOwner(suspendMarket))).message).toContain('unexpected suspension receipt');
      }
    }),
  );

  it.effect('uses the same business code but an independent Market and only two shared ALLOWs', () =>
    Effect.gen(function* secondPolicy() {
      const primary = exercise();
      const original = yield* primary.seed;
      const { hidden, permitted, provideOwner, requests } = exercise(undefined, secondInput.tenantId);
      const result = yield* provideOwner(seedDiscoverySecondPolicy(secondInput));
      expect(result.commercialScope).toEqual({
        channelRef: ref('commerce.channel', 'channel', 'B2C', secondInput.tenantId),
        commerceMarketRef: ref(market, 'market', result.marketId, secondInput.tenantId),
        sellingLegalEntityRef: ref('core.identity', 'legal-entity', secondInput.legalEntityId, secondInput.tenantId),
        storefrontRef: ref(
          'commerce.storefront-registry',
          'storefront-application',
          secondInput.storefrontRegistrationId,
          secondInput.tenantId,
        ),
      });
      expect(result.marketId).not.toBe(original.marketId);
      const { marketCode } = Schema.decodeUnknownSync(CreateMarketPayloadSchema)(primary.requests[0]?.body);
      expect(requests.map(({ path }) => path)).toEqual([
        createMarket,
        associate,
        createRule,
        createBinding,
        createRule,
        createBinding,
      ]);
      expect(requests[0]?.body).toMatchObject({ marketCode, marketId: result.marketId });
      expect(requests[1]?.body).toMatchObject({
        storefrontRef: { appId: fixture.storefrontAppId, tenantId: secondInput.tenantId },
      });
      for (const [index, receipt] of [hidden, permitted].entries()) {
        expect(requests[2 + index * 2]?.body).toMatchObject({
          effect: 'ALLOW',
          purpose: 'VISIBILITY',
          selector: {
            kind: 'PRODUCT',
            productRef: { resourceId: secondInput.productIds[index], tenantId: secondInput.tenantId },
          },
        });
        expect(requests[3 + index * 2]?.body).toMatchObject({
          audience: { kind: 'SHARED' },
          commercialScope: {
            commerceMarketRef: ref(market, 'market', result.marketId, secondInput.tenantId),
            storefrontRef: { resourceId: secondInput.storefrontRegistrationId, tenantId: secondInput.tenantId },
          },
          ruleRevisionRef: receipt.rule.initialRuleRevisionRef,
        });
      }
    }),
  );

  it.effect('rejects invalid second Products or registration before authorization', () =>
    Effect.gen(function* invalidSecond() {
      const [id] = secondInput.productIds;
      for (const changes of [
        { productIds: [id] },
        { productIds: [...secondInput.productIds, randomUUID()] },
        { productIds: [id, id] },
        { productIds: [id, 'invalid'] },
        { storefrontRegistrationId: 'invalid' },
      ]) {
        const productIds: [string, string] = [...secondInput.productIds];
        if (changes.productIds) {
          productIds.splice(0, 2, ...changes.productIds);
        }
        const input = {
          ...secondInput,
          productIds,
          signBuyer: unexpectedAuthorization,
          storefrontRegistrationId: changes.storefrontRegistrationId ?? secondInput.storefrontRegistrationId,
        };
        const failure = yield* Effect.flip(
          seedDiscoverySecondPolicy(input).pipe(Effect.provide(discoveryOwnerActionLayer)),
        );
        expect(failure.message).toContain('2 distinct Products');
      }
    }),
  );

  it.effect('rejects repeated second Rule, Revision and Binding receipts', () =>
    Effect.gen(function* repeatedSecond() {
      const rules = exercise(undefined, secondInput.tenantId);
      rules.permitted.rule.stableRuleRef = rules.hidden.rule.stableRuleRef;
      const revisions = exercise(undefined, secondInput.tenantId);
      revisions.permitted.rule.initialRuleRevisionRef = revisions.hidden.rule.initialRuleRevisionRef;
      const bindings = exercise(undefined, secondInput.tenantId);
      bindings.permitted.binding = bindings.hidden.binding;
      for (const { provideOwner } of [rules, revisions, bindings]) {
        expect((yield* Effect.flip(provideOwner(seedDiscoverySecondPolicy(secondInput)))).message).toContain(
          duplicateReceipts,
        );
      }
    }),
  );

  it.effect('pins all Product rules to the Market revision and the Registry application behind the app slug', () =>
    Effect.gen(function* installPolicy() {
      const { definitionRevisionRef, denied, hidden, limits, maximum, permitted, rankings, requests, retail, seed } =
        exercise();
      expect(limits).toHaveLength(6);
      expect(rankings).toHaveLength(6);
      expect(maximum).toHaveLength(14);
      const receipts = yield* seed;
      expect(receipts).toMatchObject({ hidden, permitted });
      const marketRef = ref(market, 'market', receipts.marketId);
      const sellingLegalEntityRef = ref('core.identity', 'legal-entity', fixture.legalEntityId);
      const [, retailProductId] = fixture.limitProductIds;
      if (retailProductId === undefined) {
        throw new Error('Missing retail control');
      }
      const policies = [
        { effect: 'DENY', productId: fixture.hiddenProductId, ...hidden },
        { effect: 'ALLOW', productId: fixture.permittedProductId, ...permitted },
        ...[...limits, ...rankings, ...maximum].map((control) => ({ ...control, effect: 'ALLOW' })),
        { effect: 'DENY', productId: fixture.deniedProductId, ...denied },
        { effect: 'DENY', productId: retailProductId, ...retail },
      ];
      expect(requests.map(({ path }) => path)).toEqual([
        createMarket,
        associate,
        ...policies.flatMap(() => [createRule, createBinding]),
      ]);
      expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual([
        'Bearer commerce-market-catalog-seller-1',
        'Bearer commerce-market-catalog-seller-2',
        ...policies.flatMap((_, index) => [
          `Bearer assortment-tenant-${3 + index * 2}`,
          `Bearer assortment-seller-${4 + index * 2}`,
        ]),
      ]);
      const keys = new Set(requests.map(({ headers }) => headers.get('idempotency-key')));
      expect(keys.has(null)).toBe(false);
      expect(keys.size).toBe(requests.length);
      for (const { headers } of requests) {
        expect(headers.get('x-ontos-composition-revision')).toBe(fixture.compositionRevision);
      }
      expect(requests[0]?.body).toMatchObject({
        channels: ['B2C'],
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketId: receipts.marketId,
        sellingLegalEntityRef,
        supportedLocales: ['cs-CZ', 'en-US'],
      });
      expect(requests[1]?.body).toMatchObject({
        associationId: receipts.association.associationRef.resourceId,
        channel: 'B2C',
        expectedMarketDefinitionRevisionRef: definitionRevisionRef,
        marketRef,
        sellingLegalEntityRef,
        storefrontRef: { appId: fixture.storefrontAppId, tenantId },
      });
      for (const [position, { effect, productId, rule }] of policies.entries()) {
        const index = 2 + position * 2;
        expect(requests[index]?.body).toMatchObject({
          effect,
          purpose: 'VISIBILITY',
          selector: { kind: 'PRODUCT', productRef: ref(catalogModule, 'product', productId) },
          stableCode: `${rule === retail.rule ? 'd26-retail' : 'd24'}-${receipts.marketId}-${productId}`,
        });
        expect(requests[index + 1]?.body).toMatchObject({
          audience:
            rule === retail.rule
              ? {
                  kind: 'SUBJECT',
                  subject: {
                    kind: 'RETAIL_CUSTOMER_PROFILE',
                    profileRef: ref('commerce.customer-context', 'retail-customer-profile', fixture.retailProfileId),
                  },
                }
              : { kind: 'SHARED' },
          commercialScope: {
            channelRef: ref('commerce.channel', 'channel', 'B2C'),
            commerceMarketRef: marketRef,
            sellingLegalEntityRef,
            storefrontRef: ref(
              'commerce.storefront-registry',
              'storefront-application',
              fixture.storefrontRegistrationId,
            ),
          },
          ruleRevisionRef: rule.initialRuleRevisionRef,
        });
      }
    }),
  );

  it.effect('keeps the complete Retail cohort and its profile denial without the unrelated ranking controls', () =>
    Effect.gen(function* metricScope() {
      const { provideOwner, requests } = exercise();
      const { metricPurchases } = yield* provideOwner(
        seedDiscoveryMetricPolicy({ ...fixture, signBuyer: secondInput.signBuyer }),
      );
      const rules = requests.filter(({ path }) => path === createRule);
      expect(rules).toHaveLength(4 + fixture.limitProductIds.length);
      expect(rules.slice(2, -2).map(({ body }) => body)).toMatchObject(
        fixture.limitProductIds.map((resourceId) => ({ effect: 'ALLOW', selector: { productRef: { resourceId } } })),
      );
      expect(rules.at(-1)?.body).toMatchObject({
        effect: 'DENY',
        selector: { productRef: { resourceId: fixture.limitProductIds[1] } },
      });
      expect(metricPurchases.map(({ selector }) => selector.productId)).toEqual(
        [0, 4, 5].map((index) => fixture.limitProductIds[index]),
      );
    }),
  );

  it.effect('scopes purchase setup to the three stocked Products without sending it to the visibility API', () =>
    Effect.gen(function* checkPurchaseScope() {
      const { requests, seed } = exercise();
      const { marketId, metricPurchases } = yield* seed;
      expect(requests).toHaveLength(seedRequestCount);
      expect(metricPurchases).toEqual(
        [0, 4, 5].map((index) => ({
          channel: 'B2C',
          effect: 'ALLOW',
          market: marketId,
          purpose: 'PURCHASE',
          selector: { productId: fixture.limitProductIds[index] },
          storefront: fixture.storefrontRegistrationId,
        })),
      );
    }),
  );

  it.effect('authorizes exactly one late Product in the original shared scope', () =>
    Effect.gen(function* inventory() {
      const { assertionCount, first, lastRanking, provideOwner, requests, seed } = exercise();
      const { allowInventoryProduct, commercialScope, marketId } = yield* seed;
      const id = randomUUID();
      const allow = allowInventoryProduct(id);
      for (const alias of [
        'invalid',
        fixture.deniedProductId,
        fixture.hiddenProductId,
        fixture.permittedProductId,
        ...fixture.limitProductIds,
        ...fixture.rankingProductIds,
        ...fixture.maximumProductIds,
        fixture.retailProfileId,
        marketId,
        lastRanking.rule.stableRuleRef.resourceId,
        lastRanking.rule.initialRuleRevisionRef.sourceRef.resourceId,
        lastRanking.binding.applicabilityBindingRef.resourceId,
      ]) {
        expect((yield* Effect.flip(provideOwner(allowInventoryProduct(alias)))).message).toContain(
          'distinct inventory Product',
        );
      }
      expect(assertionCount()).toBe(seedRequestCount);
      yield* provideOwner(allow);
      expect(requests.slice(seedRequestCount).map(({ path }) => path)).toEqual([createRule, createBinding]);
      expect(requests[seedRequestCount]?.body).toMatchObject({
        effect: 'ALLOW',
        purpose: 'VISIBILITY',
        selector: { kind: 'PRODUCT', productRef: ref(catalogModule, 'product', id) },
      });
      expect(requests[seedRequestCount + 1]?.body).toMatchObject({
        audience: { kind: 'SHARED' },
        commercialScope,
        ruleRevisionRef: first.rule.initialRuleRevisionRef,
      });
      for (const repeat of [allow, allowInventoryProduct(randomUUID())]) {
        expect((yield* Effect.flip(provideOwner(repeat))).message).toContain('distinct inventory Product');
      }
      expect(assertionCount()).toBe(seedRequestCount + 2);
    }),
  );

  it.effect('rejects late Rule and Binding receipts aliasing the Product or prior receipts', () =>
    Effect.gen(function* collisions() {
      for (const binding of [false, true]) {
        const { first, hidden, provideOwner, seed } = exercise();
        const { allowInventoryProduct } = yield* seed;
        const id = randomUUID();
        if (binding) {
          first.binding.applicabilityBindingRef.resourceId = hidden.rule.stableRuleRef.resourceId;
        } else {
          first.rule.initialRuleRevisionRef.sourceRef.resourceId = id;
        }
        expect((yield* Effect.flip(provideOwner(allowInventoryProduct(id)))).message).toContain(duplicateReceipts);
      }
    }),
  );

  it.effect('lazily replaces the shared ALLOW once with DENY at the same seller scope', () =>
    Effect.gen(function* revoke() {
      const { permitted, provideOwner, replacement, requests, revision, seed } = exercise();
      const { marketId, revokeVisibility } = yield* seed;
      expect(requests).toHaveLength(seedRequestCount);
      const original = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)(requests[5]?.body);
      const result = yield* provideOwner(revokeVisibility);
      expect(result).toMatchObject({ replacement, revision });
      expect(yield* provideOwner(revokeVisibility)).toEqual(result);
      expect(requests.slice(seedRequestCount).map(({ headers, path }) => [path, headers.get('authorization')])).toEqual(
        [
          [createRevision, `Bearer assortment-tenant-${seedRequestCount + 1}`],
          [replaceBinding, `Bearer assortment-seller-${seedRequestCount + 2}`],
        ],
      );
      expect(requests[seedRequestCount]?.body).toMatchObject({
        effect: 'DENY',
        expectedLatestRevision: 1,
        purpose: 'VISIBILITY',
        selector: { kind: 'PRODUCT', productRef: ref(catalogModule, 'product', fixture.permittedProductId) },
        stableRuleRef: permitted.rule.stableRuleRef,
      });
      const { effectiveAt } = Schema.decodeUnknownSync(Schema.Struct({ effectiveAt: Schema.DateTimeUtcFromString }))(
        requests[seedRequestCount + 1]?.body,
      );
      expect(requests[seedRequestCount + 1]?.body).toMatchObject({
        existingBindingRef: permitted.binding.applicabilityBindingRef,
        expectedExistingBasisFingerprint: assortmentMeaningFingerprint({
          bindingKind: 'SHARED',
          channelResourceId: 'B2C',
          customerGroupResourceId: null,
          effectiveFrom: DateTime.formatIso(original.effectiveFrom),
          marketResourceId: marketId,
          ruleRevisionId: permitted.rule.initialRuleRevisionRef.sourceRef.resourceId,
          storefrontResourceId: fixture.storefrontRegistrationId,
          subjectKind: null,
          subjectResourceId: null,
        }),
        proposedAudience: original.audience,
        proposedCommercialScope: original.commercialScope,
        proposedEffectiveFrom: DateTime.formatIso(effectiveAt),
        proposedRuleRevisionRef: revision.ruleRevisionRef,
      });
    }),
  );

  const withoutReasons = {
    _tag: 'ReplaceApplicabilityBindingActionForbiddenProblem',
    code: 'action_permission_denied',
    detail: 'The principal is not permitted to perform this Action.',
    status: 403,
    title: 'Action forbidden',
    type: 'https://ontos.dev/problems/action-forbidden',
  };
  const forbidden = { ...withoutReasons, reasons: [] };
  const lateProblem = (problem: Schema.Json, status = forbidden.status) =>
    Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status });

  it.effect('sends the original ALLOW once with fresh seller credentials against the exact DENY basis', () =>
    Effect.gen(function* lateAllow() {
      const { assertionCount, permitted, provideOwner, requests, seed } = exercise(
        undefined,
        tenantId,
        lateProblem(forbidden),
      );
      const { revokeVisibility } = yield* seed;
      const { rejectLateAllow } = yield* provideOwner(revokeVisibility);
      expect(assertionCount()).toBe(seedRequestCount + 2);
      yield* provideOwner(rejectLateAllow);
      yield* provideOwner(rejectLateAllow);
      expect(assertionCount()).toBe(seedRequestCount + 3);
      expect(requests).toHaveLength(seedRequestCount + 3);
      const late = requests.at(-1);
      expect(late?.path).toBe(replaceBinding);
      expect(late?.headers.get('authorization')).toBe(`Bearer assortment-seller-${seedRequestCount + 3}`);
      for (const name of ['idempotency-key', 'x-correlation-id']) {
        const values = new Set(requests.map(({ headers }) => headers.get(name)));
        expect(values.has(null)).toBe(false);
        expect(values.size).toBe(requests.length);
      }
      expect(late?.body).toEqual({
        ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(requests.at(-2)?.body),
        proposedRuleRevisionRef: permitted.rule.initialRuleRevisionRef,
      });
    }),
  );

  it.effect('rejects a successful late write, unrelated denials and malformed owner replies', () =>
    Effect.gen(function* wrongLateReply() {
      for (const reply of [
        undefined,
        lateProblem(forbidden, 409),
        lateProblem({ ...forbidden, _tag: 'CreateRuleActionForbiddenProblem' }),
        lateProblem({ ...forbidden, code: 'module_state_denied' }),
        lateProblem({ ...forbidden, detail: 'private owner detail' }),
        lateProblem(withoutReasons),
        lateProblem({ ...forbidden, reasons: ['deny.workload_only'] }),
        lateProblem({ ...forbidden, extra: true }),
      ]) {
        const { provideOwner, seed } = exercise(undefined, tenantId, reply);
        const { revokeVisibility } = yield* seed;
        const { rejectLateAllow } = yield* provideOwner(revokeVisibility);
        expect((yield* Effect.flip(provideOwner(rejectLateAllow))).message).toBe(
          'Discovery fixture late ALLOW: expected ended Binding permission denial',
        );
      }
    }),
  );

  it.effect('adds one independent opposing rule per selected limit without replacing either ALLOW', () =>
    Effect.gen(function* conflict() {
      const { first, provideOwner, requests, second, seed } = exercise();
      const { conflictFirst, conflictSecond, marketId, revokeVisibility } = yield* seed;
      yield* provideOwner(revokeVisibility);
      expect(requests).toHaveLength(seedRequestCount + 2);
      for (const [index, action, receipt] of [
        [0, conflictFirst, first],
        [2, conflictSecond, second],
      ] as const) {
        const start = requests.length;
        yield* provideOwner(action);
        yield* provideOwner(action);
        expect(requests.slice(start).map(({ path }) => path)).toEqual([createRule, createBinding]);
        const original = 6 + index * 2;
        const payload = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
        const productId = fixture.limitProductIds[index];
        expect(requests[original]?.body).toMatchObject({ effect: 'ALLOW', stableCode: `d24-${marketId}-${productId}` });
        expect(requests[start]?.body).toEqual({
          ...payload(requests[original]?.body),
          effect: 'DENY',
          stableCode: `d26-conflict-${marketId}-${productId}`,
        });
        expect(requests[start + 1]?.body).toEqual({
          ...payload(requests[original + 1]?.body),
          ruleRevisionRef: receipt.rule.initialRuleRevisionRef,
        });
      }
    }),
  );

  it.effect(
    'rejects conflict receipts aliasing seed, replacement or prior conflict identities, or wrong tenants and revisions',
    () =>
      Effect.gen(function* rejectConflict() {
        const rule = exercise();
        rule.second.rule.stableRuleRef = rule.first.rule.stableRuleRef;
        const revision = exercise();
        revision.second.rule.initialRuleRevisionRef.sourceRef = revision.revision.ruleRevisionRef.sourceRef;
        const binding = exercise();
        binding.second.binding.applicabilityBindingRef = binding.replacement.createdBindingRef;
        const seedAlias = exercise();
        seedAlias.second.binding = seedAlias.lastLimit.binding;
        const rankingAlias = exercise();
        rankingAlias.second.binding = rankingAlias.lastRanking.binding;
        const foreign = exercise();
        foreign.second.rule.initialRuleRevisionRef.sourceRef.tenantId = randomUUID();
        const stale = exercise();
        stale.second.rule.initialRuleRevisionRef.revision = '2';
        for (const { provideOwner, seed } of [rule, revision, binding, seedAlias, rankingAlias, foreign, stale]) {
          const { conflictFirst, conflictSecond, revokeVisibility } = yield* seed;
          yield* provideOwner(revokeVisibility);
          yield* provideOwner(conflictFirst);
          expect((yield* Effect.flip(provideOwner(conflictSecond))).message).toMatch(
            /duplicate policy receipts|missing committed DENY Rule/u,
          );
        }
      }),
  );

  it.effect('rejects a stale revision before replacement and checks which binding ended', () =>
    Effect.gen(function* rejectRevocation() {
      const stale = exercise();
      stale.revision.revisionNumber = 1;
      const first = yield* stale.seed;
      expect((yield* Effect.flip(stale.provideOwner(first.revokeVisibility))).message).toContain(
        'unexpected DENY Revision',
      );
      expect(stale.requests).toHaveLength(seedRequestCount + 1);
      const wrong = exercise();
      wrong.replacement.endedBindingRef = wrong.hidden.binding.applicabilityBindingRef;
      const second = yield* wrong.seed;
      expect((yield* Effect.flip(wrong.provideOwner(second.revokeVisibility))).message).toContain(
        unexpectedReplacement,
      );
    }),
  );

  it.effect('rejects missing, extra, aliased or malformed Products before asking for any authorization', () =>
    Effect.gen(function* rejectAliases() {
      for (const retailProfileId of [
        'invalid',
        fixture.tenantId,
        fixture.legalEntityId,
        fixture.storefrontRegistrationId,
        ...fixture.limitProductIds,
        ...fixture.rankingProductIds,
        ...fixture.maximumProductIds,
        fixture.permittedProductId,
        fixture.hiddenProductId,
        fixture.deniedProductId,
      ]) {
        const failure = yield* Effect.flip(
          seedDiscoveryPolicy({ ...fixture, retailProfileId, signBuyer: unexpectedAuthorization }).pipe(
            Effect.provide(discoveryOwnerActionLayer),
          ),
        );
        expect(failure.message).toContain('distinct retail Profile');
      }
      for (const deniedProductId of [fixture.hiddenProductId, fixture.permittedProductId, 'invalid']) {
        const failure = yield* Effect.flip(
          seedDiscoveryPolicy({
            ...fixture,
            deniedProductId,
            signBuyer: unexpectedAuthorization,
          }).pipe(Effect.provide(discoveryOwnerActionLayer)),
        );
        expect(failure.message).toContain('29 distinct Products');
      }
      const duplicate = randomUUID();
      for (const key of ['limitProductIds', 'rankingProductIds', 'maximumProductIds'] as const) {
        const shorter = fixture[key].slice(0, -1);
        for (const ids of [
          shorter,
          [...fixture[key], randomUUID()],
          [...shorter, fixture.deniedProductId],
          [...shorter, fixture.hiddenProductId],
          [...shorter, fixture.permittedProductId],
          [duplicate, ...shorter.slice(1), duplicate],
          [...shorter, 'invalid'],
          [...fixture.limitProductIds.slice(0, 3), ...fixture.rankingProductIds.slice(0, 3)],
        ]) {
          const failure = yield* Effect.flip(
            seedDiscoveryPolicy({
              ...fixture,
              [key]: ids,
              signBuyer: unexpectedAuthorization,
            }).pipe(Effect.provide(discoveryOwnerActionLayer)),
          );
          expect(failure.message).toContain('29 distinct Products');
        }
      }
    }),
  );

  it.effect('rejects reused Rule, Revision or Binding receipts on the last limit control', () =>
    Effect.gen(function* rejectDuplicates() {
      const rules = exercise();
      rules.lastLimit.rule.stableRuleRef = rules.hidden.rule.stableRuleRef;
      const revisions = exercise();
      revisions.lastLimit.rule.initialRuleRevisionRef = revisions.permitted.rule.initialRuleRevisionRef;
      const bindings = exercise();
      bindings.lastLimit.binding = bindings.hidden.binding;
      for (const { seed } of [rules, revisions, bindings]) {
        expect((yield* Effect.flip(seed)).message).toContain(duplicateReceipts);
      }
    }),
  );

  it.effect('rejects ranking receipts reused across corpora or by revocation', () =>
    Effect.gen(function* rejectRankingReuse() {
      const rules = exercise();
      rules.lastRanking.rule.stableRuleRef = rules.lastLimit.rule.stableRuleRef;
      const revisions = exercise();
      revisions.lastRanking.rule.initialRuleRevisionRef = revisions.lastLimit.rule.initialRuleRevisionRef;
      const bindings = exercise();
      bindings.lastRanking.binding = bindings.lastLimit.binding;
      for (const { seed } of [rules, revisions, bindings]) {
        expect((yield* Effect.flip(seed)).message).toContain(duplicateReceipts);
      }
      const replacement = exercise();
      replacement.replacement.createdBindingRef = replacement.lastRanking.binding.applicabilityBindingRef;
      const { revokeVisibility } = yield* replacement.seed;
      expect((yield* Effect.flip(replacement.provideOwner(revokeVisibility))).message).toContain(unexpectedReplacement);
    }),
  );

  it.effect('rejects revocation receipts that reuse a limit Revision or Binding', () =>
    Effect.gen(function* rejectLimitReuse() {
      const stale = exercise();
      stale.revision.ruleRevisionRef.sourceRef = stale.lastLimit.rule.initialRuleRevisionRef.sourceRef;
      const first = yield* stale.seed;
      expect((yield* Effect.flip(stale.provideOwner(first.revokeVisibility))).message).toContain(
        'unexpected DENY Revision',
      );
      const wrong = exercise();
      wrong.replacement.createdBindingRef = wrong.lastLimit.binding.applicabilityBindingRef;
      const second = yield* wrong.seed;
      expect((yield* Effect.flip(wrong.provideOwner(second.revokeVisibility))).message).toContain(
        unexpectedReplacement,
      );
    }),
  );

  it.effect('does not continue on a different Market, a parked Rule or a cross-tenant Binding receipt', () =>
    Effect.gen(function* rejectReceipts() {
      const wrongMarket = exercise({
        path: associate,
        respond: (body) => {
          const { associationId } = Schema.decodeUnknownSync(AssociateStorefrontPayloadSchema)(body);
          return Response.json({
            associationRef: ref(market, 'storefront-association', associationId),
            changed: true,
            marketRef: ref(market, 'market', randomUUID()),
            revision: 1,
          });
        },
      });
      expect((yield* Effect.flip(wrongMarket.seed)).message).toContain('unexpected association receipt');
      expect(wrongMarket.requests).toHaveLength(2);
      const parked = exercise({
        path: createRule,
        respond: () =>
          Response.json(
            {
              _tag: 'ActionProposalAccepted',
              expiresAt: '2030-01-01T00:00:00.000Z',
              proposalId: randomUUID(),
            },
            { status: 202 },
          ),
      });
      expect((yield* Effect.flip(parked.seed)).message).toContain('create-rule: HTTP 202');
      expect(parked.requests).toHaveLength(3);
      const excess = exercise({
        path: createRule,
        respond: () => Response.json({ ...policyReceipt().rule, hiddenOwnerNote: 'private' }),
      });
      expect((yield* Effect.flip(excess.seed)).message).toBe(
        'Discovery fixture create-rule: HTTP 200 (invalid success body)',
      );
      expect(excess.requests).toHaveLength(3);
      const foreign = exercise({
        path: createBinding,
        respond: () =>
          Response.json({
            applicabilityBindingRef: { ...policyReceipt().binding.applicabilityBindingRef, tenantId: randomUUID() },
            created: true,
          }),
      });
      expect((yield* Effect.flip(foreign.seed)).message).toContain('missing committed DENY Binding receipt');
      expect(foreign.requests).toHaveLength(4);
    }),
  );

  it.effect('reports a declared refusal without leaking the Problem detail', () =>
    Effect.gen(function* ownerRefusal() {
      const { requests, seed } = exercise({
        path: createRule,
        respond: () =>
          Response.json(
            {
              _tag: 'CreateRuleActionForbiddenProblem',
              code: 'action_permission_denied',
              detail: 'private owner detail',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 403 },
          ),
      });
      expect((yield* Effect.flip(seed)).message).toBe(
        'Discovery fixture create-rule: HTTP 403 (CreateRuleActionForbiddenProblem/action_permission_denied)',
      );
      expect(requests).toHaveLength(3);
    }),
  );
});
