import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';

import { Effect, Option, Schema } from 'effect';

import { describe, expect, it } from 'effect-rstest';

import { unavailablePurchaseCurrencyDependency } from '../../shared/domain/purchase-currency-dependency.ts';
import type { PurchaseCurrencyPurchasingContextPortService } from '../../shared/domain/purchase-currency-context-port.ts';
import {
  InconsistentPurchaseCurrencyPolicy,
  PurchaseCurrencyResolutionRequestSchema,
} from '../../shared/domain/purchase-currency-resolution.ts';
import { purchaseCurrencyPortForCandidates } from '../../src/services/purchase-currency-purchase-purpose-context.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeRights } from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const isRefusal = Schema.is(InconsistentPurchaseCurrencyPolicy);
const NOW = 1_800_000_000_000;
const TENANT = '20000000-0000-4000-8000-000000000001';
const SELLER = '30000000-0000-4000-8000-000000000001';
const STOREFRONT = '40000000-0000-4000-8000-000000000001';
const MARKET = '50000000-0000-4000-8000-000000000001';
const BUYER = '60000000-0000-4000-8000-000000000001';
const SESSION_ID = '70000000-0000-4000-8000-000000000001';
const DIGEST = 'c'.repeat(64);
const OBSERVED_AT = '2026-12-21T09:00:00.000Z';

const setup = purchasingContextAt(NOW, 9);

const baseContext = {
  channelId: 'B2C',
  marketId: MARKET,
  sellingLegalEntityId: SELLER,
  storefrontId: STOREFRONT,
  tenantId: TENANT,
};
const guestSubjectInput = {
  guestEvidenceRef: `ccc:guest-evidence:${SESSION_ID}`,
  guestSessionRef: `ccc:guest-session:${SESSION_ID}`,
  kind: 'GUEST',
} as const;
type SubjectInput = (typeof PurchaseCurrencyResolutionRequestSchema)['Encoded']['subject'];
interface NamedPurchase {
  readonly candidateDigest?: string;
  readonly cartId?: string;
}

/** Everything typed comes from the contract's own decoding, never from a cast. */
const requestOf = (named: NamedPurchase, contextRevision = 'r1', subject: SubjectInput = guestSubjectInput) =>
  Schema.decodeUnknownSync(PurchaseCurrencyResolutionRequestSchema)({
    contextRevision,
    purchasingContext: { ...baseContext, ...named },
    requestedAt: OBSERVED_AT,
    subject,
  });
const isValidRequest = (named: NamedPurchase) =>
  Option.isSome(
    Schema.decodeUnknownOption(PurchaseCurrencyResolutionRequestSchema)({
      contextRevision: 'r1',
      purchasingContext: { ...baseContext, ...named },
      requestedAt: OBSERVED_AT,
      subject: guestSubjectInput,
    }),
  );
const candidateRequest = (contextRevision: string, candidateDigest = DIGEST) =>
  requestOf({ candidateDigest }, contextRevision);
const resolveInput = (request: ReturnType<typeof requestOf>) => ({
  claimedContext: request.purchasingContext,
  claimedContextRevision: request.contextRevision,
  claimedSubject: request.subject,
  observedAt: OBSERVED_AT,
  scope: { legalEntityId: SELLER, principalId: BUYER, storefrontId: STOREFRONT, tenantId: TENANT },
});
/** The same operation before any Principal has been verified. */
const withoutPrincipal = (request: ReturnType<typeof requestOf>) => ({
  ...resolveInput(request),
  scope: { legalEntityId: SELLER, storefrontId: STOREFRONT, tenantId: TENANT },
});

const cartBound: PurchaseCurrencyPurchasingContextPortService = {
  resolveCurrent: () =>
    Effect.fail(unavailablePurchaseCurrencyDependency('purchasing_context_unavailable', 'cart port')),
};

const guestRights = (current: boolean): PurchasePurposeRights => ({
  counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
  guestSession: () =>
    Effect.succeed(Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: !current })),
  retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
});

const authorityFor = (rights: PurchasePurposeRights) =>
  purchasePurposeContextAuthority(
    { market: { verify: () => Effect.succeed('ELIGIBLE') }, rights },
    {
      legalEntityId: SELLER,
      principalId: BUYER,
      relayedShopCustomer: false,
      storefrontId: STOREFRONT,
      tenantId: TENANT,
    },
  );

const issueGuestContext = Effect.fn('issueGuestContext')(function* issueGuestContext(
  authority: ReturnType<typeof authorityFor>,
) {
  const issued = yield* authority.issue({
    candidateDigest: DIGEST,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: guestSubjectInput.guestEvidenceRef,
          guestSessionRef: guestSubjectInput.guestSessionRef,
        },
        kind: 'GUEST',
      },
      marketId: MARKET,
      sellingLegalEntityId: SELLER,
      storefrontId: STOREFRONT,
      tenantId: TENANT,
    },
  });
  return 'contextRef' in issued ? issued.contextRef : '';
});

