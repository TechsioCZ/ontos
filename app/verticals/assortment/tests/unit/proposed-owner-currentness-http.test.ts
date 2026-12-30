import type {
  AssortmentProductCurrentRequestSchema,
  AssortmentProductCurrentResponseSchema,
} from '@app/catalog-selection-contracts/assortment-product-current';
import type { AssortmentRetailProfileCurrentResponseSchema } from '@app/commerce-customer-context-contracts/assortment-retail-profile-current';
import type { CurrentMarketCatalogResponseSchema } from '@app/commerce-market-catalog/api/current-market-catalog';
import { TrustedPrincipalContextSchema, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { CounterpartyCurrentResponseSchema } from '@app/party-registry-currentness-contracts/counterparty-current';
import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import type { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { ConfigProvider, DateTime, Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { CreateApplicabilityBindingPayloadSchema } from '../../shared/actions/policy-administration.ts';
import { AssortmentPurchasingSubjectSchema, CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import {
  assortmentProposedOwnerRequirements,
  proveProposedBindingScope,
  proveProposedCounterpartyCurrent,
  proveProposedProductCurrent,
} from '../../src/adapters/assortment-proposed-owner-currentness.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const otherId = '90000000-0000-4000-8000-000000000009';
const compositionRevision = 'a'.repeat(64);
const correlationId = 'assortment-currentness-http';
/** The scope of one admitted request: its source assertion is its own, so no request reuses another's context. */
const scopeOf = (sourceAssertion: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: '80000000-0000-4000-8000-000000000001',
        authContextRef: 'better-auth-session:assortment-person',
        authMethod: 'session',
        legalEntityId,
        principalId: '20000000-0000-4000-8000-000000000001',
        tenantId,
      }),
      correlationId,
    },
    compositionRevision,
    { assertion: Redacted.make(sourceAssertion), audience: 'assortment' },
  );
const origin = 'https://shell.example.test';
const gatewayPath = '/shell-super-app-api/auth/delegated/gateway-context';
const moduleKey = 'assortment-module-key';
const configuration = ConfigProvider.fromUnknown({ ONTOS_SHELL_GATEWAY_BASE_URL: `${origin}/shell-super-app-api` });
/** This test process as a host: it hands Assortment its own module credential once, before any delegated call. */
const handOverModuleKey = claimHostedModuleCredentials(['assortment']).pipe(
  Effect.flatMap((receiver) =>
    receiver.accept({ credentials: { assortment: Redacted.make(moduleKey) }, schemaVersion: 1 }),
  ),
  Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
);
const effectiveAt = '2026-10-01T10:15:30.007Z';
const at = DateTime.makeUnsafe('2026-10-01T12:15:30.007+02:00');
const earlier = '2026-10-01T10:15:30.006Z';
const startsAt = '2026-09-01T00:00:00+00:00';

interface OwnerRead {
  readonly audience: string;
  readonly legalEntityScope: 'tenant' | 'subject';
  readonly moduleId: string;
  readonly read: string;
  readonly request: unknown;
  readonly response: unknown;
}

type RequestScope = ReturnType<typeof scopeOf>;
let admittedRequests = 0;

const exercise = <A, E, R>(
  reads: readonly OwnerRead[],
  prove: (crypto: SecureRandom.SecureRandom['Service'], scope: RequestScope) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* exerciseOwnerReads() {
    yield* handOverModuleKey;
    admittedRequests += 1;
    const sourceAssertion = `verified-original-assortment-person-${admittedRequests}`;
    const requests: Request[] = [];
    let sequence = 0;
    const crypto = SecureRandom.make((size) => {
      sequence += 1;
      return new Uint8Array(size).fill(sequence);
    });
    const issuers: Request[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      const read = reads[requests.length];
      if (read === undefined) {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      const issuing = new URL(request.url).pathname === gatewayPath;
      (issuing ? issuers : requests).push(request);
      return Promise.resolve(
        Response.json(
          issuing
            ? {
                apiBaseUrl: `/module-api/${read.moduleId}`,
                compositionRevision,
                expiresAt: 2_000_000_000,
                token: `owner-token-${read.audience}-${read.legalEntityScope}`,
              }
            : read.response,
        ),
      );
    };
    const result = yield* prove(crypto, scopeOf(sourceAssertion)).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      Effect.provideService(ConfigProvider.ConfigProvider, configuration),
    );

    expect(requests).toHaveLength(reads.length);
    // The reads of one request share one context for each owner and scope they ask.
    const contexts = [...new Map(reads.map((read) => [`${read.audience}-${read.legalEntityScope}`, read])).values()];
    expect(issuers).toHaveLength(contexts.length);
    const exchangeIds = new Set<string>();
    for (const [index, read] of contexts.entries()) {
      const issuer = yield* Effect.fromNullishOr(issuers[index]);
      expect(issuer.url).toBe(`${origin}${gatewayPath}`);
      expect(issuer.method).toBe('POST');
      expect(issuer.headers.get('x-api-key')).toBe(moduleKey);
      expect(issuer.headers.get('authorization')).toBeNull();
      expect(issuer.headers.get('x-correlation-id')).toBe(correlationId);
      const exchange: unknown = yield* Effect.promise(() => issuer.json());
      expect(exchange).toEqual({
        audience: read.audience,
        compositionRevision,
        exchangeId: expect.any(String),
        legalEntityScope: read.legalEntityScope,
        repeatableRead: true,
        subject: { _tag: 'Assertion', sourceAssertion },
      });
      exchangeIds.add((yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)(exchange)).exchangeId);
    }
    for (const [index, read] of reads.entries()) {
      const owner = yield* Effect.fromNullishOr(requests[index]);
      expect(owner.url).toBe(`${origin}/module-api/${read.moduleId}/reads/${read.read}`);
      expect(owner.method).toBe('POST');
      expect(owner.headers.get('authorization')).toBe(`Bearer owner-token-${read.audience}-${read.legalEntityScope}`);
      expect(owner.headers.get('x-api-key')).toBeNull();
      expect(owner.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
      expect(owner.headers.get('x-correlation-id')).toBe(correlationId);
      expect(yield* Effect.promise(() => owner.json())).toEqual(read.request);
    }
    expect(exchangeIds.size).toBe(contexts.length);
    return result;
  });

const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '40000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const parseProductRef = Schema.decodeUnknownSync(CatalogProductRefSchema);
const product = parseProductRef(productRef);
const observation = { effectiveAt, lifecycle: 'ACTIVE', productRef, productRevision: 7 } as const;
const productRead = (
  request: typeof AssortmentProductCurrentRequestSchema.Encoded,
  response: typeof AssortmentProductCurrentResponseSchema.Encoded,
): OwnerRead => ({
  audience: 'catalog',
  legalEntityScope: 'tenant',
  moduleId: 'commerce.catalog',
  read: 'assortment-product-current',
  request,
  response,
});
const observeRequest = { effectiveAt, operation: 'OBSERVE', productRef } as const;
const observe = productRead(observeRequest, { observation, operation: 'OBSERVE', status: 'CURRENT' });
const verify = (response: typeof AssortmentProductCurrentResponseSchema.Encoded) =>
  productRead({ effectiveAt, observation, operation: 'VERIFY_CURRENT' }, response);
const verified = { observation, operation: 'VERIFY_CURRENT', status: 'CURRENT' } as const;
const proveProduct = (crypto: SecureRandom.SecureRandom['Service'], scope: RequestScope) =>
  proveProposedProductCurrent({ at, crypto, product, scope });

it.effect('observes and verifies the same ACTIVE Product revision at the same instant', () =>
  exercise([observe, verify(verified)], proveProduct).pipe(Effect.map((result) => expect(result).toBe('current'))),
);

it.effect('answers a Product Catalog does not hold as ACTIVE as not active, without asking for verification', () =>
  exercise([productRead(observeRequest, { operation: 'OBSERVE', status: 'NOT_ACTIVE' })], proveProduct).pipe(
    Effect.map((result) => expect(result).toBe('not_active')),
  ),
);

it.effect('declines cross-tenant proposals without delegation', () =>
  exercise([], (crypto, scope) =>
    proveProposedProductCurrent({ at, crypto, product: parseProductRef({ ...productRef, tenantId: otherId }), scope }),
  ).pipe(Effect.map((result) => expect(result).toBe('unavailable'))),
);

it.effect('declines mismatched Product observations without asking for verification', () =>
  Effect.gen(function* denyBadObservations() {
    for (const mismatch of [
      { ...observation, effectiveAt: earlier },
      { ...observation, productRef: { ...productRef, resourceId: otherId } },
      { ...observation, productRef: { ...productRef, tenantId: otherId } },
    ]) {
      const result = yield* exercise(
        [productRead(observeRequest, { observation: mismatch, operation: 'OBSERVE', status: 'CURRENT' })],
        proveProduct,
      );
      expect(result).toBe('unavailable');
    }
  }),
);

it.effect('declines stale and mismatched Product verification responses', () =>
  Effect.gen(function* denyBadVerification() {
    for (const response of [
      { operation: 'VERIFY_CURRENT', status: 'STALE' },
      { ...verified, observation: { ...observation, productRevision: 8 } },
      { ...verified, observation: { ...observation, effectiveAt: earlier } },
      { ...verified, observation: { ...observation, productRef: { ...productRef, resourceId: otherId } } },
      { ...verified, observation: { ...observation, productRef: { ...productRef, tenantId: otherId } } },
    ] as const) {
      const result = yield* exercise([observe, verify(response)], proveProduct);
      expect(result).toBe('unavailable');
    }
  }),
);

const marketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.market-catalog.market',
  tenantId,
} as const;
const sellingLegalEntityRef = {
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
} as const;
const storefrontAppId = 'shop-cz';
const storefrontApplicationId = '60000000-0000-4000-8000-000000000001';
const binding = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
  audience: { kind: 'SHARED' },
  commercialScope: {
    channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
    commerceMarketRef: marketRef,
    sellingLegalEntityRef,
    storefrontRef: {
      moduleId: 'commerce.storefront-registry',
      resourceId: storefrontApplicationId,
      resourceType: 'commerce.storefront-registry.storefront-application',
      tenantId,
    },
  },
  effectiveFrom: effectiveAt,
  provenanceRef: 'source',
  reason: 'publish',
  ruleRevisionRef: {
    ownerModuleId: 'commerce.assortment',
    revision: '1',
    sourceRef: {
      moduleId: 'commerce.assortment',
      resourceId: '70000000-0000-4000-8000-000000000001',
      resourceType: 'commerce.assortment.rule-revision',
      tenantId,
    },
  },
});
const definition = {
  channels: ['B2C'],
  definitionRevisionRef: {
    ...marketRef,
    resourceId: 'definition-1',
    resourceType: 'commerce.market-catalog.market-definition-revision',
  },
  effectivePeriod: { startsAt },
  jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
  lifecycle: 'ACTIVE',
  marketCode: 'CZ',
  marketRef,
  purpose: 'Retail',
  revision: 1,
  sellingLegalEntityRef,
  supportedLocales: ['cs-CZ'],
} as const;
const association = {
  associationRef: {
    ...marketRef,
    resourceId: 'association-1',
    resourceType: 'commerce.market-catalog.storefront-association',
  },
  channel: 'B2C',
  effectivePeriod: { startsAt },
  marketDefinitionRevisionRef: definition.definitionRevisionRef,
  marketRef,
  provenance: { kind: 'CONFIGURATION_ACTION', reference: 'publish' },
  revision: 1,
  sellingLegalEntityRef,
  storefrontRef: { appId: storefrontAppId, tenantId },
} as const;
// Wire fixture for the SQL read, independent of the adapter’s predicate check.
const predicateRef =
  'commerce.market-catalog.current:v1:10000000-0000-4000-8000-000000000001:30000000-0000-4000-8000-000000000001:2026-10-01T10:15:30.007Z';
