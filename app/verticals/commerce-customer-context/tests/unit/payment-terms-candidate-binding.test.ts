import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
import { asStorefrontClientCaller } from '../support/storefront-client-scope.ts';

import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Option, Result } from 'effect';

import { expect, it } from 'effect-rstest';

import type { GuestPaymentTermsResolutionRequest } from '../../shared/apis/guest-payment-terms-resolution.ts';
import type { PaymentTermsResolutionRequest } from '../../shared/apis/payment-terms-resolution.ts';
import {
  guestPaymentTermsResolutionCalls,
  runGuestPaymentTermsResolution,
} from '../../src/api/guest-payment-terms-resolution.read.ts';
import type { GuestPaymentTermsResolutionRunContext } from '../../src/api/guest-payment-terms-resolution.read.ts';
import { paymentTermsResolutionCalls, runPaymentTermsResolution } from '../../src/api/payment-terms-resolution.read.ts';
import type { PaymentTermsResolutionRunContext } from '../../src/api/payment-terms-resolution.read.ts';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type { ResolveCommerceMarketResponse } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { purchaseCandidatePort } from '../../src/services/purchase-candidate-binding.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
} from '../../src/services/purchase-purpose-context.service.ts';
import type {
  PurchasePurposeMarketEligibility,
  PurchasePurposeRights,
} from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '77777777-7777-4777-8777-777777777777';
const sessionId = '70000000-0000-4000-8000-000000000001';
const digest = 'd'.repeat(64);
const setup = purchasingContextAt(NOW, 3);
const continuity = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
};
const purchasingContext = {
  channelId: 'B2C',
  contextRevision: 'context-7',
  marketId,
  sellingLegalEntityId: legalEntityId,
  storefrontId,
};
const signedInScope = {
  authBindingId: '88888888-8888-4888-8888-888888888888',
  authContextRef: 'better-auth-session:payment-terms-candidate',
  authMethod: 'session' as const,
  correlationId: 'payment-terms-candidate',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const scope = asStorefrontClientCaller(signedInScope);
const missingPolicy = { _tag: 'MISSING_PAYMENT_TERM_POLICY' as const, reason: 'no policy' };

const guestRights = (current: boolean): PurchasePurposeRights => ({
  counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
  guestSession: () =>
    Effect.succeed(Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: !current })),
  retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
});
/** What the Market owner answers to the explicit selection of the candidate's Market and seller. */
const marketAnswer = (market: 'ELIGIBLE' | 'UNAVAILABLE'): Effect.Effect<CallOutcome<ResolveCommerceMarketResponse>> =>
  Effect.succeed(
    market === 'ELIGIBLE'
      ? { _tag: 'Ok', value: marketResolved({ sellingLegalEntityId: legalEntityId, tenantId }, marketId) }
      : { _tag: 'Unavailable', reason: 'The Market owner is down', retryable: true },
  );
const authorityFor = (rights: PurchasePurposeRights, market: 'ELIGIBLE' | 'UNAVAILABLE' = 'ELIGIBLE') =>
  purchasePurposeContextAuthority(
    {
      market: {
        verify: () =>
          market === 'ELIGIBLE'
            ? Effect.succeed('ELIGIBLE')
            : Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
      },
      rights,
    },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const authorityOf = (rights: PurchasePurposeRights, market: PurchasePurposeMarketEligibility) =>
  purchasePurposeContextAuthority(
    { market, rights },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const issued = Effect.fn('issued')(function* issued(authority: ReturnType<typeof authorityFor>) {
  const outcome = yield* authority.issue({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: { continuity, kind: 'GUEST' },
      marketId,
      sellingLegalEntityId: legalEntityId,
      storefrontId,
      tenantId,
    },
  });
  return 'contextRef' in outcome ? outcome.contextRef : '';
});

const guestRun = (
  rights: PurchasePurposeRights,
  request: GuestPaymentTermsResolutionRequest,
  market: 'ELIGIBLE' | 'UNAVAILABLE' = 'ELIGIBLE',
) => {
  let policyReads = 0;
  const standIn = makeExecutionStandIn(guestPaymentTermsResolutionCalls, {
    answers: {
      currentPaymentTerms: () => Effect.die('the Catalog must not be called'),
      resolveMarket: () => marketAnswer(market),
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      candidatesWith: (marketPort: PurchasePurposeMarketEligibility) =>
        purchaseCandidatePort(authorityOf(rights, marketPort), principalId),
      resolvePolicy: () => {
        policyReads += 1;
        return Effect.succeed(missingPolicy);
      },
    }),
  });
  const context: GuestPaymentTermsResolutionRunContext = {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision: 'composition-revision-1',
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: 'commerce.customer-context.api.guest-payment-terms-resolution',
      owningModuleKey: 'commerce.customer-context',
    },
    readKey: 'commerce.customer-context.api.guest-payment-terms-resolution',
    scope,
    transaction: standIn.transaction,
  };
  return { policyReads: () => policyReads, result: runGuestPaymentTermsResolution(request, context) };
};

