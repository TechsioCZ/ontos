import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, Duration, Effect, Layer, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { PurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextIssued,
  PurchasePurposeContextRequest,
  PurchasePurposeOperation,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { guestEvidenceRefOf, guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import type { GuestSessionRecord } from '../../src/persistence/guest-session-persistence.ts';
import {
  PURCHASE_PURPOSE_CONTEXT_LIFETIME,
  PURCHASE_PURPOSE_CONTEXT_WINDOW,
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
  retailAnswer,
  unavailablePurchasePurposeMarketEligibility,
} from '../../src/services/purchase-purpose-context.service.ts';
import type {
  PurchasePurposeMarketEligibility,
  PurchasePurposeRights,
  PurchasePurposeRightsAnswer,
  PurchasePurposeTrustedScope,
} from '../../src/services/purchase-purpose-context.service.ts';
import {
  purchasingContextKey,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const NOW = 1_800_000_000_000;
const TENANT = '20000000-0000-4000-8000-000000000001';
const SELLER = '30000000-0000-4000-8000-000000000001';
const STOREFRONT = '40000000-0000-4000-8000-000000000001';
const OTHER_STOREFRONT = '40000000-0000-4000-8000-000000000002';
const MARKET = '50000000-0000-4000-8000-000000000001';
const OTHER_MARKET = '50000000-0000-4000-8000-000000000002';
const BUYER = '60000000-0000-4000-8000-000000000001';
const OTHER_BUYER = '60000000-0000-4000-8000-000000000002';
const SESSION_ID = '70000000-0000-4000-8000-000000000001';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => 7)),
  }),
);
const platform = Layer.mergeAll(config, nodeCryptoLayer);
const setup = Layer.build(platform);

const trusted = (overrides: Partial<PurchasePurposeTrustedScope> = {}): PurchasePurposeTrustedScope => ({
  legalEntityId: SELLER,
  principalId: BUYER,
  relayedShopCustomer: false,
  storefrontId: STOREFRONT,
  tenantId: TENANT,
  ...overrides,
});

const unavailable = () => Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }));

/** The reference or the evidence of an issued context; an empty reference for any refusal. */
const refOf = (outcome: PurchasePurposeContextIssued): string => ('contextRef' in outcome ? outcome.contextRef : '');
const evidenceOf = (outcome: PurchasePurposeContextIssued) => ('evidence' in outcome ? outcome.evidence : undefined);

/** Mutable owner facts, read afresh by every call, as the owner's persistence is. */
const makeRights = () => {
  const facts = {
    counterparty: new Map<string, PurchasePurposeRightsAnswer>(),
    failing: false,
    guestSession: Option.some<GuestSessionRecord>({
      expiresAt: NOW + 3_600_000,
      issuedAt: NOW - 1000,
      revision: 3,
      revoked: false,
    }),
    retail: new Map<string, PurchasePurposeRightsAnswer>(),
    retailCalls: 0,
  };
  const rights: PurchasePurposeRights = {
    counterparty: ({ counterpartyId, permission, principalId }) =>
      facts.failing
        ? unavailable()
        : Effect.succeed(
            facts.counterparty.get(`${principalId}|${counterpartyId}|${permission}`) ?? 'PERMISSION_NOT_HELD',
          ),
    guestSession: () => (facts.failing ? unavailable() : Effect.succeed(facts.guestSession)),
    retail: ({ permission, principalId, profileId }) => {
      facts.retailCalls += 1;
      return facts.failing
        ? unavailable()
        : Effect.succeed(facts.retail.get(`${principalId}|${profileId}|${permission}`) ?? 'PERMISSION_NOT_HELD');
    },
  };
  return { facts, rights };
};

const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };

