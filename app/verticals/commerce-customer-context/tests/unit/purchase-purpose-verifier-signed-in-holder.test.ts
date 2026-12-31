import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
/**
 * E29 D2 (change 1): the Cart (and the owners that answer about the same candidate) verify the context of a SIGNED-IN
 * holder as the managed storefront client. The Market owner, asked with the holder as `subject`, would call this owner's
 * subject restrictions back as a storefront-client relay, which that Read does not admit, so its answer is unavailable
 * (the scripted Market below behaves so for every non-Guest subject) and a signed-in holder could never be verified.
 * The holder's own restrictions are therefore applied in process and the Market is asked without a subject.
 */
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { DateTime, Effect, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import {
  runVerifyPurchasePurposeContext,
  verifyPurchasePurposeContextCalls,
} from '../../src/api/verify-purchase-purpose-context.read.ts';
import type { MarketSubjectRestrictionProfileObservation } from '../../src/api/market-subject-restrictions-current.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';
import { marketResolved, marketUnavailableResponse } from '../support/purchase-purpose-market-fixtures.ts';
import { subjectRestrictionsFixture } from '../support/subject-restrictions-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const holderPrincipalId = '77777777-7777-4777-8777-777777777777';
const clientPrincipalId = '88888888-8888-4888-8888-888888888888';
const profileId = '99999999-9999-4999-8999-999999999999';
const counterpartyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyProfileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const digest = 'e'.repeat(64);
const setup = purchasingContextAt(NOW, 6);

const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(STAFF_AUTHENTICATION_NAMESPACE_ID),
  authMethod: 'api_key',
  correlationId: 'signed-in-verifier',
  legalEntityId,
  principalId: clientPrincipalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
/** The Cart acting for the managed storefront client: the verifier of AD-1 step 3. */
const cartScope = trustVerifiedGatewayPrincipalContext({ ...storefrontClient }, 'c'.repeat(64), undefined, {
  appId: 'commerce-cart',
  buildMarker: 'test-build',
  principalId: clientPrincipalId,
});

const retailClaim = {
  candidateDigest: digest,
  operation: 'PREPARE' as const,
  purpose: 'PURCHASE' as const,
  scope: {
    channelId: 'B2C' as const,
    holder: {
      kind: 'PRINCIPAL' as const,
      principalId: holderPrincipalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE' as const, profileResourceId: profileId },
    },
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontId,
    tenantId,
  },
} satisfies PurchasePurposeContextRequest;
const counterpartyClaim = {
  ...retailClaim,
  scope: {
    ...retailClaim.scope,
    channelId: 'B2B' as const,
    holder: {
      kind: 'PRINCIPAL' as const,
      principalId: holderPrincipalId,
      purchasingSubject: { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' as const },
    },
  },
} satisfies PurchasePurposeContextRequest;

const rights = (held: boolean) => ({
  counterparty: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
  guestSession: () => Effect.succeed(Option.none()),
  retail: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
});
const authorityFor = (market: PurchasePurposeMarketEligibility, held: boolean, principalId = holderPrincipalId) =>
  purchasePurposeContextAuthority(
    { market, rights: rights(held) },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };

const issuedRef = (claim: PurchasePurposeContextRequest) =>
  Effect.gen(function* issueFor() {
    const outcome = yield* authorityFor(eligible, true).issue(claim);
    return 'contextRef' in outcome ? outcome.contextRef : '';
  });

const subjectKinds = (seen: readonly ResolveCommerceMarketRequest[]) => seen.map(({ subject }) => subject?.kind);

/**
 * The Market owner as it behaves under a storefront-client relay: a request that names a non-Guest subject makes it
 * call this owner's subject restrictions, which are refused there, so it cannot answer; one without a subject resolves.
 */
const verifyAsCart = (
  claim: PurchasePurposeContextRequest,
  contextRef: string,
  options: {
    readonly held?: boolean;
    readonly marketChannel?: 'B2B' | 'B2C';
    readonly seen: ResolveCommerceMarketRequest[];
    readonly sellerId?: string;
    readonly state?: MarketSubjectRestrictionProfileObservation['state'];
  },
) => {
  const standIn = makeExecutionStandIn(verifyPurchasePurposeContextCalls, {
    answers: {
      resolveMarket: (request: ResolveCommerceMarketRequest) => {
        options.seen.push(request);
        return Effect.succeed(
          request.subject !== undefined && request.subject.kind !== 'GUEST'
            ? { _tag: 'Ok' as const, value: marketUnavailableResponse }
            : {
                _tag: 'Ok' as const,
                value: marketResolved(
                  { sellingLegalEntityId: legalEntityId, tenantId },
                  marketId,
                  'EXPLICIT',
                  options.marketChannel ?? claim.scope.channelId,
                ),
              },
        );
      },
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      authorityWith: () => authorityFor(eligible, false),
      counterpartyProfile: () => Effect.succeed(Option.some(counterpartyProfileId)),
      subjectRestrictions: subjectRestrictionsFixture(
        { sellerId: options.sellerId ?? legalEntityId, tenantId },
        options.state ?? 'ACTIVE',
      ),
      verifierAuthorityWith: (market: PurchasePurposeMarketEligibility) => authorityFor(market, options.held ?? true),
    }),
  });
  return runVerifyPurchasePurposeContext(
    { contextRef, request: claim },
    {
      access: {},
      call: standIn.call,
      execution: {
        compositionRevision: 'composition-revision-1',
        identity: RequestExecutionSchema.make({ via: 'person' }),
        operationKey: 'commerce.customer-context.api.verify-purchase-purpose-context',
        owningModuleKey: 'commerce.customer-context',
      },
      readKey: 'commerce.customer-context.api.verify-purchase-purpose-context',
      scope: cartScope,
      transaction: standIn.transaction,
    },
  );
};

it.effect('verifies the context of a signed-in Retail holder for the Cart without a Market subject', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* retail() {
        const seen: ResolveCommerceMarketRequest[] = [];
        const verified = yield* verifyAsCart(retailClaim, yield* issuedRef(retailClaim), { seen });
        expect(labelOf(verified.result)).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(subjectKinds(seen)).toStrictEqual([undefined]);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('verifies the context of a signed-in Counterparty holder for the Cart without a Market subject', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* counterparty() {
        const seen: ResolveCommerceMarketRequest[] = [];
        const verified = yield* verifyAsCart(counterpartyClaim, yield* issuedRef(counterpartyClaim), { seen });
        expect(labelOf(verified.result)).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect(subjectKinds(seen)).toStrictEqual([undefined]);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'applies the holder restrictions itself: an inactive profile, another seller or Channel is not eligible',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* restricted() {
          const seen: ResolveCommerceMarketRequest[] = [];
          const contextRef = yield* issuedRef(retailClaim);
          const suspended = yield* verifyAsCart(retailClaim, contextRef, { seen, state: 'SUSPENDED' });
          expect(labelOf(suspended.result)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE');
          const otherSeller = yield* verifyAsCart(retailClaim, contextRef, {
            seen,
            sellerId: '33333333-3333-4333-8333-333333333334',
          });
          expect(labelOf(otherSeller.result)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE');
          // A Counterparty is B2B only: a Market resolved for another Channel is not the claimed one.
          const wrongChannel = yield* verifyAsCart(retailClaim, contextRef, { marketChannel: 'B2B', seen });
          expect(labelOf(wrongChannel.result)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('still ends a context whose holder lost the right, and never puts the holder to the Market owner', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* revoked() {
        const seen: ResolveCommerceMarketRequest[] = [];
        const lost = yield* verifyAsCart(retailClaim, yield* issuedRef(retailClaim), { held: false, seen });
        expect(labelOf(lost.result)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:PERMISSION_NOT_HELD');
        expect(seen.every(({ subject }) => subject === undefined)).toBe(true);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);