const observedAt = '2026-10-01T10:15:30.008+00:00';
const market = {
  associations: [association],
  completenessEvidence: {
    observedAt,
    ownerRevision: 'commerce.market-catalog.current:v1:generation:3',
    scope: { kind: 'EXACT_PREDICATE', predicateRef },
  },
  markets: [definition],
  observedAt,
} as const satisfies typeof CurrentMarketCatalogResponseSchema.Encoded;

const marketRead = (response: typeof CurrentMarketCatalogResponseSchema.Encoded): OwnerRead => ({
  audience: 'commerce-market-catalog',
  legalEntityScope: 'subject',
  moduleId: 'commerce.market-catalog',
  read: 'current-market-catalog',
  request: { at: effectiveAt },
  response,
});
const registryRequest = {
  effectiveAt,
  expectedStorefrontApplicationId: storefrontApplicationId,
  requestedChannel: 'B2C',
  storefrontAppId,
  tenantId,
} as const;
const { expectedStorefrontApplicationId: _expected, ...registryAnswer } = registryRequest;
const registryCurrent = {
  ...registryAnswer,
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: '2026-09-01T00:00:00.000Z' },
  lifecycle: 'ACTIVE',
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'storefront-application:shop-cz:r3:g7',
  storefrontApplicationId,
} as const;
const registryRead = (response: typeof CurrentStorefrontApplicationResponseSchema.Encoded): OwnerRead => ({
  audience: 'storefront-registry',
  legalEntityScope: 'subject',
  moduleId: 'commerce.storefront-registry',
  read: 'current-storefront-application',
  request: registryRequest,
  response,
});
const proveBinding = (crypto: SecureRandom.SecureRandom['Service'], scope: RequestScope) =>
  proveProposedBindingScope({ at, binding, crypto, scope });

