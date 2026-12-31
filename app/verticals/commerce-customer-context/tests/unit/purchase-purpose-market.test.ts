import type {
  ResolveCommerceMarketRequest,
  ResolveCommerceMarketResponse,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import type { MarketSubjectRestrictionProfileObservation } from '../../src/api/market-subject-restrictions-current.read.ts';
import { PurchasePurposeOwnerUnavailable } from '../../src/services/purchase-purpose-context.service.ts';
import { marketVerdictOf, purchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-market.ts';
import type {
  CounterpartyPurchasingProfileLookup,
  PurchasePurposeMarketCall,
  PurchasePurposeMarketClaim,
  PurchasePurposeSubjectRestrictionsLookup,
} from '../../src/services/purchase-purpose-market.ts';
import { subjectRestrictionsFixture } from '../support/subject-restrictions-fixture.ts';
import {
  marketRefusal,
  marketResolved,
  marketSelectionRequired,
  marketUnavailableResponse,
} from '../support/purchase-purpose-market-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '30000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const otherMarketId = '50000000-0000-4000-8000-000000000002';
const sessionId = '70000000-0000-4000-8000-000000000001';
const trusted = { legalEntityId: sellingLegalEntityId, storefrontId, tenantId };
const claim = {
  channelId: 'B2C' as const,
  holder: {
    continuity: {
      guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
      guestSessionRef: `ccc:guest-session:${sessionId}`,
    },
    kind: 'GUEST' as const,
  },
  marketId,
  sellingLegalEntityId,
  storefrontId,
  tenantId,
};

const owner = { sellingLegalEntityId, tenantId };
const resolved = (
  market: string,
  selectionSource: 'EXPLICIT' | 'SOLE_ELIGIBLE' = 'EXPLICIT',
  channel: 'B2B' | 'B2C' = 'B2C',
) => marketResolved(owner, market, selectionSource, channel);
const refusal = marketRefusal;
const unavailableResponse = marketUnavailableResponse;

const answer = (value: ResolveCommerceMarketResponse): CallOutcome<ResolveCommerceMarketResponse> => ({
  _tag: 'Ok',
  value,
});
const callOf =
  (
    outcome: CallOutcome<ResolveCommerceMarketResponse>,
    seen: ResolveCommerceMarketRequest[] = [],
  ): PurchasePurposeMarketCall =>
  (request) => {
    seen.push(request);
    return Effect.succeed(outcome);
  };

const verdictOf = (
  call: PurchasePurposeMarketCall,
  scope: PurchasePurposeMarketClaim = claim,
  counterpartyProfile?: CounterpartyPurchasingProfileLookup,
  subjectRestrictions?: PurchasePurposeSubjectRestrictionsLookup,
) =>
  purchasePurposeMarketEligibility(call, trusted, scope, counterpartyProfile, subjectRestrictions).pipe(
    Effect.flatMap((port) =>
      port
        .verify({
          channelId: scope.channelId,
          holder: scope.holder,
          marketId: scope.marketId,
          sellingLegalEntityId: scope.sellingLegalEntityId,
          storefrontId: scope.storefrontId,
          tenantId: scope.tenantId,
        })
        .pipe(Effect.catchTag('PurchasePurposeOwnerUnavailable', ({ reason }) => Effect.succeed(reason))),
    ),
  );

it('maps only an explicit resolution of exactly the claimed Market and seller to eligible', () => {
  expect(marketVerdictOf(resolved(marketId), claim)).toBe('ELIGIBLE');
  expect(marketVerdictOf(resolved(otherMarketId), claim)).toBe('NOT_ELIGIBLE');
  expect(marketVerdictOf(resolved(marketId, 'SOLE_ELIGIBLE'), claim)).toBe('NOT_ELIGIBLE');
  expect(marketVerdictOf(refusal('MARKET_NOT_ACTIVE'), claim)).toBe('NOT_ELIGIBLE');
  expect(marketVerdictOf(unavailableResponse, claim)).toBe('UNVERIFIABLE');
  expect(marketVerdictOf(refusal('MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT'), claim)).toBe('UNVERIFIABLE');
});

it.effect('asks the Market owner for an explicit selection of the claimed Market and seller only', () =>
  Effect.gen(function* explicitSelection() {
    const seen: ResolveCommerceMarketRequest[] = [];
    expect(yield* verdictOf(callOf(answer(resolved(marketId)), seen))).toBe('ELIGIBLE');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.explicitSelection?.marketRef.resourceId).toBe(marketId);
    expect(seen[0]?.explicitSelection?.sellingLegalEntityRef.resourceId).toBe(sellingLegalEntityId);
  }).pipe(withStandInDatabaseClock),
);

it.effect('never lets an owner that cannot answer pass as eligible', () =>
  Effect.gen(function* unverifiable() {
    expect(yield* verdictOf(callOf({ _tag: 'Unavailable', reason: 'down', retryable: true }))).toBe(
      'MARKET_UNVERIFIABLE',
    );
    expect(yield* verdictOf(callOf({ _tag: 'Forbidden', reason: 'not admitted' }))).toBe('MARKET_UNVERIFIABLE');
    expect(yield* verdictOf(callOf(answer(unavailableResponse)))).toBe('MARKET_UNVERIFIABLE');
  }).pipe(withStandInDatabaseClock),
);

it.effect('puts no claim outside the Tenant, company and Storefront of the operation to the Market owner', () =>
  Effect.gen(function* foreign() {
    const seen: ResolveCommerceMarketRequest[] = [];
    const other = { ...claim, storefrontId: '40000000-0000-4000-8000-000000000009' };
    expect(yield* verdictOf(callOf(answer(resolved(marketId)), seen), other)).toBe('NOT_ELIGIBLE');
    expect(seen).toHaveLength(0);
  }),
);

const principalId = '10000000-0000-4000-8000-000000000001';
const retailClaim: PurchasePurposeMarketClaim = {
  ...claim,
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'retail-profile-1' },
  },
};
const counterpartyClaim: PurchasePurposeMarketClaim = {
  ...claim,
  channelId: 'B2B',
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
  },
};

