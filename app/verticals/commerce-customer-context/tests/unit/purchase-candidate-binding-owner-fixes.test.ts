import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';

import { Effect, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import { CommerceQuantityResolutionRequestSchema } from '../../shared/apis/commerce-quantity-resolution.ts';
import { handleCommerceQuantityResolution } from '../../src/api/commerce-quantity-resolution.read.ts';
import { purchaseCandidatePort } from '../../src/services/purchase-candidate-binding.ts';
import type { PurchaseCandidatePort } from '../../src/services/purchase-candidate-binding.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { CounterpartyPurchasingProfileLookup } from '../../src/services/purchase-purpose-market.ts';
import type { PurchasePurposeRights } from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const NOW = 1_800_000_000_000;
const tenantId = '10000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '20000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const digest = 'e'.repeat(64);
const counterpartyId = 'counterparty-1';
const ownProfile = 'profile-own';
const setup = purchasingContextAt(NOW, 5);
const selection = {
  productRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000011',
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000012',
    resourceType: 'commerce.catalog.variant' as const,
    tenantId,
  },
};
const rights: PurchasePurposeRights = {
  counterparty: () => Effect.succeed('ALLOWED'),
  guestSession: () =>
    Effect.succeed(Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: false })),
  retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
};
const authority = purchasePurposeContextAuthority(
  { market: { verify: () => Effect.succeed('ELIGIBLE') }, rights },
  { legalEntityId: sellingLegalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
);
const scopeBody = {
  channelId: 'B2B' as const,
  marketId,
  sellingLegalEntityId,
  storefrontId,
  tenantId,
};
const counterpartyHolder = {
  kind: 'PRINCIPAL' as const,
  principalId,
  purchasingSubject: { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' as const },
};
const issueFor = (operation: 'READ' | 'PREPARE') =>
  authority
    .issue({
      candidateDigest: digest,
      operation,
      purpose: 'PURCHASE',
      scope: { ...scopeBody, holder: counterpartyHolder },
    })
    .pipe(Effect.map((outcome) => ('contextRef' in outcome ? outcome.contextRef : '')));

type VerifyInput = Parameters<PurchaseCandidatePort['verify']>[0];
const verifyInputFor = (binding: VerifyInput['binding'], subject: VerifyInput['subject']): VerifyInput => ({
  binding,
  channelId: 'B2B',
  marketId,
  sellingLegalEntityId,
  storefrontId,
  subject,
  tenantId,
});
const verifyInput = (binding: VerifyInput['binding']) =>
  verifyInputFor(binding, { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' });
const verifyInputWithProfile = (binding: VerifyInput['binding'], profileResourceId: string) =>
  verifyInputFor(binding, { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY', profileResourceId });
const outcomeOf = (port: PurchaseCandidatePort, input: VerifyInput) =>
  port.verify(input).pipe(
    Effect.as('VERIFIED'),
    Effect.catchTags({
      PurchaseCandidateRefused: ({ reason }) => Effect.succeed(reason),
      PurchaseCandidateUnavailable: () => Effect.succeed('UNAVAILABLE'),
    }),
  );

it.effect('carries the operation of the candidate: a READ context verifies only as READ, never as PREPARE', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* operation() {
        const readRef = yield* issueFor('READ');
        const port = purchaseCandidatePort(authority, principalId);
        const binding = { candidateDigest: digest, contextRef: readRef };
        expect(yield* outcomeOf(port, verifyInput({ ...binding, operation: 'READ' }))).toBe('VERIFIED');
        expect(yield* outcomeOf(port, verifyInput(binding))).toBe('CONTEXT_MISMATCH');
        expect(yield* outcomeOf(port, verifyInput({ ...binding, operation: 'PREPARE' }))).toBe('CONTEXT_MISMATCH');
        const prepareRef = yield* issueFor('PREPARE');
        expect(yield* outcomeOf(port, verifyInput({ candidateDigest: digest, contextRef: prepareRef }))).toBe(
          'VERIFIED',
        );
        expect(
          yield* outcomeOf(port, verifyInput({ candidateDigest: digest, contextRef: prepareRef, operation: 'READ' })),
        ).toBe('CONTEXT_MISMATCH');
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses a Purchasing Profile that is not the one the verified Counterparty holds', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* profile() {
        const binding = { candidateDigest: digest, contextRef: yield* issueFor('PREPARE') };
        const asked: Parameters<CounterpartyPurchasingProfileLookup>[0][] = [];
        const lookup =
          (profileId: Option.Option<string>): CounterpartyPurchasingProfileLookup =>
          (input) => {
            asked.push(input);
            return Effect.succeed(profileId);
          };
        const own = purchaseCandidatePort(authority, principalId, lookup(Option.some(ownProfile)));
        expect(yield* outcomeOf(own, verifyInputWithProfile(binding, ownProfile))).toBe('VERIFIED');
        expect(asked).toStrictEqual([{ counterpartyResourceId: counterpartyId, principalId }]);
        expect(yield* outcomeOf(own, verifyInputWithProfile(binding, 'profile-of-another-counterparty'))).toBe(
          'CONTEXT_MISMATCH',
        );
        const none = purchaseCandidatePort(authority, principalId, lookup(Option.none()));
        expect(yield* outcomeOf(none, verifyInputWithProfile(binding, ownProfile))).toBe('CONTEXT_MISMATCH');
        // Without a lookup the profile cannot be verified: unavailable, never accepted on the caller's word.
        expect(
          yield* outcomeOf(purchaseCandidatePort(authority, principalId), verifyInputWithProfile(binding, ownProfile)),
        ).toBe('UNAVAILABLE');
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

const trustedScope = (appId: string): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeSync(TrustedPrincipalContextSchema)({
        authBindingId: '10000000-0000-4000-8000-000000000001',
        authContextRef: 'api-key:storefront-client',
        authenticationNamespaceId: 'ontos.staff.better-auth.v1',
        authMethod: 'api_key',
        legalEntityId: sellingLegalEntityId,
        principalId,
        tenantId,
      }),
      correlationId: 'candidate-required',
      trustedStorefrontId: storefrontId,
    },
    'c'.repeat(64),
    undefined,
    { appId, buildMarker: 'test-build', principalId: '33333333-3333-4333-8333-333333333333' },
  );
const withoutCandidate = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
  at: '2026-12-21T09:00:00.000Z',
  lines: [{ lineId: 'line-1', requestedQuantity: '7', selection }],
  purchasingContext: { channelId: 'B2C', commerceMarketId: marketId, sellingLegalEntityId, storefrontId, tenantId },
  subject: { kind: 'GUEST' },
});

it.effect('requires a candidate from the Commerce Storefront API and resolves nothing without one', () =>
  Effect.gen(function* required() {
    let resolved = 0;
    const services = {
      candidates: purchaseCandidatePort(authority, principalId),
      resolve: () => {
        resolved += 1;
        return Effect.succeed({
          _tag: 'MISSING_COMMERCE_QUANTITY_POLICY' as const,
          equivalentSelectionKey: 'selection-1',
          lineIds: ['line-1'],
        });
      },
    };
    const run = (appId: string) =>
      handleCommerceQuantityResolution(withoutCandidate, {
        readKey: 'commerce.customer-context.api.commerce-quantity-resolution',
        scope: trustedScope(appId),
        services,
      });
    expect(yield* run('commerce-storefront-api').pipe(Effect.flip)).toMatchObject({ code: 'read_permission_denied' });
    expect(resolved).toBe(0);
    // Another admitted actor keeps the unchanged resolution of a request that names no candidate.
    yield* run('commerce-cart');
    expect(resolved).toBe(1);
  }).pipe(withStandInDatabaseClock),
);