it.effect('requires an exact Current Market and B2C association plus Registry Current', () =>
  exercise([marketRead(market), registryRead(registryCurrent)], proveBinding).pipe(
    Effect.map((result) => expect(result).toBe(true)),
  ),
);

it.effect('does not ask Registry to resolve a mismatched Market snapshot', () =>
  Effect.gen(function* denyMarketSnapshots() {
    const mismatches = {
      associationEnd: {
        ...market,
        associations: [{ ...association, effectivePeriod: { endsAt: effectiveAt, startsAt } }],
      },
      associationSeller: {
        ...market,
        associations: [{ ...association, sellingLegalEntityRef: { ...sellingLegalEntityRef, resourceId: otherId } }],
      },
      broader: {
        ...market,
        completenessEvidence: {
          ...market.completenessEvidence,
          scope: { declaredScopeRef: 'owner-scope', kind: 'SAFELY_BROADER_SCOPE', predicateRef },
        },
      },
      channel: { ...market, associations: [{ ...association, channel: 'B2B' }] },
      completenessTime: {
        ...market,
        completenessEvidence: { ...market.completenessEvidence, observedAt: effectiveAt },
      },
      definitionRevision: {
        ...market,
        associations: [
          {
            ...association,
            marketDefinitionRevisionRef: { ...definition.definitionRevisionRef, resourceId: 'definition-2' },
          },
        ],
      },
      marketRef: { ...market, markets: [{ ...definition, marketRef: { ...marketRef, resourceId: 'another-market' } }] },
      observationTime: {
        ...market,
        completenessEvidence: { ...market.completenessEvidence, observedAt: earlier },
        observedAt: earlier,
      },
      predicate: {
        ...market,
        completenessEvidence: {
          ...market.completenessEvidence,
          scope: { kind: 'EXACT_PREDICATE', predicateRef: `${predicateRef}-other` },
        },
      },
      seller: {
        ...market,
        markets: [{ ...definition, sellingLegalEntityRef: { ...sellingLegalEntityRef, resourceId: otherId } }],
      },
    } as const satisfies Record<string, typeof CurrentMarketCatalogResponseSchema.Encoded>;
    for (const [mismatch, snapshot] of Object.entries(mismatches)) {
      const result = yield* exercise([marketRead(snapshot)], proveBinding);
      expect(result, mismatch).toBe(false);
    }
  }),
);

