import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
/**
 * E29 D2 (change 2): a signed-in holder's purchase-purpose context is issued on this owner's own sealed Market reference
 * of the same request (ADR-0036) and the Market owner is not called, because the customer's credential may not relay
 * onward. The reference is opened, never believed; the holder still has to be the operation's own Principal.
 */
import type { OperationalScope } from '@app/core-runtime';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { DateTime, Effect, Option } from 'effect';

import { expect, it } from 'effect-rstest';

import {
  issuePurchasePurposeContextCalls,
  runIssuePurchasePurposeContext,
} from '../../src/api/issue-purchase-purpose-context.read.ts';
import type { MarketSubjectRestrictionProfileObservation } from '../../src/api/market-subject-restrictions-current.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';
import {
  purchasingContextKey,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from '../../src/services/purchasing-context-reference.service.ts';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { subjectRestrictionsFixture } from '../support/subject-restrictions-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const otherMarketId = '50000000-0000-4000-8000-000000000002';
const holderPrincipalId = '77777777-7777-4777-8777-777777777777';
const workloadPrincipalId = '88888888-8888-4888-8888-888888888888';
const profileId = '99999999-9999-4999-8999-999999999999';
const counterpartyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyProfileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const sessionId = '70000000-0000-4000-8000-000000000001';
const digest = 'e'.repeat(64);
const setup = purchasingContextAt(NOW, 4);
const binding = { sellingLegalEntityId: legalEntityId, storefrontAppId: storefrontId, tenantId };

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
const guestClaim = {
  ...retailClaim,
  scope: {
    ...retailClaim.scope,
    holder: {
      continuity: {
        guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
        guestSessionRef: `ccc:guest-session:${sessionId}`,
      },
      kind: 'GUEST' as const,
    },
  },
} satisfies PurchasePurposeContextRequest;

const authorityWith = (market: PurchasePurposeMarketEligibility, principalId: string) =>
  purchasePurposeContextAuthority(
    {
      market,
      rights: {
        counterparty: () => Effect.succeed('ALLOWED'),
        guestSession: () =>
          Effect.succeed(
            Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: false }),
          ),
        retail: () => Effect.succeed('ALLOWED'),
      },
    },
    { legalEntityId, principalId, relayedShopCustomer: principalId === holderPrincipalId, storefrontId, tenantId },
  );

const marketFacts = (over: Partial<PurchasingContextFacts> = {}): PurchasingContextFacts => ({
  audience: 'MARKET',
  channel: 'B2C',
  currencyCode: 'CZK',
  expiresAt: NOW + 120_000,
  issuedAt: NOW - 1000,
  marketId,
  nonce: 'A'.repeat(22),
  principalId: workloadPrincipalId,
  ...over,
});
const sealed = (facts: PurchasingContextFacts, over: Partial<typeof binding> = {}) =>
  Effect.gen(function* sealMarket() {
    return yield* sealPurchasingContextReference(yield* purchasingContextKey, { ...binding, ...over }, facts);
  });

const issue = (
  claim: PurchasePurposeContextRequest,
  options: {
    readonly marketContextRef?: string;
    readonly pricing?: 'NOT_NEEDED' | 'REQUIRED' | undefined;
    readonly principalId?: string;
    readonly seen?: ResolveCommerceMarketRequest[];
    readonly state?: MarketSubjectRestrictionProfileObservation['state'];
  } = {},
) => {
  const { marketContextRef } = options;
  const principalId = options.principalId ?? holderPrincipalId;
  const scope: OperationalScope = {
    authMethod: 'session',
    correlationId: 'issue-market-reference',
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontId,
  };
  const standIn = makeExecutionStandIn(issuePurchasePurposeContextCalls, {
    answers: {
      resolveMarket: (request: ResolveCommerceMarketRequest) => {
        options.seen?.push(request);
        return Effect.succeed({
          _tag: 'Ok' as const,
          value: marketResolved({ sellingLegalEntityId: legalEntityId, tenantId }, marketId),
        });
      },
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      authorityWith: (market: PurchasePurposeMarketEligibility) => authorityWith(market, principalId),
      counterpartyProfile: () => Effect.succeed(Option.some(counterpartyProfileId)),
      subjectRestrictions: subjectRestrictionsFixture({ sellerId: legalEntityId, tenantId }, options.state ?? 'ACTIVE'),
      verifierAuthorityWith: (market: PurchasePurposeMarketEligibility) => authorityWith(market, principalId),
    }),
  });
  const priced = options.pricing === undefined ? claim : { ...claim, pricing: options.pricing };
  const request = marketContextRef === undefined ? priced : { ...priced, marketContextRef };
  return runIssuePurchasePurposeContext(request, {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision: 'composition-revision-1',
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: 'commerce.customer-context.api.issue-purchase-purpose-context',
      owningModuleKey: 'commerce.customer-context',
    },
    readKey: 'commerce.customer-context.api.issue-purchase-purpose-context',
    scope,
    transaction: standIn.transaction,
  });
};