const guestRequest = (contextRef: string, candidateDigest = digest): GuestPaymentTermsResolutionRequest => ({
  at: '2026-12-21T09:00:00.000Z',
  candidate: { candidateDigest, contextRef, continuity },
  purchasingContext,
});

it.effect('resolves Guest Payment Terms for a candidate only after its purchase-purpose context is verified', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* verified() {
        const authority = authorityFor(guestRights(true));
        const contextRef = yield* issued(authority);
        const { policyReads, result } = guestRun(guestRights(true), guestRequest(contextRef));
        expect(labelOf((yield* result).result)).toBe('MISSING_PAYMENT_TERM_POLICY:no policy');
        expect(policyReads()).toBe(1);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses a Guest candidate of another digest or an ended session before any term is resolved', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* refused() {
        const contextRef = yield* issued(authorityFor(guestRights(true)));
        const other = guestRun(guestRights(true), guestRequest(contextRef, 'f'.repeat(64)));
        expect(yield* other.result.pipe(Effect.flip)).toMatchObject({
          code: 'read_permission_denied',
          reason: expect.stringContaining('CONTEXT_MISMATCH'),
        });
        const ended = guestRun(guestRights(false), guestRequest(contextRef));
        expect(yield* ended.result.pipe(Effect.flip)).toMatchObject({
          code: 'read_permission_denied',
          reason: expect.stringContaining('CONTEXT_NOT_AUTHORIZED'),
        });
        expect(other.policyReads() + ended.policyReads()).toBe(0);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('is unavailable, never verified, while the Market of the candidate cannot be verified', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* unavailable() {
        const contextRef = yield* issued(authorityFor(guestRights(true)));
        const { policyReads, result } = guestRun(guestRights(true), guestRequest(contextRef), 'UNAVAILABLE');
        expect(yield* result.pipe(Effect.flip)).toMatchObject({ code: 'read_handler_unavailable' });
        expect(policyReads()).toBe(0);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('binds the authenticated Payment Terms resolution to the candidate before reading any profile state', () =>
  setup.pipe(
    Effect.flatMap((environment) =>
      Effect.gen(function* authenticated() {
        const counterpartyRef = {
          moduleId: 'party.registry' as const,
          resourceId: 'company-1',
          resourceType: 'party.registry.counterparty' as const,
          tenantId,
        };
        const profileRef = {
          moduleId: 'commerce.customer-context' as const,
          resourceId: '33333333-3333-4333-8333-333333333333',
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
          tenantId,
        };
        const request: PaymentTermsResolutionRequest = {
          at: '2026-12-21T09:00:00.000Z',
          authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
          candidate: { candidateDigest: digest, contextRef: 'ccc:purchase:not.a.sealed.reference.at.all' },
          profileRef,
          purchasingContext: { ...purchasingContext, channelId: 'B2B' },
        };
        let snapshotReads = 0;
        const standIn = makeExecutionStandIn(paymentTermsResolutionCalls, {
          answers: {
            currentPaymentTerms: () => Effect.die('the Catalog must not be called'),
            resolveMarket: () => marketAnswer('ELIGIBLE'),
          },
          operationAt: DateTime.makeUnsafe(NOW),
          services: () => ({
            candidatesWith: (marketPort: PurchasePurposeMarketEligibility) =>
              purchaseCandidatePort(authorityOf(guestRights(true), marketPort), principalId),
            readSnapshot: () => {
              snapshotReads += 1;
              return Effect.succeed(Result.fail(missingPolicy));
            },
          }),
        });
        const context: PaymentTermsResolutionRunContext = {
          access: {},
          call: standIn.call,
          execution: {
            compositionRevision: 'composition-revision-1',
            identity: RequestExecutionSchema.make({ via: 'person' }),
            operationKey: 'commerce.customer-context.api.payment-terms-resolution',
            owningModuleKey: 'commerce.customer-context',
          },
          readKey: 'commerce.customer-context.api.payment-terms-resolution',
          scope,
          transaction: standIn.transaction,
        };
        const denied = yield* runPaymentTermsResolution(request, context).pipe(Effect.flip);
        expect(denied).toMatchObject({
          code: 'read_permission_denied',
          reason: expect.stringContaining('CONTEXT_MISMATCH'),
        });
        expect(snapshotReads).toBe(0);
      }).pipe(Effect.provideContext(environment)),
    ),
  ),
);