it.effect('declines non-Current or mismatched Registry application evidence', () =>
  Effect.gen(function* denyRegistryResponses() {
    for (const response of [
      { ...registryAnswer, lifecycle: 'SUSPENDED', outcome: 'NOT_CURRENT', ownerRevision: 'r3', reason: 'Suspended' },
      { ...registryCurrent, storefrontAppId: 'other-shop' },
      { ...registryCurrent, storefrontApplicationId: otherId },
      { ...registryCurrent, allowedChannels: ['B2B'], requestedChannel: 'B2B' },
      { ...registryCurrent, effectiveAt: earlier },
    ] as const) {
      const result = yield* exercise([marketRead(market), registryRead(response)], proveBinding);
      expect(result).toBe(false);
    }
  }),
);

const profileRequest = {
  profileId: '50000000-0000-4000-8000-000000000003',
  sellingLegalEntityId: legalEntityId,
  tenantId,
};
const profileCurrent = {
  ...profileRequest,
  observedAt,
  revision: 1,
  status: 'CURRENT',
} as const satisfies typeof AssortmentRetailProfileCurrentResponseSchema.Encoded;
const profileRead = (response: Schema.JsonObject): OwnerRead => ({
  audience: 'commerce-customer-context',
  legalEntityScope: 'subject',
  moduleId: 'commerce.customer-context',
  read: 'assortment-retail-profile-current',
  request: profileRequest,
  response,
});
const profileBinding = (profileTenant = tenantId, resourceId = profileRequest.profileId) => ({
  ...binding,
  audience: {
    kind: 'SUBJECT' as const,
    subject: Schema.decodeUnknownSync(AssortmentPurchasingSubjectSchema.members[0])({
      kind: 'RETAIL_CUSTOMER_PROFILE',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId: profileTenant,
      },
    }),
  },
});