describe('Purchase Currency context for a pre-write candidate (#1959)', () => {
  it('names exactly one of an existing Cart and a candidate', () => {
    expect(isValidRequest({ cartId: 'cart-1' })).toBe(true);
    expect(isValidRequest({ candidateDigest: DIGEST })).toBe(true);
    expect(isValidRequest({})).toBe(false);
    expect(isValidRequest({ candidateDigest: DIGEST, cartId: 'cart-1' })).toBe(false);
  });

  it.effect('verifies the context of a candidate with no Cart and returns the claimed facts', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* verified() {
          const authority = authorityFor(guestRights(true));
          const contextRef = yield* issueGuestContext(authority);
          expect(contextRef).not.toBe('');
          const request = candidateRequest(contextRef);
          const facts = yield* purchaseCurrencyPortForCandidates(authority, cartBound).resolveCurrent(
            resolveInput(request),
          );
          expect(facts.contextRevision).toBe(contextRef);
          expect(facts.purchasingContext).toStrictEqual(request.purchasingContext);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect(
    'refuses with a typed failure when the candidate, the reference or the Guest session is not the one verified',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* refused() {
            const live = authorityFor(guestRights(true));
            const contextRef = yield* issueGuestContext(live);
            const port = purchaseCurrencyPortForCandidates(live, cartBound);
            const refusal = (request: ReturnType<typeof requestOf>, target = port) =>
              Effect.flip(target.resolveCurrent(resolveInput(request)));
            // Another candidate than the one the context was issued for.
            expect(isRefusal(yield* refusal(candidateRequest(contextRef, 'd'.repeat(64))))).toBe(true);
            // A reference that is no purchase context.
            expect(isRefusal(yield* refusal(candidateRequest('not-a-context')))).toBe(true);
            // The Guest session ended after issue: the same reference no longer verifies.
            const ended = purchaseCurrencyPortForCandidates(authorityFor(guestRights(false)), cartBound);
            expect(isRefusal(yield* refusal(candidateRequest(contextRef), ended))).toBe(true);
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect('never lets a claimed revision equal a refusal: the former sentinel is refused like any other claim', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* sentinel() {
          const port = purchaseCurrencyPortForCandidates(authorityFor(guestRights(true)), cartBound);
          for (const claimed of ['purchase-purpose:refused', 'refused', 'purchase-purpose.v1']) {
            const failure = yield* Effect.flip(port.resolveCurrent(resolveInput(candidateRequest(claimed))));
            expect(isRefusal(failure)).toBe(true);
          }
        }).pipe(Effect.provideContext(services)),
      ),
    ),
  );

  it.effect('refuses a context that names both a Cart and a candidate before reading any owner fact', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* both() {
          const authority = authorityFor(guestRights(true));
          const contextRef = yield* issueGuestContext(authority);
          const request = candidateRequest(contextRef);
          const cartRequest = requestOf({ cartId: 'cart-1' });
          const port = purchaseCurrencyPortForCandidates(authority, cartBound);
          const failure = yield* Effect.flip(
            port.resolveCurrent({
              ...resolveInput(request),
              claimedContext: { ...cartRequest.purchasingContext, ...request.purchasingContext },
            }),
          );
          expect(isRefusal(failure)).toBe(true);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('sends a purchase that names a Cart to the Cart port and needs a verified Principal for a profile', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* routing() {
          const port = purchaseCurrencyPortForCandidates(authorityFor(guestRights(true)), cartBound);
          const viaCart = yield* Effect.flip(port.resolveCurrent(resolveInput(requestOf({ cartId: 'cart-1' }))));
          expect('reason' in viaCart && viaCart.reason).toBe('cart port');
          const profileRequest = requestOf({ candidateDigest: DIGEST }, 'ccc:purchase:aaaaaaaaaaaaaaaaaaaaaaaa', {
            authorizationSubject: { kind: 'RETAIL' },
            kind: 'PROFILE',
            profileRef: {
              moduleId: 'commerce.customer-context',
              resourceId: 'profile-1',
              resourceType: 'commerce.customer-context.retail-customer-profile',
              tenantId: TENANT,
            },
          });
          const noPrincipal = yield* Effect.flip(port.resolveCurrent(withoutPrincipal(profileRequest)));
          expect('code' in noPrincipal && noPrincipal.code).toBe('purchasing_context_unavailable');
        }).pipe(Effect.provideContext(services)),
      ),
    ),
  );
});
