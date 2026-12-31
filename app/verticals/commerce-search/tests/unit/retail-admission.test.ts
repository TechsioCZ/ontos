import {
  DiscoveryDisclosureResponseSchema,
  MAX_DISCOVERY_DISCLOSURE_PRODUCTS,
  SignedInDiscoveryDisclosureResponseSchema,
} from '@app/assortment-contracts/discovery-disclosure';
import type { DiscoveryDisclosureResponse } from '@app/assortment-contracts/discovery-disclosure';
import {
  CatalogRetailSearchPricingRequestSchema,
  CatalogRetailSearchPricingResponseSchema,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadPermissionDenied, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustStorefrontSearchReadPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers } from '@app/core-runtime/testing/sdk';
import { STOREFRONT_SEARCH_READ_TTL_SECONDS } from '@app/shared-contracts';
import { DateTime, Effect, Logger, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { SignedInSelectionDenied } from '../../shared/domain/signed-in-selection-denied.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { admitStorefrontGuest } from '../../src/services/guest-admission.ts';
import { admitStorefrontRetail, withRetailPricing } from '../../src/services/retail-admission.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const epoch = 1_800_000_000_000;
const at = (offset: number) => DateTime.makeUnsafe(epoch + offset);
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const storefrontAppId = 'shop-cz';
const sellingLegalEntityId = id(2);
const client = {
  authBindingId: id(3),
  authContextRef: 'unit:shop-cz',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: id(4),
  legalEntityId: sellingLegalEntityId,
  principalId: id(5),
  tenantId,
  trustedStorefrontId: storefrontAppId,
  trustedStorefrontResourceId: id(10),
} as const;
const trusted = trustVerifiedGatewayPrincipalContext(client, 'a'.repeat(64), undefined, {
  appId: 'commerce-storefront-api',
  buildMarker: 'retail-test',
  principalId: id(6),
});
const guestScope = trustStorefrontSearchReadPrincipalContext(
  trusted,
  {
    expiresAtEpochSeconds: epoch / 1000 + STOREFRONT_SEARCH_READ_TTL_SECONDS,
    jti: id(13),
  },
  { admit: () => Effect.void, admitted: Effect.succeed(true) },
);
const selection = { discoveryProof: `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(32)}`, marketId: id(7) };
const tuple = { channel: 'B2C', languageTag: 'cs-CZ', marketId: selection.marketId } as const;
const admitted: SignedInStorefrontDiscoveryContext = {
  ...tuple,
  evaluatedAt: at(-30),
  evidenceRef: `v1:${'c'.repeat(64)}`,
  nextApplicabilityBoundary: at(500),
  principalId: id(8),
  retailProfileId: id(9),
  sellingLegalEntityId,
  storefrontAppId,
  storefrontApplicationId: id(10),
  subject: { bindingId: id(11), kind: 'RETAIL', profileId: id(9) },
  tenantId,
  visibility: 'PUBLIC',
};
const renewed = { ...admitted, evaluatedAt: at(-10), nextApplicabilityBoundary: at(400) };
const policyGeneration = id(12);
const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const product = (n: number): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId: id(100 + n),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const products = [product(1), product(2)];
const approvedResourceIds = products.map(({ resourceId }) => resourceId);
const disclosure = (refs: readonly ProductRef[], admission = renewed) => {
  const context = {
    decisionPurpose: 'VISIBILITY',
    subject: {
      kind: 'IDENTIFIED',
      subject: {
        kind: 'RETAIL_CUSTOMER_PROFILE',
        profileRef: ref(
          'commerce.customer-context',
          'commerce.customer-context.retail-customer-profile',
          admission.retailProfileId,
        ),
      },
    },
    trustedContext: {
      channelRef: ref('commerce.channel', 'commerce.channel.channel', admission.channel),
      commerceMarketRef: ref('commerce.market-catalog', 'commerce.market-catalog.market', admission.marketId),
      operationTime: at(-20),
      sellingLegalEntityRef: ref('core.identity', 'core.identity.legal-entity', admission.sellingLegalEntityId),
      storefrontRef: ref(
        'commerce.storefront-registry',
        'commerce.storefront-registry.storefront-application',
        admission.storefrontApplicationId,
      ),
      tenantId,
    },
  };
  return Schema.decodeUnknownSync(Schema.toType(SignedInDiscoveryDisclosureResponseSchema))({
    admission,
    context,
    excludedProductRefs: [],
    inclusions: refs.map((productRef, index) => ({
      context,
      coverage: {
        context,
        productRef,
        proof: {
          evidenceRef: ref('commerce.assortment', 'commerce.assortment.decision-evidence', id(200 + index)),
          ownerModuleId: 'commerce.assortment',
        },
        state: 'ESTABLISHED',
      },
      decision: 'INCLUDE',
      productRef,
    })),
    policyGeneration,
  });
};

const listingCalls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const ok = <const A>(value: A) => Effect.succeed({ _tag: 'Ok', value } as const);
const fixture = (answers: ExecutionStandInAnswers<typeof listingCalls> = {}) => {
  const { call, steps } = makeExecutionStandIn(listingCalls, {
    answers: { signedIn: () => ok({ context: admitted, outcome: 'ADMITTED' }), ...answers },
    operationAt: at(0),
    services: () => ({}),
  });
  return {
    admit: admitStorefrontRetail('cs-cz', selection, { call, scope: trusted }),
    call,
    steps,
  };
};
const disclose = (response: DiscoveryDisclosureResponse) =>
  fixture({ disclosure: () => ok(response) }).admit.pipe(Effect.flatMap((admission) => admission.disclose(products)));

const expectGuestScopeRefused = Effect.gen(function* refuseGuestAssertion() {
  const { call, steps } = fixture();
  const outcome = yield* Effect.result(admitStorefrontRetail('cs-CZ', selection, { call, scope: guestScope }));
  expect(steps).toHaveLength(0);
  expect(Result.isFailure(outcome) && outcome.failure).toBeInstanceOf(ReadPermissionDenied);
});

it.effect('refuses a reusable Guest assertion on first use even with the same correlation as a Retail relay', () =>
  Effect.andThen(TestClock.setTime(epoch), expectGuestScopeRefused),
);

it.effect('refuses Retail before any owner call when Core reuses a successfully admitted Guest scope', () =>
  Effect.gen(function* refuseWarmGuest() {
    yield* TestClock.setTime(epoch);
    const guest = yield* Schema.decodeUnknownEffect(Schema.toType(GuestStorefrontDiscoveryContextSchema))({
      ...tuple,
      evaluatedAt: at(0),
      guestEvidence: {
        evidenceRef: ref(guestDiscoveryOwner, guestDiscoveryEvidenceType, admitted.evidenceRef),
        ownerModuleId: guestDiscoveryOwner,
      },
      materialBasis: {
        basisKey: admitted.evidenceRef,
        interval: { validUntil: at(500) },
        revisions: {
          marketAssociationId: id(13),
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: id(14),
          registryOwnerRevision: '1',
        },
        storefrontApplicationId: admitted.storefrontApplicationId,
        tuple: { ...tuple, sellingLegalEntityId, storefrontAppId, tenantId },
      },
      sellingLegalEntityId,
      storefrontAppId,
      subject: { kind: 'GUEST', subjectRef: admitted.evidenceRef },
      tenantId,
    });
    const listing = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-product-search'), {
      answers: { guest: () => ok({ context: guest, outcome: 'ADMITTED' }) },
      operationAt: at(0),
      services: () => ({}),
    });
    expect(yield* admitStorefrontGuest('cs-CZ', { call: listing.call, scope: guestScope })).toEqual(guest);
    yield* Effect.andThen(TestClock.setTime(epoch + 100), expectGuestScopeRefused);
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'admits only a signed storefront relay, binds both owner calls to one canonical tuple and rechecks every time',
  () =>
    Effect.gen(function* verifyCalls() {
      yield* TestClock.setTime(epoch);
      const batch = Array.from({ length: MAX_DISCOVERY_DISCLOSURE_PRODUCTS }, (_, i) => product(i));
      const { admit, call, steps } = fixture({
        disclosure: ({ productRefs }) => ok(disclosure(productRefs.toReversed())),
      });
      const refused = yield* Effect.flip(admitStorefrontRetail('cs-CZ', selection, { call, scope: { ...trusted } }));
      expect(refused).toBeInstanceOf(ReadPermissionDenied);
      expect(steps).toEqual([]);
      const admission = yield* admit;
      expect(admission.context).toEqual(admitted);
      expect(Object.keys(admission)).toEqual(['context', 'disclose']);
      for (const productRefs of [batch, products]) {
        expect(yield* admission.disclose(productRefs)).toEqual({
          approvedResourceIds: productRefs.map(({ resourceId }) => resourceId),
          policyGeneration,
          validUntil: at(400),
        });
      }
      expect(steps).toEqual([
        { input: { ...tuple, ...selection, storefrontAppId, tenantId }, kind: 'call', name: 'signedIn' },
        ...[batch, products].map((productRefs) => ({
          input: { ...tuple, ...selection, evidenceRef: admitted.evidenceRef, productRefs },
          kind: 'call',
          name: 'disclosure',
        })),
      ]);
    }).pipe(withStandInDatabaseClock),
);

it.effect('rejects a stale, future, foreign or mismatched CCC admission before consulting Assortment', () =>
  Effect.gen(function* refuseScope() {
    yield* TestClock.setTime(epoch);
    for (const patch of [
      { tenantId: id(21) },
      { sellingLegalEntityId: id(22) },
      { storefrontAppId: 'another-shop' },
      { storefrontApplicationId: id(25) },
      { marketId: id(23) },
      { languageTag: 'en' },
      { retailProfileId: id(24) },
      { nextApplicabilityBoundary: at(0) },
      { evaluatedAt: at(1) },
    ]) {
      const { admit, steps } = fixture({
        signedIn: () => ok({ context: { ...admitted, ...patch }, outcome: 'ADMITTED' }),
      });
      expect(yield* Effect.flip(admit)).toBeInstanceOf(QueryUnavailable);
      expect(steps).toHaveLength(1);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('never submits an empty, oversized, duplicate, foreign or noncanonical Product set', () =>
  Effect.gen(function* refuseBatch() {
    yield* TestClock.setTime(epoch);
    const { admit, steps } = fixture();
    const admission = yield* admit;
    for (const refs of [
      [],
      Array.from({ length: MAX_DISCOVERY_DISCLOSURE_PRODUCTS + 1 }, (_, i) => product(i)),
      [product(1), product(1)],
      [{ ...product(1), tenantId: id(99) }],
      [{ ...product(1), resourceId: id(123).toUpperCase() }],
    ]) {
      expect(yield* Effect.flip(admission.disclose(refs))).toBeInstanceOf(QueryUnavailable);
    }
    yield* TestClock.setTime(epoch + 500);
    expect(yield* Effect.flip(admission.disclose(products))).toBeInstanceOf(QueryUnavailable);
    expect(steps).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('accepts explicit exclusions but never interprets missing disclosure as a denial', () =>
  Effect.gen(function* verifyExclusions() {
    yield* TestClock.setTime(epoch);
    const mixed = { ...disclosure([product(2)]), excludedProductRefs: [product(1)] };
    expect(yield* disclose(mixed)).toEqual({
      approvedResourceIds: [product(2).resourceId],
      policyGeneration,
      validUntil: at(400),
    });
    expect(yield* disclose({ ...mixed, excludedProductRefs: products, inclusions: [] })).toEqual({
      approvedResourceIds: [],
      policyGeneration,
      validUntil: at(400),
    });
    for (const excludedProductRefs of [
      [],
      [product(1), product(1)],
      [product(2)],
      [product(3)],
      [{ ...product(1), tenantId: id(99) }],
    ]) {
      expect(yield* Effect.flip(disclose({ ...mixed, excludedProductRefs }))).toBeInstanceOf(QueryUnavailable);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires one matching decision per requested Product, never Guest, partial or substituted coverage', () =>
  Effect.gen(function* refuseIncomplete() {
    yield* TestClock.setTime(epoch);
    const answer = disclosure(products);
    const guest = yield* Schema.decodeUnknownEffect(Schema.toType(DiscoveryDisclosureResponseSchema))({
      context: {
        ...answer.context,
        subject: {
          guestEvidence: {
            evidenceRef: ref(guestDiscoveryOwner, guestDiscoveryEvidenceType, admitted.evidenceRef),
            ownerModuleId: guestDiscoveryOwner,
          },
          kind: 'GUEST_PURCHASE_CONTEXT',
        },
      },
      inclusions: [],
    });
    for (const response of [
      guest,
      { ...answer, inclusions: [] },
      { ...answer, inclusions: answer.inclusions.slice(0, 1) },
      { ...answer, inclusions: [...answer.inclusions, ...answer.inclusions] },
      disclosure([product(1), product(3)]),
      disclosure([...products, product(3)]),
      {
        ...answer,
        inclusions: answer.inclusions.map((item) => ({
          ...item,
          coverage: { ...item.coverage, productRef: product(3) },
        })),
      },
    ]) {
      expect(yield* Effect.flip(disclose(response))).toBeInstanceOf(QueryUnavailable);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses even self-consistent Assortment answers for a different CCC evidence ref, subject or scope', () =>
  Effect.gen(function* pinAdmission() {
    yield* TestClock.setTime(epoch);
    for (const patch of [
      { evidenceRef: `v1:${'d'.repeat(64)}` },
      { principalId: id(25) },
      { subject: { ...renewed.subject, bindingId: id(26) } },
      { retailProfileId: id(27), subject: { ...renewed.subject, profileId: id(27) } },
      { sellingLegalEntityId: id(28) },
      { storefrontApplicationId: id(29) },
      { storefrontAppId: 'another-shop' },
      { marketId: id(30) },
      { languageTag: 'en' },
      { nextApplicabilityBoundary: at(0) },
      { evaluatedAt: at(1) },
    ]) {
      expect(yield* Effect.flip(disclose(disclosure(products, { ...renewed, ...patch })))).toBeInstanceOf(
        QueryUnavailable,
      );
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('uses the earliest exclusive boundary and rejects a window that closes during disclosure', () =>
  Effect.gen(function* boundaries() {
    yield* TestClock.setTime(epoch);
    const answer = disclosure(products, { ...renewed, nextApplicabilityBoundary: at(600) });
    expect(yield* disclose(answer)).toEqual({ approvedResourceIds, policyGeneration, validUntil: at(500) });
    const scheduled = { ...answer, policyBoundary: at(100) };
    expect(yield* disclose(scheduled)).toEqual({ approvedResourceIds, policyGeneration, validUntil: at(100) });
    const admission = yield* fixture({
      disclosure: () => TestClock.setTime(epoch + 100).pipe(Effect.andThen(ok(scheduled))),
    }).admit;
    expect(yield* Effect.flip(admission.disclose(products))).toBeInstanceOf(QueryUnavailable);
  }).pipe(withStandInDatabaseClock),
);

it.effect('distinguishes owner call failures, unavailable answers, mismatched scope and expired proof', () =>
  Effect.gen(function* diagnostics() {
    yield* TestClock.setTime(epoch);
    const messages: string[] = [];
    const capture = new Set([
      Logger.make(({ message }) => {
        messages.push(String(message));
      }),
    ]);
    const admission = yield* fixture().admit;
    yield* TestClock.setTime(epoch + 500);
    type Attempt = ReturnType<typeof fixture>['admit'] | ReturnType<typeof admission.disclose>;
    const cases: readonly (readonly [Effect.Effect<Effect.Success<Attempt>, Effect.Error<Attempt>>, string])[] = [
      [
        fixture({
          signedIn: () =>
            Effect.succeed({
              _tag: 'Unavailable',
              reason: 'The provider could not be reached',
              retryable: true,
            } as const),
        }).admit,
        'RetailAdmissionProviderUnreachable',
      ],
      [fixture({ signedIn: () => ok({ outcome: 'UNAVAILABLE', retryable: true }) }).admit, 'RetailOwnerUnavailable'],
      [
        fixture({ signedIn: () => ok({ context: { ...admitted, marketId: id(100) }, outcome: 'ADMITTED' }) }).admit,
        'RetailScopeMismatch',
      ],
      [fixture().admit, 'RetailNotCurrent'],
      [admission.disclose(products), 'RetailProofExpired'],
    ];
    for (const [effect, stage] of cases) {
      const failure = yield* effect.pipe(Effect.flip, Effect.provideService(Logger.CurrentLoggers, capture));
      expect(failure).toBeInstanceOf(QueryUnavailable);
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
      expect(messages.splice(0)).toEqual([`storefront-read-failure ${client.correlationId} ${stage}`]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('never admits a value carried by a forbidden or unknown owner outcome', () =>
  Effect.gen(function* unexpectedValue() {
    yield* TestClock.setTime(epoch);
    for (const [tag, expected] of [
      ['Forbidden', ReadPermissionDenied],
      ['Unknown', QueryUnavailable],
    ] as const) {
      const answer = {
        _tag: 'Forbidden',
        reason: selection.discoveryProof,
        value: { context: admitted, outcome: 'ADMITTED' },
      } as const;
      // Simulate a wire tag outside the SDK union.
      Object.defineProperty(answer, '_tag', { value: tag });
      const refused = yield* Effect.flip(fixture({ signedIn: () => Effect.succeed(answer) }).admit);
      expect(refused).toBeInstanceOf(expected);
    }
  }),
);

it.effect('preserves explicit denials and discards all provider diagnostics at both calls', () =>
  Effect.gen(function* ownerFailures() {
    yield* TestClock.setTime(epoch);
    // Only Customer Context's denial of the profile is the shopper's own refusal; one that refuses the storefront
    // workload's call stays the storefront's 403 below.
    expect(yield* Effect.flip(fixture({ signedIn: () => ok({ outcome: 'DENIED' }) }).admit)).toBeInstanceOf(
      SignedInSelectionDenied,
    );
    for (const [failure, expected] of [
      [{ _tag: 'Forbidden', reason: selection.discoveryProof }, ReadPermissionDenied],
      [{ _tag: 'Unavailable', reason: selection.discoveryProof, retryable: true }, QueryUnavailable],
    ] as const) {
      const initial = yield* Effect.flip(fixture({ signedIn: () => Effect.succeed(failure) }).admit);
      const admission = yield* fixture({ disclosure: () => Effect.succeed(failure) }).admit;
      const rechecked = yield* Effect.flip(admission.disclose(products));
      for (const refused of [initial, rechecked]) {
        expect(refused).toBeInstanceOf(expected);
        expect(refused).not.toHaveProperty('cause');
        expect(String(refused)).not.toContain(selection.discoveryProof);
      }
    }
  }).pipe(withStandInDatabaseClock),
);

const wireUntil = (offset: number) =>
  makeCatalogSearchPricingWire({ amount: '1', assessedAt: at(-5), tenantId, validUntil: at(offset) });
const pricingWire = wireUntil(300);
const pricingRequest = Schema.decodeUnknownSync(CatalogRetailSearchPricingRequestSchema)(pricingWire.request);
const pairedAnswer = ({ expectedBasis, response }: ReturnType<typeof wireUntil>) =>
  Schema.decodeUnknownSync(CatalogRetailSearchPricingResponseSchema)({
    kind: 'verified',
    pricing: response,
    selections: { basis: expectedBasis, kind: 'verified', products: response.products },
  });
const verifiedPricing = pairedAnswer(pricingWire);
const pricedAdmission = Effect.fnUntraced(function* pricedAdmission(
  catalogPricing: NonNullable<ExecutionStandInAnswers<typeof listingCalls>['catalogPricing']>,
) {
  const { call, steps } = fixture({ catalogPricing });
  const { pricing } = withRetailPricing(yield* admitStorefrontRetail('cs-CZ', selection, { call, scope: trusted }), {
    call,
    scope: trusted,
  });
  if (!pricing) {
    throw new Error('Missing one-unit relay');
  }
  return { pricing, steps };
});

it.effect('relays only the exact one-unit Catalog request without the discovery proof', () =>
  Effect.gen(function* relayOneUnit() {
    yield* TestClock.setTime(epoch);
    const { pricing, steps } = yield* pricedAdmission(() => ok(verifiedPricing));
    expect(yield* pricing(pricingRequest)).toEqual(verifiedPricing);
    expect(steps.slice(1)).toEqual([{ input: pricingRequest, kind: 'call', name: 'catalogPricing' }]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('relays a roster Catalog states is too many to price as such, never as an outage', () =>
  Effect.gen(function* relayTooMany() {
    yield* TestClock.setTime(epoch);
    const { pricing } = yield* pricedAdmission(() => ok({ kind: 'too_many' }));
    expect(yield* pricing(pricingRequest)).toEqual({ kind: 'too_many' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects foreign, non-unit and expired requests before Catalog', () =>
  Effect.gen(function* refuseInvalidRequest() {
    yield* TestClock.setTime(epoch);
    const { pricing, steps } = yield* pricedAdmission(() => ok(verifiedPricing));
    const { expectedBasis, productRefs } = pricingRequest;
    for (const request of [
      { ...pricingRequest, amount: '2' },
      {
        ...pricingRequest,
        expectedBasis: { ...expectedBasis, tenantId: id(99) },
        productRefs: productRefs.map((p) => ({ ...p, tenantId: id(99) })),
      },
      { ...pricingRequest, expectedBasis: { ...expectedBasis, locale: 'en' } },
      {
        ...pricingRequest,
        expectedBasis: { ...expectedBasis, nextBoundary: DateTime.formatIso(at(0)).replace('Z', '000Z') },
      },
    ]) {
      expect(yield* Effect.flip(pricing(request))).toBeInstanceOf(QueryUnavailable);
    }
    yield* TestClock.setTime(epoch + 500);
    expect(yield* Effect.flip(pricing(pricingRequest))).toBeInstanceOf(QueryUnavailable);
    expect(steps).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects substituted, malformed, unavailable and expired paired Catalog answers', () =>
  Effect.gen(function* refuseInvalidAnswer() {
    yield* TestClock.setTime(epoch);
    const { pricing } = yield* pricedAdmission(() => ok(verifiedPricing));
    expect(yield* Effect.flip(pricing({ ...pricingRequest, productRefs: [product(1)] }))).toBeInstanceOf(
      QueryUnavailable,
    );
    for (const answer of [{ kind: 'unavailable' } as const, { ...verifiedPricing, unexpected: true }]) {
      const relay = yield* pricedAdmission(() => ok(answer));
      expect(yield* Effect.flip(relay.pricing(pricingRequest))).toBeInstanceOf(QueryUnavailable);
    }
    for (const [offset, answer] of [
      [300, verifiedPricing],
      [500, pairedAnswer(wireUntil(600))],
    ] as const) {
      yield* TestClock.setTime(epoch);
      const relay = yield* pricedAdmission(() => Effect.andThen(TestClock.setTime(epoch + offset), ok(answer)));
      expect(yield* Effect.flip(relay.pricing(pricingRequest))).toBeInstanceOf(QueryUnavailable);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('preserves Catalog denials without owner diagnostics', () =>
  Effect.gen(function* preserveDenial() {
    yield* TestClock.setTime(epoch);
    for (const [failure, expected] of [
      [{ _tag: 'Forbidden', reason: selection.discoveryProof }, ReadPermissionDenied],
      [{ _tag: 'Unavailable', reason: selection.discoveryProof, retryable: true }, QueryUnavailable],
    ] as const) {
      const { pricing } = yield* pricedAdmission(() => Effect.succeed(failure));
      const refused = yield* Effect.flip(pricing(pricingRequest));
      expect(refused).toBeInstanceOf(expected);
      expect(String(refused)).not.toContain(selection.discoveryProof);
    }
  }).pipe(withStandInDatabaseClock),
);
