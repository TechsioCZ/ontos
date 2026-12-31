/**
 * The Market eligibility of a purchase-purpose context (#346, #1930), asked of the Market Catalog, which owns it.
 *
 * The context states the exact Commerce Market it was issued for, so the question is whether that one Market is the
 * eligible one for this seller, Storefront and Channel: the Market owner resolves it as an explicit selection and
 * says what it decides. A Market that is not the resolved one, a refusal of the owner and every outcome that is not a
 * resolution are `NOT_ELIGIBLE`; an owner that cannot answer is `MARKET_UNVERIFIABLE`. A missing, unverifiable or
 * ambiguous Market is never a wildcard: nothing here picks another seller or Market.
 *
 * The Market is a buyer-independent fact: a Guest is put to the Market owner as the subject it decides for, but a
 * signed-in holder is not (E29 D2). The Market owner would have to read the holder's restrictions back from this owner
 * as a relay of whoever asks, and a storefront-client relay is not admitted there. This owner states those restrictions
 * itself, in process, from the holder's own profile, and applies exactly the rule the Market owner applies with them
 * (an active profile, the claimed Channel, seller and Market).
 */
import { trustedNow } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { callAnswer } from '@app/core-runtime/sdk';
import type {
  ResolveCommerceMarketRequest,
  ResolveCommerceMarketResponse,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { ResolveCommerceMarketRequestSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { MarketRestrictionSubjectSchema } from '@app/customer-market-retirement-contracts/market-subject-restrictions-current';
import type {
  MarketRestrictionSubject,
  MarketSubjectRestrictionsCurrentResponse,
} from '@app/customer-market-retirement-contracts/market-subject-restrictions-current';
import type {
  PurchasePurposeHolder,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Option, Schema } from 'effect';

import { restrictionsAdmitMarket } from './market-subject-restrictions.service.ts';
import { openPurchasingContextReference, purchasingContextKey } from './purchasing-context-reference.service.ts';
import { PurchasePurposeOwnerUnavailable } from './purchase-purpose-context.service.ts';
import type {
  PurchasePurposeMarketEligibility,
  PurchasePurposeMarketVerdict,
} from './purchase-purpose-context.service.ts';

/** One call to the Market owner, as a Read of this module makes it (`context.call('resolveMarket', ...)`). */
export type PurchasePurposeMarketCall = (
  request: ResolveCommerceMarketRequest,
) => Effect.Effect<CallOutcome<ResolveCommerceMarketResponse>>;

/** The part of a claimed scope the Market owner decides on. */
export type PurchasePurposeMarketClaim = Pick<
  PurchasePurposeScope,
  'channelId' | 'holder' | 'marketId' | 'sellingLegalEntityId' | 'storefrontId' | 'tenantId'
>;

/**
 * The Purchasing Subject Profile id of a Counterparty held by a Principal, which the holder of a context does not
 * carry. `undefined` is "none held" and an unavailable owner fails; neither is ever replaced by another profile.
 */
export type CounterpartyPurchasingProfileLookup = (input: {
  readonly counterpartyResourceId: string;
  readonly principalId: string;
}) => Effect.Effect<Option.Option<string>, PurchasePurposeOwnerUnavailable>;

/**
 * The Current Purchasing Subject restrictions of the profile a holder holds, read from this owner's own records.
 * A failing read is an unverifiable Market, never an admitted one.
 */
export type PurchasePurposeSubjectRestrictionsLookup = (
  subject: MarketRestrictionSubject,
) => Effect.Effect<MarketSubjectRestrictionsCurrentResponse, PurchasePurposeOwnerUnavailable>;

/** The lookup of a service that offers none: no profile is ever named, so no Counterparty is decided for. */
export const noCounterpartyProfile: CounterpartyPurchasingProfileLookup = () => Effect.succeed(Option.none());

/** The lookup of a service that offers none: a signed-in holder's restrictions cannot be read, so no Market is eligible. */
export const noSubjectRestrictions: PurchasePurposeSubjectRestrictionsLookup = () =>
  Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' }));

/** The Market of a claim cannot be verified because the owner fact it needs could not be read. */
export const marketUnverifiableBecause = (cause: unknown): PurchasePurposeOwnerUnavailable =>
  Object.defineProperty(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' }), 'cause', {
    configurable: true,
    value: cause,
  });

/** A profile lookup that runs in an owner transaction of its own; a transaction that fails is an unverifiable Market. */
export const counterpartyProfileInTransaction =
  <Failure>(
    run: (
      lookup: Parameters<CounterpartyPurchasingProfileLookup>[0],
    ) => Effect.Effect<Option.Option<string>, PurchasePurposeOwnerUnavailable | Failure>,
  ): CounterpartyPurchasingProfileLookup =>
  (lookup) =>
    run(lookup).pipe(Effect.mapError(marketUnverifiableBecause));

/** A restrictions read that runs in an owner transaction of its own; a transaction that fails is an unverifiable Market. */
export const subjectRestrictionsInTransaction =
  <Failure>(
    run: (
      subject: MarketRestrictionSubject,
    ) => Effect.Effect<MarketSubjectRestrictionsCurrentResponse, PurchasePurposeOwnerUnavailable | Failure>,
  ): PurchasePurposeSubjectRestrictionsLookup =>
  (subject) =>
    run(subject).pipe(Effect.mapError(marketUnverifiableBecause));

/** The purchasing subject the Market owner decides for: the holder of the claimed context, never invented. */
const marketSubjectOf = Effect.fn('PurchasePurposeMarket.subject')(function* marketSubjectOf(
  holder: PurchasePurposeHolder,
  tenantId: string,
  counterpartyProfile: CounterpartyPurchasingProfileLookup | undefined,
) {
  if (holder.kind === 'GUEST') {
    return { kind: 'GUEST' as const, subjectRef: holder.continuity.guestSessionRef };
  }
  const { purchasingSubject } = holder;
  if (purchasingSubject.kind === 'RETAIL_PROFILE') {
    return {
      kind: 'RETAIL_PROFILE' as const,
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: purchasingSubject.profileResourceId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    };
  }
  const profileId =
    counterpartyProfile === undefined
      ? Option.none<string>()
      : yield* counterpartyProfile({
          counterpartyResourceId: purchasingSubject.counterpartyResourceId,
          principalId: holder.principalId,
        });
  return Option.isNone(profileId)
    ? undefined
    : {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: purchasingSubject.counterpartyResourceId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        kind: 'COUNTERPARTY' as const,
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId.value,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
          tenantId,
        },
      };
});