it('delegates profile currentness only for Binding creation under the person’s company', () => {
  expect(
    assortmentProposedOwnerRequirements.filter(
      ({ provider }) => provider.entrypointKey === 'commerce.customer-context.api.assortment-retail-profile-current',
    ),
  ).toEqual([
    expect.objectContaining({
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      entrypointKey: 'commerce.assortment.create-applicability-binding',
      evidence: ['commerce.customer-context.assortment-retail-profile-current.read'],
    }),
  ]);
});

const proveRetailBinding = (response: Schema.JsonObject) =>
  exercise([marketRead(market), registryRead(registryCurrent), profileRead(response)], (crypto, scope) =>
    proveProposedBindingScope({ at, binding: profileBinding(), crypto, scope }),
  );

it.effect(
  'requires a fresh Current profile for the exact tenant, seller and subject alongside Market and Registry',
  () =>
    Effect.gen(function* proveRetailScope() {
      expect(yield* proveRetailBinding(profileCurrent)).toBe(true);
      for (const response of [
        { status: 'NOT_CURRENT' },
        { ...profileCurrent, tenantId: otherId },
        { ...profileCurrent, sellingLegalEntityId: otherId },
        { ...profileCurrent, profileId: otherId },
        { ...profileCurrent, observedAt: earlier },
        { ...profileCurrent, revision: 0 },
        { ...profileCurrent, revision: 1.5 },
      ]) {
        expect(yield* proveRetailBinding(response)).toBe(false);
      }
    }),
);