const restrictionsFor = (
  state: MarketSubjectRestrictionProfileObservation['state'],
  sellerId: string = sellingLegalEntityId,
) => subjectRestrictionsFixture({ sellerId, tenantId }, state);
const profileOf = () => Effect.succeed(Option.some('profile-1'));

it.effect(
  'puts only a Guest to the Market owner as its subject; a signed-in holder is decided by its own restrictions',
  () =>
    Effect.gen(function* subjects() {
      const seen: ResolveCommerceMarketRequest[] = [];
      const call = callOf(answer(resolved(marketId)), seen);
      yield* verdictOf(call, claim);
      expect(yield* verdictOf(call, retailClaim, undefined, restrictionsFor('ACTIVE'))).toBe('ELIGIBLE');
      expect(
        yield* verdictOf(
          callOf(answer(resolved(marketId, 'EXPLICIT', 'B2B')), seen),
          counterpartyClaim,
          profileOf,
          restrictionsFor('ACTIVE'),
        ),
      ).toBe('ELIGIBLE');
      expect(seen.map(({ subject }) => subject?.kind)).toStrictEqual(['GUEST', undefined, undefined]);
      expect(seen[0]?.subject).toMatchObject({ subjectRef: claim.holder.continuity.guestSessionRef });
    }).pipe(withStandInDatabaseClock),
);