const retailRequest = (overrides: Partial<PurchasePurposeContextRequest> = {}): PurchasePurposeContextRequest => ({
  candidateDigest: DIGEST,
  operation: 'PREPARE',
  purpose: 'PURCHASE',
  scope: {
    channelId: 'B2C',
    holder: {
      kind: 'PRINCIPAL',
      principalId: BUYER,
      purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
    },
    marketId: MARKET,
    sellingLegalEntityId: SELLER,
    storefrontId: STOREFRONT,
    tenantId: TENANT,
  },
  ...overrides,
});
const counterpartyRequest = (operation: PurchasePurposeOperation = 'PREPARE'): PurchasePurposeContextRequest => ({
  ...retailRequest({ operation }),
  scope: {
    ...retailRequest().scope,
    channelId: 'B2B',
    holder: {
      kind: 'PRINCIPAL',
      principalId: BUYER,
      purchasingSubject: { counterpartyResourceId: 'company-1', kind: 'COUNTERPARTY' },
    },
  },
});
const guestRequest = (): PurchasePurposeContextRequest => ({
  ...retailRequest(),
  scope: {
    ...retailRequest().scope,
    holder: {
      continuity: { guestEvidenceRef: guestEvidenceRefOf(SESSION_ID), guestSessionRef: guestSessionRefOf(SESSION_ID) },
      kind: 'GUEST',
    },
  },
});

const grantRetail = (facts: ReturnType<typeof makeRights>['facts'], permission: string) =>
  facts.retail.set(`${BUYER}|profile-1|${permission}`, 'ALLOWED');

const authorityOf = (
  rights: PurchasePurposeRights,
  scope = trusted(),
  market: PurchasePurposeMarketEligibility = eligible,
) => purchasePurposeContextAuthority({ market, rights }, scope);

const tag = (outcome: { readonly _tag: string }) => outcome._tag;
const code = (outcome: { readonly _tag: string }) =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;

