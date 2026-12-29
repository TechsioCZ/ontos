import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { executeVerifyPurchaseCandidateWithAuthorization } from '@app/commerce-cart-contracts/verify-purchase-candidate/client';
import {
  VerifyChangeCandidateRequestSchema,
  VerifyTransferCandidateRequestSchema,
} from '@app/commerce-cart-contracts/verify-purchase-candidate';
import { newOccurrenceIdsOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Predicate, Redacted, Schema } from 'effect';

import { candidateChoices, describeCandidate } from './cart-candidate.ts';
import type { PurchasePurposePreviousTerms } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import type { CandidateOccurrence, HeldOccurrence } from './cart-candidate.ts';
import { NO_OPEN_CART, issuePurchaseContext, readCartUnder } from './cart-composition.ts';
import type { ContextOutcome, CartReadOutcome, CartScopeClaim } from './cart-composition.ts';
import { collectCandidateEvidence } from './cart-evidence.ts';
import type { CollectedEvidence } from './cart-evidence.ts';
import { callStorefrontOwner } from './channel-gateway.ts';
import { mapOwnerReadFailure } from './owner-outcome-mapping.ts';
import { ownerOptions } from './product-price-tax.ts';
import type { IssuedPriceContext } from './product-price.ts';

/*
 * The owner verification of one Cart candidate (ADR-0041, AD-1 step 3). The Cart cannot act as the signed-in customer
 * towards the owners, so after every owner issued its evidence the edge asks the Cart, as the storefront workload of the
 * request and also on a signed-in route, to verify it. The Cart answers a sealed receipt only it can open, which the
 * customer's own Action then carries; nothing the edge could state in its place is ever taken on trust.
 */

type Channel = StorefrontChannelRequestContext;

const CART_AUDIENCE = 'commerce-cart';

export type CandidateRefusal =
  /** The Cart is no longer at the revision the candidate was based on. */
  | { readonly kind: 'CONFLICT' }
  /** An owner knows the candidate is not met, or could not give the evidence. */
  | {
      readonly kind: 'REFUSED';
      readonly owner: string;
      /** The reason class Customer Context's Quantity Resolution gave, when its rejection is what the Cart refused. */
      readonly quantityRefusal?: string | undefined;
      readonly reason: 'CHOICES_NOT_ADMITTED' | 'INELIGIBLE' | 'REFUSED' | 'UNAVAILABLE';
      /** The class of an owner's known refusal the answer states (a held Voucher whose discount basis is not held). */
      readonly refusal?: 'VOUCHER_BASIS_MISSING' | undefined;
    };

export type CandidateReceipt =
  | { readonly candidateReceipt: string; readonly kind: 'RECEIPT' }
  | (CandidateRefusal & { readonly step: 'CART' | 'EVIDENCE' });

export interface CandidateInput {
  readonly base: unknown;
  readonly change: unknown;
  /** The Checkout submission of the held candidate (E33 #2151): Availability decides that use, not a Cart preparation. */
  readonly checkoutChoices?: CheckoutChoices | 'SAVED' | undefined;
  readonly checkoutSubmission?: boolean | undefined;
  readonly choices: CartChoices | undefined;
  readonly contextRef: string;
  /** The holder's display context: absent only for a change that asks no owner (a removal), which does not wait for it. */
  readonly display: IssuedPriceContext | undefined;
  readonly held: readonly HeldOccurrence[];
  /** The terms the customer last confirmed, as the Cart's own read states them. */
  readonly heldTerms?: PurchasePurposePreviousTerms | undefined;
  readonly operation: 'PREPARE' | 'READ';
  /**
   * The Cart's own record says this very change was already sent (#1973): the Cart is not asked to judge it against the
   * Cart as it is now, no owner is asked, and the receipt that answers can only authorize the replay of the recorded reply.
   */
  readonly replay?: boolean | undefined;
  readonly scope: CartScopeClaim;
}

/** What the Cart asks of no owner: a removal needs only the authority, so there is no evidence to collect. */
const needsNoOwner = (change: { readonly kind: string }) => change.kind === 'REMOVE';

const NO_OCCURRENCES: readonly CandidateOccurrence[] = [];

/**
 * The whole sequence for one candidate: the owners' first hops in order, then the Cart's verification. Any step that
 * cannot answer stops the rest and is the answer; a candidate whose evidence the Cart did not verify has no receipt.
 */