it.effect(
  'issues a Retail and a Counterparty holder their context on the sealed Market reference, asking no Market',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* issued() {
          const seen: ResolveCommerceMarketRequest[] = [];
          const retail = yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts()), seen });
          expect(labelOf(retail.result)).toBe('PURCHASE_CONTEXT_ISSUED');
          const counterparty = yield* issue(counterpartyClaim, {
            marketContextRef: yield* sealed(marketFacts({ channel: 'B2B' })),
            seen,
          });
          expect(labelOf(counterparty.result)).toBe('PURCHASE_CONTEXT_ISSUED');
          expect(seen).toHaveLength(0);
          // Never valid longer than the Market reference it stands on.
          const validTo =
            'evidence' in retail.result
              ? DateTime.toEpochMillis(DateTime.makeUnsafe(retail.result.evidence.currentness.validTo))
              : 0;
          expect(validTo).toBe(NOW + 120_000);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('is unavailable, never issued, without a Market reference this owner sealed for this scope', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* unverifiable() {
        const unavailable = 'PURCHASE_CONTEXT_UNAVAILABLE:MARKET_UNVERIFIABLE';
        expect(labelOf((yield* issue(retailClaim)).result)).toBe(unavailable);
        expect(
          labelOf((yield* issue(retailClaim, { marketContextRef: 'ccc:storefront:not.a.reference' })).result),
        ).toBe(unavailable);
        // Another Storefront, company or Tenant sealed it: it does not open here.
        for (const other of [
          { storefrontAppId: '40000000-0000-4000-8000-000000000009' },
          { sellingLegalEntityId: '22222222-2222-4222-8222-222222222229' },
          { tenantId: '11111111-1111-4111-8111-111111111119' },
        ]) {
          expect(
            labelOf((yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts(), other) })).result),
          ).toBe(unavailable);
        }
        // Expired, and of an audience that is not the Market part.
        expect(
          labelOf(
            (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts({ expiresAt: NOW })) })).result,
          ),
        ).toBe(unavailable);
        // The storefront's display-only B2C reference is a `GUEST` one without a Guest session: it is the Market part.
        expect(
          labelOf(
            (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts({ audience: 'GUEST' })) })).result,
          ),
        ).not.toBe(unavailable);
        for (const audience of ['RETAIL', 'COUNTERPARTY'] as const) {
          expect(
            labelOf((yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts({ audience })) })).result),
          ).toBe(unavailable);
        }
        // A Guest's own context (it names a Guest session) is never the Market part of a signed-in customer's.
        expect(
          labelOf(
            (yield* issue(retailClaim, {
              marketContextRef: yield* sealed(marketFacts({ audience: 'GUEST', guestSessionId: sessionId })),
            })).result,
          ),
        ).toBe(unavailable);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses a claim for another Market or Channel than the reference states, and an excluded profile', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* refused() {
        const notEligible = 'PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE';
        expect(
          labelOf(
            (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts({ marketId: otherMarketId })) }))
              .result,
          ),
        ).toBe(notEligible);
        expect(
          labelOf(
            (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts({ channel: 'B2B' })) })).result,
          ),
        ).toBe(notEligible);
        expect(
          labelOf(
            (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts()), state: 'SUSPENDED' })).result,
          ),
        ).toBe(notEligible);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('still refuses a workload that names a person as the holder, with or without a reference', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* workload() {
        const reference = yield* sealed(marketFacts());
        for (const withReference of [true, false]) {
          const options = withReference
            ? { marketContextRef: reference, principalId: workloadPrincipalId }
            : { principalId: workloadPrincipalId };
          const outcome = yield* issue(retailClaim, options);
          expect(labelOf(outcome.result)).toBe('PURCHASE_CONTEXT_MISMATCH:ACTOR_MISMATCH');
        }
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('still asks the Market owner for a Guest and needs no reference there', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* guest() {
        const seen: ResolveCommerceMarketRequest[] = [];
        const outcome = yield* issue(guestClaim, { principalId: workloadPrincipalId, seen });
        expect(labelOf(outcome.result)).toBe('PURCHASE_CONTEXT_ISSUED');
        expect(seen.map(({ subject }) => subject?.kind)).toStrictEqual(['GUEST']);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'refuses a Market reference whose Pricing support was not validated unless the claim needs no pricing (#2002)',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* unvalidated() {
          const unavailable = 'PURCHASE_CONTEXT_UNAVAILABLE:MARKET_UNVERIFIABLE';
          const marked = yield* sealed(marketFacts({ supportUnvalidated: '1' }));
          // Priced, stated or not: no context is issued on it, for either holder.
          for (const pricing of [undefined, 'REQUIRED' as const]) {
            expect(labelOf((yield* issue(retailClaim, { marketContextRef: marked, pricing })).result)).toBe(
              unavailable,
            );
            expect(
              labelOf(
                (yield* issue(counterpartyClaim, {
                  marketContextRef: yield* sealed(marketFacts({ channel: 'B2B', supportUnvalidated: '1' })),
                  pricing,
                })).result,
              ),
            ).toBe(unavailable);
          }
          // A candidate that prices nothing states it, and is issued as before.
          expect(labelOf((yield* issue(retailClaim, { marketContextRef: marked, pricing: 'NOT_NEEDED' })).result)).toBe(
            'PURCHASE_CONTEXT_ISSUED',
          );
          // A validated reference does not need the statement.
          expect(
            labelOf(
              (yield* issue(retailClaim, { marketContextRef: yield* sealed(marketFacts()), pricing: 'NOT_NEEDED' }))
                .result,
            ),
          ).toBe('PURCHASE_CONTEXT_ISSUED');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);
