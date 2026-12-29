import { executeCurrentCartWithAuthorization } from '@app/commerce-cart-contracts/current-cart/client';
import {
  CartChangeCandidateMaterialSchema,
  CartCurrentReadRequestSchema,
  encodeCartChangeCandidateMaterial,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { PortalAccessSubjectsView } from '@app/commerce-customer-context-contracts/portal-access-subjects';
import type { PortalCounterpartySubjectsView } from '@app/commerce-customer-context-contracts/portal-counterparty-subjects';
import { executeIssueGuestSessionWithAuthorization } from '@app/commerce-customer-context-contracts/issue-guest-session/client';
import { executeIssuePurchasePurposeContextWithAuthorization } from '@app/commerce-customer-context-contracts/issue-purchase-purpose-context/client';
import type { PurchasePurposeContextIssued } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { IssuePurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/issue-purchase-purpose-context';
import {
  portalAccessSubjectsClient,
  portalCounterpartySubjectsClient,
} from '@app/commerce-customer-context-contracts/retail-customer/client';
import type {
  CustomerPurchasingContextView,
  StorefrontPurchasingContextView,
} from '@app/commerce-customer-context-contracts/purchasing-context';
import { executeCustomerPurchasingContextViewWithAuthorization } from '@app/commerce-customer-context-contracts/purchasing-context/client';
import type {
  StorefrontChannelRequestContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontProblem, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontGuestContinuity } from '@app/commerce-storefront-api-contracts/carts';
import { computeCanonicalValueHash, sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { mapOwnerChangeFailure, mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import { retailOwnerRequest } from './retail-owner.ts';
import { askStorefrontPurchasingContext, issuedPriceContext } from './purchasing-context.ts';
import type { IssuedPriceContext } from './product-price.ts';

/*
 * The application operations of the Cart routes (ADR-0041, ADR-0037 amendment of 19 December 2026). One request composes
 * the holder (a signed-in customer's Principal and Purchasing Subject, or a Guest's continuity), the purchase-purpose
 * context Customer Context issues for exactly the candidate, and the current Cart; the Cart owner then decides. Nothing
 * here decides a business rule: an owner that cannot answer refuses the request, and nothing is ever made up.
 */

const CUSTOMER_CONTEXT = 'commerce-customer-context';
const CART = 'commerce-cart';
const CANDIDATE_VERSION = 'cart-change-candidate.v1';
const GUEST_EVIDENCE_PREFIX = 'ccc:guest-evidence:';
const GUEST_SESSION_PREFIX = 'ccc:guest-session:';
const DIGEST_BUDGET = '2 seconds';

/** A Cart holder as the owners state it; the Cart and Customer Context decode the same shape. */
export type CartHolderClaim =
  | {
      readonly continuity: { readonly guestEvidenceRef: string; readonly guestSessionRef: string };
      readonly kind: 'GUEST';
    }
  | {
      readonly kind: 'PRINCIPAL';
      readonly principalId: string;
      readonly purchasingSubject:
        | { readonly counterpartyResourceId: string; readonly kind: 'COUNTERPARTY' }
        | { readonly kind: 'RETAIL_PROFILE'; readonly profileResourceId: string };
    };

/** The Cart Scope of one request, before an owner decoded it. Every field is a claim the owners verify. */
export interface CartScopeClaim {
  readonly channelId: 'B2B' | 'B2C';
  readonly holder: CartHolderClaim;
  readonly marketId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontId: string;
  readonly tenantId: string;
}

type CallerChannel = StorefrontChannelRequestContext;

/** A fresh credential of the caller for one owner: the customer's own, or the storefront workload's for a visitor. */
export const callerDelegation = (channel: CallerChannel, audience: string) =>
  channel.customer === undefined ? channel.delegate(audience) : channel.customer.delegate(audience);

const ownerOptions = ({
  apiBaseUrl,
  compositionRevision,
}: {
  readonly apiBaseUrl: URL;
  readonly compositionRevision: string;
}) => ({ baseUrl: apiBaseUrl, compositionRevision });

const sha256Hex = Effect.fn('CartComposition.digest')(function* digestOf(text: string) {
  const bytes = new Uint8Array(new TextEncoder().encode(text));
  const digest = yield* sha256Bytes(globalThis.crypto, bytes, DIGEST_BUDGET);
  return Hex.encode(digest);
});

/** The Guest evidence reference Customer Context derives from a session reference; the owner verifies it again. */
export const guestEvidenceRefOf = (guestSessionRef: string): string =>
  `${GUEST_EVIDENCE_PREFIX}${guestSessionRef.slice(GUEST_SESSION_PREFIX.length)}`;

/** A visitor's reference of a session it presented, never trusted until Customer Context verifies it. */
export const presentedGuestHolder = (guestSessionRef: string): CartHolderClaim => ({
  continuity: { guestEvidenceRef: guestEvidenceRefOf(guestSessionRef), guestSessionRef },
  kind: 'GUEST',
});

/**
 * What names the Guest session of a repeat: the Idempotency-Key together with the whole intent it was sent with (the
 * Storefront, the Market and the change). Every visitor of one Storefront speaks as the same workload, so the key alone
 * would hand a second visitor who sends the same key the session of the first; with the intent bound, only the very
 * same request, with the same unguessable key, finds it again, and a request with another change starts a session of its
 * own. The key itself is the visitor's secret, which the edge never stores or logs.
 */
export interface GuestIntent {
  readonly change: unknown;
  readonly marketId: string;
}

export const guestSessionKey = (
  channel: Pick<CallerChannel, 'storefrontAppId' | 'tenantId'>,
  idempotencyKey: string,
  intent: GuestIntent,
) =>
  `cart-guest-${computeCanonicalValueHash({
    change: intent.change,
    idempotencyKey,
    marketId: intent.marketId,
    storefrontId: channel.storefrontAppId,
    tenantId: channel.tenantId,
    version: 'cart-guest-session.v1',
  })}`;

const guestSessionUnavailable = (retryable: boolean): StorefrontProblemCause => ({
  code: 'ACTION_SERVICE_UNAVAILABLE',
  retryable,
  status: 503,
});

/**
 * The Cart has not been asked. A commit or an invocation ID here belongs only to the session, not to the Cart.
 * A lost answer can be repeated with the derived key; do not advise a repeat when the owner requires resolution.
 */
const guestSessionFailure = <Failure>(failure: Failure): StorefrontProblemCause => {
  const cause = mapOwnerChangeFailure(failure);
  if (cause.code === 'ACTION_ALREADY_COMMITTED' || cause.code === 'INTERNAL_ERROR') {
    return guestSessionUnavailable(false);
  }
  return cause.code === 'ACTION_COMMIT_UNCONFIRMED' ? guestSessionUnavailable(cause.invocationId === undefined) : cause;
};

/**
 * The Guest continuity of a change: Customer Context's existing issue-guest-session Action verifies a presented Guest
 * session or, when it is no longer Current, issues a new one; the first addition needs no earlier call.
 */
export const issueGuestContinuity = Effect.fn('CartComposition.issueGuest')(function* issueGuest(
  channel: CallerChannel & { readonly change: NonNullable<CallerChannel['change']> },
  intent: GuestIntent,
) {
  const delegation = yield* channel.delegate(CUSTOMER_CONTEXT);
  const presented = channel.guestSessionRef;
  const idempotencyKey = guestSessionKey(channel, channel.change.idempotencyKey, intent);
  const session = yield* callStorefrontOwner(
    channel,
    executeIssueGuestSessionWithAuthorization(
      presented === undefined ? {} : { presentedGuestSessionRef: presented },
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { ...ownerOptions(delegation), idempotencyKey },
    ),
    guestSessionFailure,
  );
  // The Action is run, never proposed: a proposal answer is no session, so the request is not served on it.
  if (!('guestSessionRef' in session)) {
    return yield* channel.refuse(guestSessionUnavailable(false));
  }
  return {
    continuity: {
      continuity: session.continuity,
      expiresAt: DateTime.isDateTime(session.expiresAt) ? DateTime.formatIso(session.expiresAt) : session.expiresAt,
      guestSessionRef: session.guestSessionRef,
    } satisfies StorefrontGuestContinuity,
    holder: presentedGuestHolder(session.guestSessionRef),
  };
});

/**
 * The subject of the person this request is for. One active subject is the person's own and needs no choice; a person
 * who holds several names one with `subject`, and without it nothing is chosen for them (SELECTION_REQUIRED); a subject
 * they do not hold, or none at all, is no access.
 */
const chooseSubject = <Subject>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  active: readonly Subject[],
  idOf: (subject: Subject) => string,
  selection: string | undefined,
): Effect.Effect<Subject, StorefrontProblem> => {
  if (selection !== undefined) {
    return Option.match(Option.fromNullishOr(active.find((subject) => idOf(subject) === selection)), {
      onNone: () => channel.refuse({ code: 'PROFILE_ACCESS_DENIED' }),
      onSome: Effect.succeed,
    });
  }
  const [only] = active;
  if (only !== undefined && active.length === 1) {
    return Effect.succeed(only);
  }
  return active.length === 0
    ? channel.refuse({ code: 'PROFILE_ACCESS_DENIED' })
    : channel.refuse({ code: 'SELECTION_REQUIRED', parameter: 'subject' });
};

interface SubjectChoice {
  readonly claim: Extract<CartHolderClaim, { readonly kind: 'PRINCIPAL' }>['purchasingSubject'];
  readonly view: Parameters<typeof executeCustomerPurchasingContextViewWithAuthorization>[0]['subject'];
}

const retailSubject = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  view: PortalAccessSubjectsView,
  selection: string | undefined,
): Effect.Effect<SubjectChoice, StorefrontProblem> =>
  Match.value(view).pipe(
    Match.tag('SUBJECTS_AVAILABLE', ({ retailProfiles }): Effect.Effect<SubjectChoice, StorefrontProblem> => {
      const active = retailProfiles.filter(({ state }) => state === 'ACTIVE');
      return chooseSubject(channel, active, ({ profileRef }) => profileRef.resourceId, selection).pipe(
        Effect.map(({ profileRef }) => ({
          claim: { kind: 'RETAIL_PROFILE', profileResourceId: profileRef.resourceId },
          view: { kind: 'RETAIL', profileId: profileRef.resourceId },
        })),
      );
    }),
    Match.tag('SUBJECTS_RECONCILIATION_REQUIRED', () => channel.refuse({ code: 'PROFILE_RECONCILIATION_REQUIRED' })),
    Match.exhaustive,
  );

const counterpartySubject = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  view: PortalCounterpartySubjectsView,
  selection: string | undefined,
): Effect.Effect<SubjectChoice, StorefrontProblem> =>
  Match.value(view).pipe(
    Match.tag(
      'COUNTERPARTY_SUBJECTS_AVAILABLE',
      ({ counterparties }): Effect.Effect<SubjectChoice, StorefrontProblem> => {
        const active = counterparties.filter(({ state }) => state === undefined || state === 'ACTIVE');
        return chooseSubject(channel, active, ({ counterpartyRef }) => counterpartyRef.resourceId, selection).pipe(
          Effect.map(({ counterpartyRef }) => ({
            claim: { counterpartyResourceId: counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
            view: { counterpartyId: counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
          })),
        );
      },
    ),
    Match.tag('COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED', () =>
      channel.refuse({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    ),
    Match.exhaustive,
  );

/**
 * Why Customer Context issued no context for the Market the caller named: Pricing not stating its currencies is an outage
 * the caller may repeat; every other answer means the Market cannot be selected.
 */
const refuseMarketContext = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  view: Pick<CustomerPurchasingContextView | StorefrontPurchasingContextView, 'outcome'>,
) =>
  channel.refuse({
    code:
      view.outcome === 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE'
        ? 'CUSTOMER_DATA_UNAVAILABLE'
        : 'MARKET_UNAVAILABLE_FOR_SELECTION',
  });

/**
 * The signed-in customer's holder: the one active Retail profile or Counterparty the person may use, and the Principal
 * Customer Context states for it. A person with several, or none, is refused: no choice is made for them.
 */
const customerHolder = Effect.fn('CartComposition.customerHolder')(function* resolveCustomerHolder(
  channel: StorefrontCustomerChannelContext,
  marketId: string,
  selection: string | undefined,
  pricing: 'NOT_NEEDED' | undefined,
) {
  const { guestSessionRef: _ignored, ...withoutGuest } = channel;
  const market = yield* callStorefrontOwner(channel, askStorefrontPurchasingContext(withoutGuest, marketId, pricing));
  if (market.outcome !== 'ISSUED') {
    return yield* refuseMarketContext(channel, market);
  }
  const owner = yield* retailOwnerRequest(channel);
  const subject =
    channel.channel === 'B2B'
      ? yield* counterpartySubject(
          channel,
          yield* callCustomerOwner(
            channel,
            portalCounterpartySubjectsClient(owner).pipe(
              Effect.flatMap((client) => client.portalCounterpartySubjects.execute({ payload: {} })),
            ),
          ),
          selection,
        )
      : yield* retailSubject(
          channel,
          yield* callCustomerOwner(
            channel,
            portalAccessSubjectsClient(owner).pipe(
              Effect.flatMap((client) => client.portalAccessSubjects.execute({ payload: {} })),
            ),
          ),
          selection,
        );
  const delegation = yield* channel.customer.delegate(CUSTOMER_CONTEXT);
  const context = yield* callCustomerOwner(
    channel,
    executeCustomerPurchasingContextViewWithAuthorization(
      { marketContextRef: market.marketContextRef, subject: subject.view },
      delegation.authorization,
      channel.correlationId,
      ownerOptions(delegation),
    ),
  );
  if (context.outcome === 'PROFILE_NOT_AVAILABLE') {
    return yield* channel.refuse({ code: 'PROFILE_ACCESS_DENIED' });
  }
  if (context.outcome === 'PROFILE_RECONCILIATION_REQUIRED') {
    return yield* channel.refuse({ code: 'PROFILE_RECONCILIATION_REQUIRED' });
  }
  if (context.outcome !== 'ISSUED' || context.purchasingContext.actor.kind !== 'PRINCIPAL') {
    return yield* channel.refuse({ code: 'MARKET_UNAVAILABLE_FOR_SELECTION' });
  }
  return {
    /** Customer Context's display context of the person: the facts Pricing is asked with, never an authority of its own. */
    display: context satisfies IssuedPriceContext,
    /** Customer Context's own sealed Market of this request: the signed-in context is issued on it, without asking Market. */
    holder: {
      kind: 'PRINCIPAL',
      principalId: context.purchasingContext.actor.principalId,
      purchasingSubject: subject.claim,
    } satisfies CartHolderClaim,
    marketContextRef: market.marketContextRef,
    /** Stated for the removal of a Cart line alone: the sealed Market was issued without asking Pricing (#2002). */
    pricing,
  };
});

/**
 * Who holds the Cart of this request. A presented customer session is already proven by the edge and never falls
 * through to a Guest. A visitor's read with no Guest session holds nothing; a visitor's change issues or verifies its
 * Guest continuity here, inside the one request.
 */
export const resolveHolder = Effect.fn('CartComposition.holder')(function* resolveCartHolder(
  channel: CallerChannel,
  request: {
    readonly marketId: string;
    /** `NOT_NEEDED` for the removal of a Cart line alone: nothing is priced on a signed-in holder's context. */
    readonly pricing?: 'NOT_NEEDED' | undefined;
    readonly subject?: string | undefined;
  },
  mode: 'READ' | 'WRITE',
  intent: GuestIntent,
) {
  const { marketId } = request;
  if (channel.customer !== undefined) {
    return {
      ...(yield* customerHolder(
        { ...channel, customer: channel.customer },
        marketId,
        request.subject,
        request.pricing,
      )),
      kind: 'HOLDER' as const,
    };
  }
  if (channel.channel !== 'B2C') {
    return yield* channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
  }
  if (mode === 'READ') {
    return channel.guestSessionRef === undefined
      ? ({ kind: 'NO_HOLDER' } as const)
      : ({ holder: presentedGuestHolder(channel.guestSessionRef), kind: 'HOLDER' } as const);
  }
  const { change } = channel;
  if (change === undefined) {
    return yield* channel.refuse({ code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' });
  }
  const issued = yield* issueGuestContinuity({ ...channel, change }, intent);
  return { guest: issued.continuity, holder: issued.holder, kind: 'HOLDER' as const };
});

export const scopeOf = (channel: CallerChannel, marketId: string, holder: CartHolderClaim): CartScopeClaim => ({
  channelId: channel.channel,
  holder,
  marketId,
  sellingLegalEntityId: channel.sellingLegalEntityId,
  storefrontId: channel.storefrontAppId,
  tenantId: channel.tenantId,
});

/** What the context is issued for: the read, or one change, each bound to the exact candidate by its digest. */
export interface CandidateClaim {
  readonly base: unknown;
  readonly change: unknown;
  /** The sealed Market of a signed-in holder's request (ADR-0036); a Guest's context asks Market itself. */
  readonly marketContextRef?: string | undefined;
  readonly operation: 'PREPARE' | 'READ';
  /** `NOT_NEEDED` where the sealed Market was issued without Pricing (the removal of a Cart line, #2002). */
  readonly pricing?: 'NOT_NEEDED' | undefined;
  readonly scope: CartScopeClaim;
}

/** A context that could not be had: a Guest session that is no longer Current is told apart from every other refusal. */
export const ContextRefusalSchema = Schema.Literals(['GUEST_CONTINUITY_NOT_CURRENT', 'REFUSED', 'UNAVAILABLE']);
export type ContextRefusal = typeof ContextRefusalSchema.Type;

export type ContextOutcome =
  | { readonly contextRef: string; readonly kind: 'ISSUED' }
  | { readonly kind: 'REFUSED'; readonly reason: ContextRefusal };

const contextOutcome = (issued: PurchasePurposeContextIssued): ContextOutcome =>
  Match.value(issued).pipe(
    Match.tag('PURCHASE_CONTEXT_ISSUED', ({ contextRef }): ContextOutcome => ({ contextRef, kind: 'ISSUED' })),
    Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', ({ reason }): ContextOutcome => ({
      kind: 'REFUSED',
      reason: reason === 'GUEST_CONTINUITY_NOT_CURRENT' ? 'GUEST_CONTINUITY_NOT_CURRENT' : 'REFUSED',
    })),
    Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', (): ContextOutcome => ({ kind: 'REFUSED', reason: 'UNAVAILABLE' })),
    Match.orElse((): ContextOutcome => ({ kind: 'REFUSED', reason: 'REFUSED' })),
  );

/**
 * The context Customer Context issues for a candidate whose digest the caller already holds: one change of a Cart, or
 * one side of a transfer. The same call serves both, so the issue is made in the credential of the channel it is given.
 */
export const issueContextForDigest = Effect.fn('CartComposition.issueContextForDigest')(function* issueForDigest(
  channel: CallerChannel,
  candidate: {
    readonly candidateDigest: string;
    readonly marketContextRef?: string | undefined;
    readonly operation: 'PREPARE' | 'READ';
    readonly pricing?: 'NOT_NEEDED' | undefined;
    readonly scope: CartScopeClaim;
  },
) {
  const claim = {
    candidateDigest: candidate.candidateDigest,
    operation: candidate.operation,
    purpose: 'PURCHASE',
    scope: candidate.scope,
  };
  const stated = candidate.pricing === undefined ? claim : { ...claim, pricing: candidate.pricing };
  const request = yield* Schema.decodeUnknownEffect(IssuePurchasePurposeContextRequestSchema)(
    candidate.marketContextRef === undefined ? stated : { ...stated, marketContextRef: candidate.marketContextRef },
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
  const delegation = yield* callerDelegation(channel, CUSTOMER_CONTEXT);
  const issued = yield* callStorefrontOwner(
    channel,
    executeIssuePurchasePurposeContextWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  return contextOutcome(issued);
});

/** The digest of the canonical text of one candidate: what Customer Context binds a purchase-purpose context to. */
export const purchaseCandidateDigestOf = Effect.fn('CartComposition.candidateDigest')(function* digestOfCandidate(
  channel: CallerChannel,
  candidate: CandidateClaim,
) {
  const text = yield* Schema.decodeUnknownEffect(CartChangeCandidateMaterialSchema)({
    base: candidate.base,
    change: candidate.change,
    operation: candidate.operation,
    scope: candidate.scope,
    version: CANDIDATE_VERSION,
  }).pipe(
    Effect.flatMap(encodeCartChangeCandidateMaterial),
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
  return yield* sha256Hex(text).pipe(
    Effect.catchTag('PlatformError', () => channel.refuse({ code: 'AUTHORIZATION_UNAVAILABLE' })),
  );
});

/**
 * Customer Context's purchase-purpose context for exactly this candidate: the claim states the holder and the digest of
 * the canonical candidate text, and the owner verifies every fact of it from its own records. The Cart verifies it again.
 */
export const issuePurchaseContext = Effect.fn('CartComposition.issueContext')(function* issueContext(
  channel: CallerChannel,
  candidate: CandidateClaim,
) {
  const candidateDigest = yield* purchaseCandidateDigestOf(channel, candidate);
  return yield* issueContextForDigest(channel, {
    candidateDigest,
    marketContextRef: candidate.marketContextRef,
    operation: candidate.operation,
    pricing: candidate.pricing,
    scope: candidate.scope,
  });
});

export const NO_OPEN_CART = { kind: 'NO_OPEN_CART' } as const;

/**
 * Customer Context's display context of the holder, which the Pricing decision of a candidate is made with: the
 * signed-in customer's own, or the Guest's by its session. It is a fact of the person, never a context of the candidate.
 */
export const displayContextOf = Effect.fn('CartComposition.displayContext')(function* displayContext(
  channel: CallerChannel,
  resolved: { readonly display?: IssuedPriceContext | undefined; readonly guestSessionRef?: string | undefined },
  marketId: string,
) {
  if (resolved.display !== undefined) {
    return resolved.display;
  }
  const { guestSessionRef: _presented, ...withoutGuest } = channel;
  const view = yield* callStorefrontOwner(
    channel,
    askStorefrontPurchasingContext(
      resolved.guestSessionRef === undefined
        ? withoutGuest
        : { ...withoutGuest, guestSessionRef: resolved.guestSessionRef },
      marketId,
    ),
    mapOwnerReadFailure,
  );
  const issued = issuedPriceContext(view);
  return Option.isSome(issued) ? issued.value : yield* refuseMarketContext(channel, view);
});

/** What a Cart read answered, or why the caller was given no context for it. */
export type CartReadOutcome =
  | { readonly contextRef: string; readonly kind: 'READ'; readonly view: CartCurrentRead }
  | { readonly kind: 'REFUSED'; readonly reason: ContextRefusal };

/** The Cart's governed read under a context and, when the owners' evidence was verified, the receipt that carries it. */
export const readCartUnder = Effect.fn('CartComposition.readCartUnder')(function* readUnder(
  channel: CallerChannel,
  input: {
    /** The revision the READ candidate was judged on; absent for the first read, which learns it. */
    readonly base?: unknown;
    readonly candidateReceipt?: string | undefined;
    readonly contextRef: string;
    readonly scope: CartScopeClaim;
  },
) {
  const stated = { contextRef: input.contextRef, scope: input.scope };
  const withReceipt =
    input.candidateReceipt === undefined ? stated : { ...stated, candidateReceipt: input.candidateReceipt };
  const asked = input.base === undefined ? withReceipt : { ...withReceipt, base: input.base };
  const request = yield* Schema.decodeUnknownEffect(CartCurrentReadRequestSchema)(asked).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })),
  );
  const delegation = yield* callerDelegation(channel, CART);
  return yield* callStorefrontOwner(
    channel,
    executeCurrentCartWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
});

/**
 * The owner-side fact a change is based on: no open Cart, or the exact revision read now. A revision the caller named
 * in `If-Match` must be that revision, so a change never applies to a state the caller did not see.
 */
export const baseOf = (view: CartCurrentRead) =>
  view.state === 'OPEN_CART'
    ? ({ cartRef: view.cartRef, kind: 'OPEN_CART', revision: view.revision } as const)
    : NO_OPEN_CART;
