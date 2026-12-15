import { randomUUID } from 'node:crypto';

import { DateTime, Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { CreateApplicabilityBindingPayloadSchema } from '../../verticals/assortment/shared/actions/create-applicability-binding.ts';
import { assortmentMeaningFingerprint } from '../../verticals/assortment/shared/domain/policy-fingerprint.ts';
import {
  AssociateStorefrontPayloadSchema,
  CreateMarketPayloadSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import { seedDiscoveryPolicy } from '../integration/support/commerce-search-discovery-policy.mts';

const tenantId = randomUUID();
const fixture = {
  compositionRevision: 'a'.repeat(64),
  hiddenProductId: randomUUID(),
  legalEntityId: randomUUID(),
  limitProductIds: [randomUUID(), randomUUID()] as const,
  ownerBaseUrl: (appId: string) => `https://fixture.invalid/${appId}-api`,
  permittedProductId: randomUUID(),
  storefrontAppId: 'native-shop-cz',
  storefrontRegistrationId: randomUUID(),
  tenantId,
};
const ref = (moduleId: string, type: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType: `${moduleId}.${type}`,
  tenantId,
});
const market = 'commerce.market-catalog';
const assortment = 'commerce.assortment';
const createMarket = '/commerce-market-catalog-api/commerce-market-catalog/actions/create-market';
const associate = '/commerce-market-catalog-api/commerce-market-catalog/actions/associate-storefront';
const createRule = '/assortment-api/assortment/actions/create-rule';
const createBinding = '/assortment-api/assortment/actions/create-applicability-binding';

const createRevision = `${createRule}-revision`;
const replaceBinding = '/assortment-api/assortment/actions/replace-applicability-binding';

const policyReceipt = () => ({
  binding: { applicabilityBindingRef: ref(assortment, 'applicability-binding', randomUUID()), created: true },
  rule: {
    created: true,
    initialRuleRevisionRef: {
      ownerModuleId: assortment,
      revision: '1',
      sourceRef: ref(assortment, 'rule-revision', randomUUID()),
    },
    stableRuleRef: ref(assortment, 'stable-rule', randomUUID()),
  },
});

/** Only replace the fetch transport: the real generated clients encode requests and decode replies. */
const exercise = (override?: { readonly path: string; readonly respond: (body: Schema.Json) => Response }) => {
  const requests: { body: Schema.Json; headers: Headers; path: string }[] = [];
  const hidden = policyReceipt();
  const permitted = policyReceipt();
  const limits = [policyReceipt(), policyReceipt()] as const;
  const revision = {
    created: true,
    revisionNumber: 2,
    ruleRevisionRef: { ...policyReceipt().rule.initialRuleRevisionRef, revision: '2' },
  };
  const replacement = {
    createdBindingRef: policyReceipt().binding.applicabilityBindingRef,
    endedBindingRef: permitted.binding.applicabilityBindingRef,
    replaced: true,
  };
  const definitionRevisionRef = ref(market, 'market-definition-revision', randomUUID());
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
        marketRef: ref(market, 'market', marketId),
        revision: 1,
      });
    }
    if (path === associate) {
      const { associationId, marketRef } = Schema.decodeUnknownSync(AssociateStorefrontPayloadSchema)(body);
      return Response.json({
        associationRef: ref(market, 'storefront-association', associationId),
        changed: true,
        marketRef,
        revision: 1,
      });
    }
    if (path === createRevision) {
      return Response.json(revision);
    }
    if (path === replaceBinding) {
      return Response.json(replacement);
    }
    if (path !== createRule && path !== createBinding) {
      return new Response(null, { status: 404 });
    }
    const receipt = [hidden, permitted, ...limits][requests.filter((call) => call.path === path).length - 1];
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
  return { definitionRevisionRef, hidden, limits, permitted, provideOwner, replacement, requests, revision, seed };
};