it.effect('rejects foreign or malformed retail profile references without delegation', () =>
  Effect.gen(function* rejectForeignProfiles() {
    for (const proposed of [
      profileBinding(otherId),
      profileBinding(tenantId, 'not-a-uuid'),
      profileBinding(tenantId, 'A0000000-0000-4000-8000-000000000003'),
    ]) {
      expect(
        yield* exercise([], (crypto, scope) => proveProposedBindingScope({ at, binding: proposed, crypto, scope })),
      ).toBe(false);
    }
  }),
);

const counterpartyRefInput = {
  moduleId: 'party.registry',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const parseCounterpartyRef = (
  ref: typeof counterpartyRefInput | Readonly<Record<keyof typeof counterpartyRefInput, string>>,
) =>
  Schema.decodeUnknownSync(AssortmentPurchasingSubjectSchema.members[1])({ counterpartyRef: ref, kind: 'COUNTERPARTY' })
    .counterpartyRef;
const counterpartyRef = parseCounterpartyRef(counterpartyRefInput);
const counterpartyRead = (response: typeof CounterpartyCurrentResponseSchema.Encoded): OwnerRead => ({
  audience: 'party-registry',
  legalEntityScope: 'subject',
  moduleId: 'party.registry',
  read: 'counterparty-current',
  request: { counterpartyRef: counterpartyRefInput },
  response,
});
const proveCounterparty = (crypto: SecureRandom.SecureRandom['Service'], scope: RequestScope) =>
  proveProposedCounterpartyCurrent({ counterpartyRef, crypto, scope });
const currentCounterparty = {
  counterpartyRef: counterpartyRefInput,
  legalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  partyRef: {
    moduleId: 'party.registry',
    resourceId: '60000000-0000-4000-8000-000000000001',
    resourceType: 'party.registry.party',
    tenantId,
  },
  status: 'CURRENT',
} as const;

it.effect('asks Party Registry, for the selected company, whether the Boundary Counterparty is Current', () =>
  exercise([counterpartyRead(currentCounterparty)], proveCounterparty).pipe(
    Effect.map((result) => expect(result).toEqual({ status: 'current' })),
  ),
);

it.effect("keeps Party Registry's reason when the Counterparty is decidedly not Current", () =>
  exercise([counterpartyRead({ reason: 'PARTY_ARCHIVED', status: 'NOT_CURRENT' })], proveCounterparty).pipe(
    Effect.map((result) => expect(result).toEqual({ reason: 'PARTY_ARCHIVED', status: 'not_current' })),
  ),
);

it.effect('proves nothing from a Current answer about another company or Counterparty, or a failed call', () =>
  Effect.gen(function* counterpartyMismatch() {
    for (const response of [
      {
        ...currentCounterparty,
        legalEntityRef: { ...currentCounterparty.legalEntityRef, resourceId: otherId },
      },
      { ...currentCounterparty, counterpartyRef: { ...counterpartyRefInput, resourceId: otherId } },
    ]) {
      expect(yield* exercise([counterpartyRead(response)], proveCounterparty)).toEqual({ status: 'unavailable' });
    }
  }),
);

it.effect('declines a Counterparty of another Tenant without delegation', () =>
  exercise([], (crypto, scope) =>
    proveProposedCounterpartyCurrent({
      counterpartyRef: parseCounterpartyRef({ ...counterpartyRefInput, tenantId: otherId }),
      crypto,
      scope,
    }),
  ).pipe(Effect.map((result) => expect(result).toEqual({ status: 'unavailable' }))),
);

// Business-buyer search: the same Market and Registry proof on the B2B Channel.
const encodedBinding = Schema.encodeSync(CreateApplicabilityBindingPayloadSchema)(binding);
type EncodedBinding = typeof encodedBinding;
const bindingOf = (audience: EncodedBinding['audience'], channel: 'B2B' | 'B2C') =>
  Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
    ...encodedBinding,
    audience,
    commercialScope: {
      ...encodedBinding.commercialScope,
      channelRef: { ...encodedBinding.commercialScope.channelRef, resourceId: channel },
    },
  });