/** The Tenant, company and Storefront the governed operation itself establishes. */
export interface PurchasePurposeMarketTrust {
  readonly legalEntityId: string;
  readonly storefrontId: string;
  readonly tenantId: string;
}

const answered = (verdict: PurchasePurposeMarketVerdict): PurchasePurposeMarketEligibility => ({
  verify: () => Effect.succeed(verdict),
});

const unverifiable: PurchasePurposeMarketEligibility = {
  verify: () => Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
};

/** What the Market owner's answer to an explicit selection means for exactly the Market and seller of the claim. */
export const marketVerdictOf = (
  response: ResolveCommerceMarketResponse,
  claim: PurchasePurposeMarketClaim,
): PurchasePurposeMarketVerdict | 'UNVERIFIABLE' => {
  if (response.outcome === 'MARKET_RESOLVED') {
    const { channel, marketRef, sellingLegalEntityRef } = response.selectedTuple;
    return response.selectionSource === 'EXPLICIT' &&
      channel === claim.channelId &&
      marketRef.resourceId === claim.marketId &&
      sellingLegalEntityRef.resourceId === claim.sellingLegalEntityId
      ? 'ELIGIBLE'
      : 'NOT_ELIGIBLE';
  }
  // The owner could not decide: neither eligible nor refused.
  if (
    response.outcome === 'MARKET_ELIGIBILITY_UNAVAILABLE' ||
    response.outcome === 'MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT'
  ) {
    return 'UNVERIFIABLE';
  }
  // The owner asks for a selection instead of taking the claimed Market: its own outcome, not a refusal of the subject.
  if (response.outcome === 'MARKET_SELECTION_REQUIRED') {
    return 'SELECTION_REQUIRED';
  }
  // MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL and every other known refusal: the claimed Market is not the decided one.
  return 'NOT_ELIGIBLE';
};