describe('Guest Czech Mug owner policy', () => {
  it.effect('pins all four Product rules to the Market revision and the Registry application behind the app slug', () =>
    Effect.gen(function* installPolicy() {
      const { definitionRevisionRef, hidden, limits, permitted, requests, seed } = exercise();
      const receipts = yield* seed;
      expect(receipts).toMatchObject({ hidden, permitted });
      const marketRef = ref(market, 'market', receipts.marketId);
      const sellingLegalEntityRef = ref('core.identity', 'legal-entity', fixture.legalEntityId);
      expect(requests.map(({ path }) => path)).toEqual([
        createMarket,
        associate,
        createRule,
        createBinding,
        createRule,
        createBinding,
        createRule,
        createBinding,
        createRule,
        createBinding,
      ]);
      expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual([
        'Bearer commerce-market-catalog-seller-1',
        'Bearer commerce-market-catalog-seller-2',
        'Bearer assortment-tenant-3',
        'Bearer assortment-seller-4',
        'Bearer assortment-tenant-5',
        'Bearer assortment-seller-6',
        'Bearer assortment-tenant-7',
        'Bearer assortment-seller-8',
        'Bearer assortment-tenant-9',
        'Bearer assortment-seller-10',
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
        supportedLocales: ['cs-CZ'],
      });
      expect(requests[1]?.body).toMatchObject({
        associationId: receipts.association.associationRef.resourceId,
        channel: 'B2C',
        expectedMarketDefinitionRevisionRef: definitionRevisionRef,
        marketRef,
        sellingLegalEntityRef,
        storefrontRef: { appId: fixture.storefrontAppId, tenantId },
      });
      for (const [index, productId, effect, receipt] of [
        [2, fixture.hiddenProductId, 'DENY', hidden],
        [4, fixture.permittedProductId, 'ALLOW', permitted],
        [6, fixture.limitProductIds[0], 'ALLOW', limits[0]],
        [8, fixture.limitProductIds[1], 'ALLOW', limits[1]],
      ] as const) {
        expect(requests[index]?.body).toMatchObject({
          effect,
          purpose: 'VISIBILITY',
          selector: { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'product', productId) },
        });
        expect(requests[index + 1]?.body).toMatchObject({
          audience: { kind: 'SHARED' },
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
          ruleRevisionRef: receipt.rule.initialRuleRevisionRef,
        });
      }
    }),
  );

  it.effect('lazily replaces the shared ALLOW once with DENY at the same seller scope', () =>
    Effect.gen(function* revoke() {
      const { permitted, provideOwner, replacement, requests, revision, seed } = exercise();
      const { marketId, revokeVisibility } = yield* seed;
      expect(requests).toHaveLength(10);
      const original = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)(requests[5]?.body);
      const result = yield* provideOwner(revokeVisibility);
      expect(result).toEqual({ replacement, revision });
      expect(yield* provideOwner(revokeVisibility)).toEqual(result);
      expect(requests.slice(10).map(({ headers, path }) => [path, headers.get('authorization')])).toEqual([
        [createRevision, 'Bearer assortment-tenant-11'],
        [replaceBinding, 'Bearer assortment-seller-12'],
      ]);
      expect(requests[10]?.body).toMatchObject({
        effect: 'DENY',
        expectedLatestRevision: 1,
        purpose: 'VISIBILITY',
        selector: { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'product', fixture.permittedProductId) },
        stableRuleRef: permitted.rule.stableRuleRef,
      });
      const { effectiveAt } = Schema.decodeUnknownSync(Schema.Struct({ effectiveAt: Schema.DateTimeUtcFromString }))(
        requests[11]?.body,
      );
      expect(requests[11]?.body).toMatchObject({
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

  it.effect('rejects a stale revision before replacement and checks which binding ended', () =>
    Effect.gen(function* rejectRevocation() {
      const stale = exercise();
      stale.revision.revisionNumber = 1;
      const first = yield* stale.seed;
      expect((yield* Effect.flip(stale.provideOwner(first.revokeVisibility))).message).toContain(
        'unexpected DENY Revision',
      );
      expect(stale.requests).toHaveLength(11);
      const wrong = exercise();
      wrong.replacement.endedBindingRef = wrong.hidden.binding.applicabilityBindingRef;
      const second = yield* wrong.seed;
      expect((yield* Effect.flip(wrong.provideOwner(second.revokeVisibility))).message).toContain(
        'unexpected replacement',
      );
    }),
  );

  it.effect('rejects aliased Product receipts before asking for any authorization', () =>
    Effect.gen(function* rejectAliases() {
      for (const limitProductIds of [
        [fixture.hiddenProductId, randomUUID()],
        [randomUUID(), fixture.permittedProductId],
        [fixture.limitProductIds[0], fixture.limitProductIds[0]],
        [randomUUID(), 'invalid'],
      ] as const) {
        const failure = yield* Effect.flip(
          seedDiscoveryPolicy({
            ...fixture,
            limitProductIds,
            signBuyer: () => Effect.die('unexpected authorization'),
          }).pipe(Effect.provide(discoveryOwnerActionLayer)),
        );
        expect(failure.message).toContain('four distinct Products');
      }
    }),
  );

  it.effect('rejects reused Rule, Revision or Binding receipts across the limit controls', () =>
    Effect.gen(function* rejectDuplicates() {
      const rules = exercise();
      rules.limits[1].rule.stableRuleRef = rules.limits[0].rule.stableRuleRef;
      const revisions = exercise();
      revisions.limits[0].rule.initialRuleRevisionRef = revisions.permitted.rule.initialRuleRevisionRef;
      const bindings = exercise();
      bindings.limits[1].binding = bindings.hidden.binding;
      for (const { seed } of [rules, revisions, bindings]) {
        expect((yield* Effect.flip(seed)).message).toContain('duplicate policy receipts');
      }
    }),
  );

  it.effect('rejects revocation receipts that reuse a limit Revision or Binding', () =>
    Effect.gen(function* rejectLimitReuse() {
      const stale = exercise();
      stale.revision.ruleRevisionRef.sourceRef = stale.limits[0].rule.initialRuleRevisionRef.sourceRef;
      const first = yield* stale.seed;
      expect((yield* Effect.flip(stale.provideOwner(first.revokeVisibility))).message).toContain(
        'unexpected DENY Revision',
      );
      const wrong = exercise();
      wrong.replacement.createdBindingRef = wrong.limits[1].binding.applicabilityBindingRef;
      const second = yield* wrong.seed;
      expect((yield* Effect.flip(wrong.provideOwner(second.revokeVisibility))).message).toContain(
        'unexpected replacement',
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