const companyAudience: EncodedBinding['audience'] = {
  kind: 'SUBJECT',
  subject: {
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: '50000000-0000-4000-8000-0000000000c1',
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    kind: 'COUNTERPARTY',
  },
};
const b2bBinding = bindingOf({ kind: 'SHARED' }, 'B2B');
const companyBinding = bindingOf(companyAudience, 'B2B');
const b2bMarket = {
  ...market,
  associations: [{ ...association, channel: 'B2B' }],
  markets: [{ ...definition, channels: ['B2C', 'B2B'] }],
} as const satisfies typeof CurrentMarketCatalogResponseSchema.Encoded;
const b2bRegistryRead = (response: typeof CurrentStorefrontApplicationResponseSchema.Encoded): OwnerRead => ({
  ...registryRead(response),
  request: { ...registryRequest, requestedChannel: 'B2B' },
});
const b2bRegistryCurrent = { ...registryCurrent, allowedChannels: ['B2C', 'B2B'], requestedChannel: 'B2B' } as const;

it.effect('proves a SHARED or company Binding on B2B from a Market selling and associating B2B and Registry', () =>
  Effect.gen(function* proveB2b() {
    for (const proposed of [b2bBinding, companyBinding]) {
      const result = yield* exercise([marketRead(b2bMarket), b2bRegistryRead(b2bRegistryCurrent)], (crypto, scope) =>
        proveProposedBindingScope({ at, binding: proposed, crypto, scope }),
      );
      expect(result).toBe(true);
    }
  }),
);

it.effect('declines a B2B Binding whose Market sells or associates only B2C, or whose application is not B2B', () =>
  Effect.gen(function* declineB2b() {
    for (const snapshot of [
      market,
      { ...b2bMarket, markets: [definition] },
      { ...b2bMarket, associations: [association] },
    ] as const) {
      const result = yield* exercise([marketRead(snapshot)], (crypto, scope) =>
        proveProposedBindingScope({ at, binding: b2bBinding, crypto, scope }),
      );
      expect(result).toBe(false);
    }
    const notB2b = yield* exercise(
      [marketRead(b2bMarket), b2bRegistryRead({ ...b2bRegistryCurrent, requestedChannel: 'B2C' })],
      (crypto, scope) => proveProposedBindingScope({ at, binding: b2bBinding, crypto, scope }),
    );
    expect(notB2b).toBe(false);
  }),
);

it.effect('never proves a company on B2C or a Retail profile on B2B, without asking any owner', () =>
  Effect.gen(function* unprovableChannels() {
    const retailOnB2b = bindingOf(
      (yield* Schema.encodeEffect(CreateApplicabilityBindingPayloadSchema)(profileBinding())).audience,
      'B2B',
    );
    const companyOnB2c = bindingOf(companyAudience, 'B2C');
    for (const proposed of [retailOnB2b, companyOnB2c]) {
      expect(
        yield* exercise([], (crypto, scope) => proveProposedBindingScope({ at, binding: proposed, crypto, scope })),
      ).toBe(false);
    }
  }),
);

it('asks Party Registry for the company of a Binding create or replacement, as for a Boundary', () => {
  expect(
    assortmentProposedOwnerRequirements
      .filter(({ provider }) => provider.entrypointKey === 'party.registry.api.counterparty-current')
      .map(({ entrypointKey, key }) => [entrypointKey, key]),
  ).toEqual([
    [
      'commerce.assortment.create-applicability-binding',
      'commerce.assortment.requirement.binding-counterparty-current',
    ],
    [
      'commerce.assortment.replace-applicability-binding',
      'commerce.assortment.requirement.binding-replacement-counterparty-current',
    ],
    [
      'commerce.assortment.create-closed-assortment-boundary',
      'commerce.assortment.requirement.boundary-counterparty-current',
    ],
  ]);
});