it.effect(
  'decides a signed-in holder as the Market owner decided it with the subject: allowed, inactive, seller, Channel',
  () =>
    Effect.gen(function* equivalence() {
      const ok = callOf(answer(resolved(marketId)));
      // Allowed: an active profile of this seller in the claimed Channel.
      expect(yield* verdictOf(ok, retailClaim, undefined, restrictionsFor('ACTIVE'))).toBe('ELIGIBLE');
      // Inactive profile: the owner's decision is DENIED, which the Market owner refused for the subject.
      expect(yield* verdictOf(ok, retailClaim, undefined, restrictionsFor('SUSPENDED'))).toBe('NOT_ELIGIBLE');
      expect(yield* verdictOf(ok, retailClaim, undefined, restrictionsFor('ARCHIVED'))).toBe('NOT_ELIGIBLE');
      // A profile of another seller.
      expect(
        yield* verdictOf(ok, retailClaim, undefined, restrictionsFor('ACTIVE', '30000000-0000-4000-8000-0000000000ff')),
      ).toBe('NOT_ELIGIBLE');
      // A Retail profile is B2C only; a Counterparty is B2B only.
      expect(
        yield* verdictOf(
          callOf(answer(resolved(marketId, 'EXPLICIT', 'B2B'))),
          { ...retailClaim, channelId: 'B2B' },
          undefined,
          restrictionsFor('ACTIVE'),
        ),
      ).toBe('NOT_ELIGIBLE');
      expect(
        yield* verdictOf(ok, { ...counterpartyClaim, channelId: 'B2C' }, profileOf, restrictionsFor('ACTIVE')),
      ).toBe('NOT_ELIGIBLE');
      // The Market owner's own refusal and another wrong Market still stand, whatever the holder's restrictions say.
      expect(
        yield* verdictOf(callOf(answer(resolved(otherMarketId))), retailClaim, undefined, restrictionsFor('ACTIVE')),
      ).toBe('NOT_ELIGIBLE');
      expect(
        yield* verdictOf(
          callOf(answer(refusal('MARKET_NOT_ACTIVE'))),
          retailClaim,
          undefined,
          restrictionsFor('ACTIVE'),
        ),
      ).toBe('NOT_ELIGIBLE');
    }).pipe(withStandInDatabaseClock),
);

it.effect('never lets a signed-in holder pass without restrictions that could be read', () =>
  Effect.gen(function* unreadable() {
    const ok = callOf(answer(resolved(marketId)));
    expect(yield* verdictOf(ok, retailClaim)).toBe('MARKET_UNVERIFIABLE');
    expect(
      yield* verdictOf(ok, retailClaim, undefined, () =>
        Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
      ),
    ).toBe('MARKET_UNVERIFIABLE');
    expect(
      yield* verdictOf(ok, retailClaim, undefined, () =>
        Effect.succeed({ outcome: 'SUBJECT_RESTRICTIONS_UNAVAILABLE', reason: 'down', retryable: true } as const),
      ),
    ).toBe('MARKET_UNVERIFIABLE');
    // An unavailable Market owner is unavailable whatever the restrictions say.
    expect(
      yield* verdictOf(callOf(answer(unavailableResponse)), retailClaim, undefined, restrictionsFor('ACTIVE')),
    ).toBe('MARKET_UNVERIFIABLE');
  }).pipe(withStandInDatabaseClock),
);

it.effect('asks nothing and is unverifiable when the Counterparty profile of the holder cannot be named', () =>
  Effect.gen(function* noProfile() {
    const seen: ResolveCommerceMarketRequest[] = [];
    const call = callOf(answer(resolved(marketId)), seen);
    expect(yield* verdictOf(call, counterpartyClaim)).toBe('MARKET_UNVERIFIABLE');
    expect(yield* verdictOf(call, counterpartyClaim, () => Effect.succeed(Option.none()))).toBe('MARKET_UNVERIFIABLE');
    expect(
      yield* verdictOf(call, counterpartyClaim, () =>
        Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
      ),
    ).toBe('MARKET_UNVERIFIABLE');
    expect(seen).toHaveLength(0);
  }),
);

it.effect(
  'refuses a subject the Market owner does not allow, and passes a requested selection through as its own',
  () =>
    Effect.gen(function* refusals() {
      const notAllowed = answer(refusal('MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL'));
      expect(yield* verdictOf(callOf(notAllowed), retailClaim)).toBe('NOT_ELIGIBLE');
      expect(marketVerdictOf(marketSelectionRequired(owner, [marketId, otherMarketId]), claim)).toBe(
        'SELECTION_REQUIRED',
      );
      expect(yield* verdictOf(callOf(answer(marketSelectionRequired(owner, [marketId, otherMarketId]))))).toBe(
        'SELECTION_REQUIRED',
      );
    }).pipe(withStandInDatabaseClock),
);