type PurchasePurposeMarketSubject = NonNullable<Effect.Success<ReturnType<typeof marketSubjectOf>>>;

/**
 * What the signed-in holder's own restrictions say about the claimed Market, Channel and seller: the rule the Market owner
 * applies for a subject, applied here from the holder's profile. Nothing that cannot be read admits the Market.
 */
const holderRestrictionsVerdict = Effect.fn('PurchasePurposeMarket.holderRestrictions')(
  function* holderRestrictionsVerdict(
    claim: PurchasePurposeMarketClaim,
    subject: PurchasePurposeMarketSubject,
    subjectRestrictions: PurchasePurposeSubjectRestrictionsLookup | undefined,
  ) {
    const restrictionSubject = yield* Schema.decodeUnknownEffect(MarketRestrictionSubjectSchema)(subject).pipe(
      Effect.option,
    );
    if (subjectRestrictions === undefined || Option.isNone(restrictionSubject)) {
      return 'UNVERIFIABLE' as const;
    }
    const restrictions = yield* subjectRestrictions(restrictionSubject.value).pipe(
      Effect.catchTag('PurchasePurposeOwnerUnavailable', () => Effect.undefined),
    );
    if (restrictions === undefined || restrictions.outcome !== 'SUBJECT_RESTRICTIONS_CURRENT') {
      return 'UNVERIFIABLE' as const;
    }
    return restrictionsAdmitMarket(restrictions, {
      channel: claim.channelId,
      legalEntityId: claim.sellingLegalEntityId,
      marketId: claim.marketId,
    })
      ? ('ELIGIBLE' as const)
      : ('NOT_ELIGIBLE' as const);
  },
);

/**
 * The port of one claim, answered before any transaction opens (no call runs while one is open). A claim outside the
 * Tenant, company and Storefront of the operation is never put to the Market owner: the authority refuses it first.
 */
export const purchasePurposeMarketEligibility = Effect.fn('PurchasePurposeMarket.eligibility')(
  function* purchasePurposeMarketEligibility(
    call: PurchasePurposeMarketCall,
    trusted: PurchasePurposeMarketTrust,
    claim: PurchasePurposeMarketClaim,
    counterpartyProfile?: CounterpartyPurchasingProfileLookup,
    subjectRestrictions?: PurchasePurposeSubjectRestrictionsLookup,
  ) {
    if (
      claim.tenantId !== trusted.tenantId ||
      claim.sellingLegalEntityId !== trusted.legalEntityId ||
      claim.storefrontId !== trusted.storefrontId
    ) {
      return answered('NOT_ELIGIBLE');
    }
    const sellingLegalEntityRef = {
      moduleId: 'core.identity',
      resourceId: claim.sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId: claim.tenantId,
    };
    // The holder is the purchasing subject the owner decides for. One that cannot be named is never decided for.
    const subject = yield* marketSubjectOf(claim.holder, claim.tenantId, counterpartyProfile).pipe(
      Effect.catchTag('PurchasePurposeOwnerUnavailable', () => Effect.undefined),
    );
    if (subject === undefined) {
      return unverifiable;
    }
    const marketQuestion = {
      channel: claim.channelId,
      effectiveAt: DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(marketUnverifiableBecause))),
      explicitSelection: {
        marketRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: claim.marketId,
          resourceType: 'commerce.market-catalog.market',
          tenantId: claim.tenantId,
        },
        sellingLegalEntityRef,
      },
      sellingLegalEntityRestriction: sellingLegalEntityRef,
      storefrontRef: { appId: claim.storefrontId, tenantId: claim.tenantId },
    };
    // Only a Guest is a subject of the Market owner; a signed-in holder's restrictions are applied below.
    const request = yield* Schema.decodeUnknownEffect(ResolveCommerceMarketRequestSchema)(
      claim.holder.kind === 'GUEST' ? { ...marketQuestion, subject } : marketQuestion,
    ).pipe(Effect.option);
    if (Option.isNone(request)) {
      return unverifiable;
    }
    const response = callAnswer(yield* call(request.value));
    if (Option.isNone(response)) {
      return unverifiable;
    }
    const verdict = marketVerdictOf(response.value, claim);
    if (verdict !== 'ELIGIBLE' || claim.holder.kind === 'GUEST') {
      return verdict === 'UNVERIFIABLE' ? unverifiable : answered(verdict);
    }
    // The Market is eligible for anyone; whether it is for this holder is for the holder's own restrictions to say.
    const decided = yield* holderRestrictionsVerdict(claim, subject, subjectRestrictions);
    return decided === 'UNVERIFIABLE' ? unverifiable : answered(decided);
  },
);