export const receiptForCandidate = Effect.fn('CartVerification.receipt')(function* receiptFor(
  channel: Channel,
  input: CandidateInput,
) {
  const { candidateDigest, complete, projection } = yield* describeCandidate(
    { base: input.base, change: input.change, operation: input.operation, scope: input.scope },
    input.held,
  ).pipe(
    Effect.catchTags({
      PlatformError: () => channel.refuse({ code: 'AUTHORIZATION_UNAVAILABLE' }),
      SchemaError: () => channel.refuse({ code: 'INTERNAL_ERROR' }),
    }),
  );
  const replaying = input.replay === true;
  if (projection.kind === 'UNKNOWN_OCCURRENCE' && !replaying) {
    return { kind: 'CONFLICT', step: 'CART' } as const satisfies CandidateReceipt;
  }
  const claim = { candidateDigest, operation: input.operation, purpose: 'PURCHASE', scope: input.scope } as const;
  const projected = projection.kind === 'PROJECTED' ? projection.occurrences : NO_OCCURRENCES;
  const occurrences = replaying || needsNoOwner(complete.change) ? NO_OCCURRENCES : projected;
  const noEvidence: CollectedEvidence = { ownerEvidence: {}, stated: [] };
  const { display } = input;
  const collected = (shown: IssuedPriceContext) =>
    collectCandidateEvidence(channel, {
      checkoutSubmission: input.checkoutSubmission,
      choices: candidateChoices(input.choices, complete.change, projected),
      claim,
      contextRef: input.contextRef,
      display: shown,
      heldTerms: input.heldTerms,
      occurrences,
      scope: input.scope,
    }).pipe(Effect.catchTag('EvidenceStopped', (stopped) => Effect.succeed(stopped)));
  // Evidence is asked of owners with the display context of the holder: a candidate that asks owners has one.
  const evidenceAsked = display === undefined ? channel.refuse({ code: 'INTERNAL_ERROR' }) : collected(display);
  const evidence = occurrences.length === 0 ? noEvidence : yield* evidenceAsked;
  if (Predicate.isTagged(evidence, 'EvidenceStopped')) {
    return {
      kind: 'REFUSED',
      owner: evidence.owner,
      reason: evidence.reason,
      refusal: evidence.refusal,
      step: 'EVIDENCE',
    } as const satisfies CandidateReceipt;
  }
  const asked = {
    base: complete.base,
    change: complete.change,
    contextRef: input.contextRef,
    operation: complete.operation,
    ownerEvidence: evidence.ownerEvidence,
    scope: complete.scope,
  };
  const candidate = input.checkoutChoices === undefined ? asked : { ...asked, checkoutChoices: input.checkoutChoices };
  const request = yield* Schema.decodeUnknownEffect(VerifyChangeCandidateRequestSchema)(
    replaying ? { ...candidate, replay: true } : candidate,
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
  // The storefront workload of the request, also for a signed-in customer: the Cart's own Action then runs as the customer.
  const delegation = yield* channel.delegate(CART_AUDIENCE);
  const answer = yield* callStorefrontOwner(
    channel,
    executeVerifyPurchaseCandidateWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'VERIFIED') {
    return { candidateReceipt: answer.candidateReceipt, kind: 'RECEIPT' } as const satisfies CandidateReceipt;
  }
  if (answer.status === 'CONFLICT') {
    return { kind: 'CONFLICT', step: 'CART' } as const satisfies CandidateReceipt;
  }
  if (answer.status === 'RESOLVED') {
    // Only a repeat's line resolution answers this; no change or transfer asks for it.
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  return {
    kind: 'REFUSED',
    owner: answer.owner,
    quantityRefusal: answer.owner === 'QUANTITY_RESOLUTION' ? evidence.quantityRefusal : undefined,
    reason: answer.status === 'REJECTED' ? 'REFUSED' : 'UNAVAILABLE',
    step: 'CART',
  } as const satisfies CandidateReceipt;
});

/**
 * The caller's own Cart of its scope, as the first read that learns the revision: the READ context for a candidate that
 * states no open Cart, the Cart's verification of that context alone (no owner is asked and the read is fenced by no
 * state), and the Cart read that carries its receipt. The Cart cannot verify a context as the signed-in customer, so
 * this read too is opened only by the receipt the Cart sealed as the storefront workload of the request.
 */
export const readCurrentCart = Effect.fn('CartVerification.readCurrent')(function* readCart(
  channel: Channel,
  scope: CartScopeClaim,
  marketContextRef?: string,
  pricing?: 'NOT_NEEDED',
) {
  const context: ContextOutcome = yield* issuePurchaseContext(channel, {
    base: NO_OPEN_CART,
    change: { kind: 'READ' },
    marketContextRef,
    operation: 'READ',
    pricing,
    scope,
  });
  if (context.kind === 'REFUSED') {
    return context;
  }
  const request = yield* Schema.decodeUnknownEffect(VerifyChangeCandidateRequestSchema)({
    base: NO_OPEN_CART,
    change: { kind: 'READ' },
    contextRef: context.contextRef,
    operation: 'READ',
    ownerEvidence: {},
    scope,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
  const delegation = yield* channel.delegate(CART_AUDIENCE);
  const answer = yield* callStorefrontOwner(
    channel,
    executeVerifyPurchaseCandidateWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status !== 'VERIFIED') {
    // The Cart did not verify the READ context alone: the caller has no right to read, or the owner is unavailable.
    return {
      kind: 'REFUSED',
      reason: answer.status === 'UNVERIFIABLE' ? 'UNAVAILABLE' : 'REFUSED',
    } as const satisfies Extract<ContextOutcome, { readonly kind: 'REFUSED' }>;
  }
  const view = yield* readCartUnder(channel, {
    candidateReceipt: answer.candidateReceipt,
    contextRef: context.contextRef,
    scope,
  });
  // The scope-only receipt also opens Checkout's reading of a submission after its Cart closed (E33 #2170).
  return {
    contextRef: context.contextRef,
    kind: 'READ',
    scopeReceipt: answer.candidateReceipt,
    view,
  } satisfies CartReadOutcome & { readonly scopeReceipt: string };
});

/** One side of a transfer as the edge holds it before the Cart verifies it: what it read and the context issued for it. */
export interface TransferSideInput {
  readonly base: unknown;
  readonly contextRef: string;
  readonly held: readonly HeldOccurrence[];
  readonly scope: CartScopeClaim;
}

export interface TransferInput {
  readonly choice: 'KEEP_RETAIL' | 'USE_GUEST' | undefined;
  readonly display: IssuedPriceContext;
  readonly source: TransferSideInput;
  readonly target: TransferSideInput;
  /** The digest of the target side, which the context of the target and every owner of the content are bound to. */
  readonly targetDigest: string;
}

/**
 * The whole sequence for one transfer: the owners' first hops for the content the Retail Cart would hold, in the order
 * Catalog, Assortment, Availability, Pricing, as the signed-in customer where an owner decides about the customer, then
 * the Cart's verification of both contexts and every reference as the storefront workload. Content that does not move
 * (a customer who has to choose, or keeps their own Cart) asks no owner. Any step that cannot answer stops the rest.
 */
export const receiptForTransfer = Effect.fn('CartVerification.transferReceipt')(function* receiptForTransferOf(
  channel: Channel,
  input: TransferInput,
) {
  const { source, target } = input;
  const moves = source.held.length > 0 && (target.held.length === 0 || input.choice === 'USE_GUEST');
  const ids = yield* newOccurrenceIdsOf(input.targetDigest, source.held.length).pipe(
    Effect.catchTag('PlatformError', () => channel.refuse({ code: 'AUTHORIZATION_UNAVAILABLE' })),
  );
  const occurrences: readonly CandidateOccurrence[] = source.held.map(({ requested, selection }, index) => ({
    occurrenceId: ids[index] ?? '',
    requested,
    selection,
  }));
  const claim = {
    candidateDigest: input.targetDigest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: target.scope,
  } as const;
  const noEvidence: CollectedEvidence = { ownerEvidence: {}, stated: [] };
  const evidence = moves
    ? yield* collectCandidateEvidence(channel, {
        claim,
        contextRef: target.contextRef,
        display: input.display,
        occurrences,
        scope: target.scope,
      }).pipe(Effect.catchTag('EvidenceStopped', (stopped) => Effect.succeed(stopped)))
    : noEvidence;
  if (Predicate.isTagged(evidence, 'EvidenceStopped')) {
    return {
      kind: 'REFUSED',
      owner: evidence.owner,
      reason: evidence.reason,
      refusal: evidence.refusal,
      step: 'EVIDENCE',
    } as const satisfies CandidateReceipt;
  }
  const withChoice = {
    kind: 'TRANSFER',
    ownerEvidence: evidence.ownerEvidence,
    source: { base: source.base, contextRef: source.contextRef, scope: source.scope },
    target: { base: target.base, contextRef: target.contextRef, scope: target.scope },
  };
  const request = yield* Schema.decodeUnknownEffect(VerifyTransferCandidateRequestSchema)(
    input.choice === undefined ? withChoice : { ...withChoice, choice: input.choice },
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
  // The storefront workload of the request, as for every verification: the Cart's own Action then runs as the customer.
  const delegation = yield* channel.delegate(CART_AUDIENCE);
  const answer = yield* callStorefrontOwner(
    channel,
    executeVerifyPurchaseCandidateWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ),
    mapOwnerReadFailure,
  );
  if (answer.status === 'VERIFIED') {
    return { candidateReceipt: answer.candidateReceipt, kind: 'RECEIPT' } as const satisfies CandidateReceipt;
  }
  if (answer.status === 'CONFLICT') {
    return { kind: 'CONFLICT', step: 'CART' } as const satisfies CandidateReceipt;
  }
  if (answer.status === 'RESOLVED') {
    // Only a repeat's line resolution answers this; no change or transfer asks for it.
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  return {
    kind: 'REFUSED',
    owner: answer.owner,
    reason: answer.status === 'REJECTED' ? 'REFUSED' : 'UNAVAILABLE',
    step: 'CART',
  } as const satisfies CandidateReceipt;
});