describe('purchase-purpose Commerce Purchasing Context (#1930)', () => {
  it.effect(
    'issues for a Retail Customer with the prepare permission and verifies it again for the same candidate',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* retailRoundTrip() {
            yield* TestClock.setTime(NOW);
            const { facts, rights } = makeRights();
            grantRetail(facts, 'retail.cart.prepare');
            const authority = authorityOf(rights);
            const issued = yield* authority.issue(retailRequest());
            expect(tag(issued)).toBe('PURCHASE_CONTEXT_ISSUED');
            const issuedRef = refOf(issued);
            expect(issuedRef).not.toBe('');
            expect(issuedRef.startsWith('ccc:purchase:')).toBe(true);
            expect(evidenceOf(issued)?.subjectAuthority).toStrictEqual({
              kind: 'PROFILE',
              permission: 'retail.cart.prepare',
              principalId: BUYER,
              subjectResourceId: 'profile-1',
            });
            const verified = yield* authority.verify({ contextRef: issuedRef, request: retailRequest() });
            expect(tag(verified)).toBe('PURCHASE_CONTEXT_VERIFIED');
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect(
    'asks for the permission of the operation: a read right never prepares and a prepare right never reads',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* independentPermissions() {
            yield* TestClock.setTime(NOW);
            const { facts, rights } = makeRights();
            grantRetail(facts, 'retail.cart.read');
            const authority = authorityOf(rights);
            expect(tag(yield* authority.issue(retailRequest({ operation: 'PREPARE' })))).toBe(
              'PURCHASE_CONTEXT_NOT_AUTHORIZED',
            );
            expect(tag(yield* authority.issue(retailRequest({ operation: 'READ' })))).toBe('PURCHASE_CONTEXT_ISSUED');
            facts.retail.clear();
            grantRetail(facts, 'retail.cart.prepare');
            expect(tag(yield* authority.issue(retailRequest({ operation: 'READ' })))).toBe(
              'PURCHASE_CONTEXT_NOT_AUTHORIZED',
            );
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect('ends with the revoked right: the issued context no longer verifies, and a retry does not revive it', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* revoked() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          grantRetail(facts, 'retail.cart.prepare');
          const authority = authorityOf(rights);
          const issued = yield* authority.issue(retailRequest());
          const issuedRef = refOf(issued);
          expect(issuedRef).not.toBe('');
          facts.retail.clear();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            expect(code(yield* authority.verify({ contextRef: issuedRef, request: retailRequest() }))).toBe(
              'PURCHASE_CONTEXT_NOT_AUTHORIZED:PERMISSION_NOT_HELD',
            );
          }
          facts.retail.set(`${BUYER}|profile-1|retail.cart.prepare`, 'PROFILE_NOT_CURRENT');
          expect(code(yield* authority.verify({ contextRef: issuedRef, request: retailRequest() }))).toBe(
            'PURCHASE_CONTEXT_NOT_AUTHORIZED:PROFILE_NOT_CURRENT',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect(
    'verifies a Counterparty Buyer from counterparty.purchase.prepare and counterparty.cart.read separately',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* counterparty() {
            yield* TestClock.setTime(NOW);
            const { facts, rights } = makeRights();
            facts.counterparty.set(`${BUYER}|company-1|counterparty.purchase.prepare`, 'ALLOWED');
            const authority = authorityOf(rights);
            expect(tag(yield* authority.issue(counterpartyRequest('PREPARE')))).toBe('PURCHASE_CONTEXT_ISSUED');
            expect(tag(yield* authority.issue(counterpartyRequest('READ')))).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED');
            facts.counterparty.set(`${BUYER}|company-1|counterparty.cart.read`, 'ALLOWED');
            expect(tag(yield* authority.issue(counterpartyRequest('READ')))).toBe('PURCHASE_CONTEXT_ISSUED');
            // A Retail holder in the B2B channel, or a Counterparty holder in B2C, is another scope, not a fallback.
            const crossed = {
              ...counterpartyRequest(),
              scope: { ...counterpartyRequest().scope, channelId: 'B2C' as const },
            };
            expect(code(yield* authority.issue(crossed))).toBe('PURCHASE_CONTEXT_MISMATCH:SCOPE_MISMATCH');
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect('holds a Guest only while that Guest session is Current, and invents no Principal for it', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* guest() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          const authority = authorityOf(rights);
          const issued = yield* authority.issue(guestRequest());
          const issuedRef = refOf(issued);
          expect(issuedRef).not.toBe('');
          expect(evidenceOf(issued)?.subjectAuthority).toStrictEqual({
            guestSessionRef: guestSessionRefOf(SESSION_ID),
            kind: 'GUEST',
            revision: 3,
          });
          expect(issuedRef).not.toContain(BUYER);
          expect(tag(yield* authority.verify({ contextRef: issuedRef, request: guestRequest() }))).toBe(
            'PURCHASE_CONTEXT_VERIFIED',
          );
          facts.guestSession = Option.some({ ...Option.getOrThrow(facts.guestSession), revoked: true });
          expect(code(yield* authority.verify({ contextRef: issuedRef, request: guestRequest() }))).toBe(
            'PURCHASE_CONTEXT_NOT_AUTHORIZED:GUEST_CONTINUITY_NOT_CURRENT',
          );
          facts.guestSession = Option.none();
          expect(tag(yield* authority.issue(guestRequest()))).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED');
          // Evidence that names another visitor's session is not this Guest's continuity.
          const foreign = {
            ...guestRequest(),
            scope: {
              ...guestRequest().scope,
              holder: {
                continuity: {
                  guestEvidenceRef: guestEvidenceRefOf('70000000-0000-4000-8000-000000000002'),
                  guestSessionRef: guestSessionRefOf(SESSION_ID),
                },
                kind: 'GUEST' as const,
              },
            },
          };
          expect(code(yield* authority.issue(foreign))).toBe('PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('refuses an actor, candidate, operation, Market or Storefront other than the one it was issued for', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* confusion() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          grantRetail(facts, 'retail.cart.prepare');
          grantRetail(facts, 'retail.cart.read');
          const authority = authorityOf(rights);
          const issued = yield* authority.issue(retailRequest());
          const issuedRef = refOf(issued);
          expect(issuedRef).not.toBe('');
          const verify = (request: PurchasePurposeContextRequest, from = authority) =>
            from.verify({ contextRef: issuedRef, request });
          expect(code(yield* verify(retailRequest({ candidateDigest: OTHER_DIGEST })))).toBe(
            'PURCHASE_CONTEXT_MISMATCH:CANDIDATE_MISMATCH',
          );
          expect(code(yield* verify(retailRequest({ operation: 'READ' })))).toBe(
            'PURCHASE_CONTEXT_MISMATCH:OPERATION_MISMATCH',
          );
          const otherMarket = retailRequest();
          expect(code(yield* verify({ ...otherMarket, scope: { ...otherMarket.scope, marketId: OTHER_MARKET } }))).toBe(
            'PURCHASE_CONTEXT_MISMATCH:SCOPE_MISMATCH',
          );
          // Another customer relayed into the same operation: the holder and the verified Principal must agree.
          expect(code(yield* verify(retailRequest(), authorityOf(rights, trusted({ principalId: OTHER_BUYER }))))).toBe(
            'PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH',
          );
          const otherProfile = retailRequest();
          expect(
            code(
              yield* verify({
                ...otherProfile,
                scope: {
                  ...otherProfile.scope,
                  holder: {
                    kind: 'PRINCIPAL',
                    principalId: BUYER,
                    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-2' },
                  },
                },
              }),
            ),
          ).toBe('PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH');
          // The same text presented under another Storefront opens nothing, even for a request that states that Storefront.
          const elsewhere = authorityOf(rights, trusted({ storefrontId: OTHER_STOREFRONT }));
          expect(
            code(
              yield* verify(
                { ...otherMarket, scope: { ...otherMarket.scope, storefrontId: OTHER_STOREFRONT } },
                elsewhere,
              ),
            ),
          ).toBe('PURCHASE_CONTEXT_MISMATCH:NOT_A_PURCHASE_CONTEXT');
          // And a request that states another Tenant, seller or Storefront than the governed operation is refused outright.
          expect(
            code(yield* verify({ ...otherMarket, scope: { ...otherMarket.scope, storefrontId: OTHER_STOREFRONT } })),
          ).toBe('PURCHASE_CONTEXT_MISMATCH:SCOPE_MISMATCH');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('opens neither a display reference, a forged or altered reference, nor an expired one', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* forged() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          grantRetail(facts, 'retail.cart.prepare');
          const authority = authorityOf(rights);
          const issued = yield* authority.issue(retailRequest());
          const issuedRef = refOf(issued);
          expect(issuedRef).not.toBe('');
          const notAContext = 'PURCHASE_CONTEXT_MISMATCH:NOT_A_PURCHASE_CONTEXT';
          // A display context sealed for this very Storefront (ADR-0036) is not a purchase context.
          const display = yield* sealPurchasingContextReference(
            yield* purchasingContextKey,
            { sellingLegalEntityId: SELLER, storefrontAppId: STOREFRONT, tenantId: TENANT },
            {
              audience: 'GUEST',
              channel: 'B2C',
              currencyCode: 'CZK',
              expiresAt: NOW + 1000,
              issuedAt: NOW,
              marketId: MARKET,
              nonce: 'a'.repeat(22),
              principalId: BUYER,
            },
          );
          for (const contextRef of [
            display,
            'ccc:purchase:',
            'ccc:purchase:not.a.real.reference.at.all.really',
            issuedRef.replace('.PREPARE.', '.READ.'),
            `${issuedRef.slice(0, -2)}AA`,
          ]) {
            expect(code(yield* authority.verify({ contextRef, request: retailRequest() }))).toBe(notAContext);
          }
          yield* TestClock.adjust(Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_LIFETIME) + 1);
          expect(code(yield* authority.verify({ contextRef: issuedRef, request: retailRequest() }))).toBe(
            'PURCHASE_CONTEXT_NOT_AUTHORIZED:CONTEXT_EXPIRED',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect(
    'distinguishes a Market that is not eligible, a Market nobody can verify, and an owner that cannot answer',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* distinctions() {
            yield* TestClock.setTime(NOW);
            const { facts, rights } = makeRights();
            grantRetail(facts, 'retail.cart.prepare');
            expect(
              code(
                yield* authorityOf(rights, trusted(), { verify: () => Effect.succeed('NOT_ELIGIBLE') }).issue(
                  retailRequest(),
                ),
              ),
            ).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE');
            // Production has no Market adapter yet: nothing is issued on an unverified Market.
            expect(
              code(
                yield* authorityOf(rights, trusted(), unavailablePurchasePurposeMarketEligibility).issue(
                  retailRequest(),
                ),
              ),
            ).toBe('PURCHASE_CONTEXT_UNAVAILABLE:MARKET_UNVERIFIABLE');
            facts.failing = true;
            expect(code(yield* authorityOf(rights).issue(retailRequest()))).toBe(
              'PURCHASE_CONTEXT_UNAVAILABLE:OWNER_UNAVAILABLE',
            );
          }).pipe(Effect.provideContext(services)),
        ),
      ),
  );

  it.effect('issues nothing without the deployment key', () =>
    Effect.flatMap(
      Layer.build(Layer.mergeAll(ConfigProvider.layer(ConfigProvider.fromUnknown({})), nodeCryptoLayer)),
      (cryptoServices) =>
        Effect.gen(function* noKey() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          grantRetail(facts, 'retail.cart.prepare');
          expect(code(yield* authorityOf(rights).issue(retailRequest()))).toBe(
            'PURCHASE_CONTEXT_UNAVAILABLE:KEY_UNAVAILABLE',
          );
        }).pipe(Effect.provideContext(cryptoServices)),
    ),
  );

  it.effect(
    'states the same reference for the same holder and candidate within its window, and another outside it',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* repeatable() {
            const { facts, rights } = makeRights();
            grantRetail(facts, 'retail.cart.prepare');
            const authority = authorityOf(rights);
            const windowMillis = Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_WINDOW);
            const windowStart = Math.floor(NOW / windowMillis) * windowMillis;
            const issueAt = (millis: number, request = retailRequest()) =>
              TestClock.setTime(millis).pipe(Effect.andThen(authority.issue(request)));
            // an honest repeat of one change is sent again later in the same window and must state the same content
            const first = yield* issueAt(windowStart + 1000);
            const repeated = yield* issueAt(windowStart + windowMillis - 1000);
            expect(refOf(first)).not.toBe('');
            expect(refOf(repeated)).toBe(refOf(first));
            expect(evidenceOf(repeated)?.currentness.validFrom).toBe(evidenceOf(first)?.currentness.validFrom);
            // another candidate, another operation and the next window are other references
            expect(
              refOf(yield* issueAt(windowStart + 1000, retailRequest({ candidateDigest: OTHER_DIGEST }))),
            ).not.toBe(refOf(first));
            expect(refOf(yield* issueAt(windowStart + windowMillis + 1000))).not.toBe(refOf(first));
            // the reference still ends with the lifetime, counted from the start of its window
            const ref = refOf(first);
            yield* TestClock.setTime(windowStart + Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_LIFETIME) - 1);
            expect(tag(yield* authority.verify({ contextRef: ref, request: retailRequest() }))).toBe(
              'PURCHASE_CONTEXT_VERIFIED',
            );
            yield* TestClock.setTime(windowStart + Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_LIFETIME));
            expect(tag(yield* authority.verify({ contextRef: ref, request: retailRequest() }))).toBe(
              'PURCHASE_CONTEXT_NOT_AUTHORIZED',
            );
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect('gives concurrent issues independent references that each verify for exactly their candidate', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* concurrent() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          grantRetail(facts, 'retail.cart.prepare');
          const authority = authorityOf(rights);
          const digests = Array.from({ length: 12 }, (_, index) => index.toString(16).padStart(64, '0'));
          const issued = yield* Effect.forEach(
            digests,
            (candidateDigest) => authority.issue(retailRequest({ candidateDigest })),
            { concurrency: 12 },
          );
          const refs = issued.map(refOf).filter((ref) => ref !== '');
          expect(new Set(refs).size).toBe(digests.length);
          for (const [index, contextRef] of refs.entries()) {
            const own = digests[index] ?? '';
            const next = digests[(index + 1) % digests.length] ?? '';
            expect(tag(yield* authority.verify({ contextRef, request: retailRequest({ candidateDigest: own }) }))).toBe(
              'PURCHASE_CONTEXT_VERIFIED',
            );
            expect(
              code(yield* authority.verify({ contextRef, request: retailRequest({ candidateDigest: next }) })),
            ).toBe('PURCHASE_CONTEXT_MISMATCH:CANDIDATE_MISMATCH');
          }
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('refuses a Guest holder for a relayed signed-in customer, whatever the Guest session says', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* relayedGuest() {
          yield* TestClock.setTime(NOW);
          const { rights } = makeRights();
          const authority = authorityOf(rights, trusted({ relayedShopCustomer: true }));
          expect(code(yield* authority.issue(guestRequest()))).toBe('PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH');
          // The Storefront's own workload may still hold the Guest.
          expect(tag(yield* authorityOf(rights).issue(guestRequest()))).toBe('PURCHASE_CONTEXT_ISSUED');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('keeps a free-text profile or Counterparty identifier from being read as another field', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* dotted() {
          yield* TestClock.setTime(NOW);
          const { facts, rights } = makeRights();
          const profileId = 'profile.1.x';
          facts.retail.set(`${BUYER}|${profileId}|retail.cart.prepare`, 'ALLOWED');
          const authority = authorityOf(rights);
          const base = retailRequest();
          const request = {
            ...base,
            scope: {
              ...base.scope,
              holder: {
                kind: 'PRINCIPAL',
                principalId: BUYER,
                purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileId },
              },
            },
          } satisfies PurchasePurposeContextRequest;
          const issuedRef = refOf(yield* authority.issue(request));
          expect(issuedRef).not.toBe('');
          expect(tag(yield* authority.verify({ contextRef: issuedRef, request }))).toBe('PURCHASE_CONTEXT_VERIFIED');
          expect(code(yield* authority.verify({ contextRef: issuedRef, request: retailRequest() }))).toBe(
            'PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it('refuses a malformed Guest session reference as an invalid request, which is not retryable', () => {
    const guest = guestRequest();
    const decode = (guestSessionRef: string, guestEvidenceRef = guestEvidenceRefOf(SESSION_ID)) =>
      Schema.decodeUnknownOption(PurchasePurposeContextRequestSchema)({
        ...guest,
        scope: { ...guest.scope, holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' } },
      });
    expect(Option.isSome(decode(guestSessionRefOf(SESSION_ID)))).toBe(true);
    expect(Option.isNone(decode('any string'))).toBe(true);
    expect(Option.isNone(decode(`${guestSessionRefOf(SESSION_ID)}.x`))).toBe(true);
    expect(Option.isNone(decode(guestSessionRefOf(SESSION_ID), 'ccc:guest-evidence:nope'))).toBe(true);
  });

  it('maps every Retail decision outcome to an answer, and an owner that cannot answer to none (#1930)', () => {
    expect(retailAnswer('ALLOWED')).toBe('ALLOWED');
    expect(retailAnswer('PERMISSION_DENIED')).toBe('PERMISSION_NOT_HELD');
    for (const notCurrent of ['BINDING_NOT_FOUND', 'BINDING_REVOKED', 'PROFILE_SCOPE_MISMATCH'] as const) {
      expect(retailAnswer(notCurrent)).toBe('PROFILE_NOT_CURRENT');
    }
    // An ambiguous Binding or unavailable authorization is an outage: no answer, never "not held".
    for (const outage of ['AUTHORIZATION_UNAVAILABLE', 'BINDING_AMBIGUOUS'] as const) {
      expect(retailAnswer(outage)).toBeUndefined();
    }
  });
});