/**
 * The Market eligibility of a SIGNED-IN holder's claim when the Market was already decided in the same request: this
 * owner's own sealed Market reference (ADR-0036) states the Market, Channel and company the Storefront resolved, so the
 * Market owner is not asked again (E29 D2). The reference must be one this owner sealed for exactly this Tenant, company
 * and Storefront, of the `MARKET` audience (or the storefront's display-only `GUEST` one, which carries no Guest session), for the claimed Market and Channel, and not yet expired; anything else is an
 * unverifiable Market, never an eligible one. The holder's own restrictions then decide, as for a Market owner's answer,
 * and the context issued on it is valid no longer than the reference.
 */
export const purchasePurposeMarketEligibilityFromReference = Effect.fn('PurchasePurposeMarket.fromReference')(
  function* purchasePurposeMarketEligibilityFromReference(
    trusted: PurchasePurposeMarketTrust,
    claim: PurchasePurposeMarketClaim,
    marketContextRef: string | undefined,
    counterpartyProfile?: CounterpartyPurchasingProfileLookup,
    subjectRestrictions?: PurchasePurposeSubjectRestrictionsLookup,
    pricing: 'NOT_NEEDED' | 'REQUIRED' = 'REQUIRED',
  ) {
    if (
      claim.tenantId !== trusted.tenantId ||
      claim.sellingLegalEntityId !== trusted.legalEntityId ||
      claim.storefrontId !== trusted.storefrontId
    ) {
      return answered('NOT_ELIGIBLE');
    }
    if (marketContextRef === undefined) {
      return unverifiable;
    }
    const key = yield* purchasingContextKey.pipe(Effect.option);
    if (Option.isNone(key)) {
      return unverifiable;
    }
    const source = yield* openPurchasingContextReference(
      key.value,
      {
        sellingLegalEntityId: trusted.legalEntityId,
        storefrontAppId: trusted.storefrontId,
        tenantId: trusted.tenantId,
      },
      marketContextRef,
    );
    const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.mapError(marketUnverifiableBecause)));
    // The storefront seals its B2C reference for the `GUEST` audience (the display context Pricing prices), as the customer's
    // own display context accepts it; only the display-only one (no Guest session) is a Market fact, never a Guest's own.
    const isMarketPart =
      Option.isSome(source) &&
      (source.value.audience === 'MARKET' ||
        (source.value.audience === 'GUEST' && source.value.guestSessionId === undefined));
    if (Option.isNone(source) || !isMarketPart || now >= source.value.expiresAt) {
      return unverifiable;
    }
    // A reference issued without asking Pricing (#2002) serves only a candidate that states it prices nothing.
    if (source.value.supportUnvalidated === '1' && pricing !== 'NOT_NEEDED') {
      return unverifiable;
    }
    // The reference states one Market and Channel; a claim for another is not the one the Storefront decided.
    if (source.value.marketId !== claim.marketId || source.value.channel !== claim.channelId) {
      return answered('NOT_ELIGIBLE');
    }
    const subject = yield* marketSubjectOf(claim.holder, claim.tenantId, counterpartyProfile).pipe(
      Effect.catchTag('PurchasePurposeOwnerUnavailable', () => Effect.undefined),
    );
    if (subject === undefined) {
      return unverifiable;
    }
    const decided = yield* holderRestrictionsVerdict(claim, subject, subjectRestrictions);
    return decided === 'UNVERIFIABLE'
      ? unverifiable
      : { notAfter: source.value.expiresAt, verify: () => Effect.succeed(decided) };
  },
);
