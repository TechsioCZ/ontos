/**
 * What a Cart hands to the owners that follow it (E29 #1992, #1993, #1995, #1996).
 *
 * The Cart hands over exactly one thing: the authorized source intent of one exact revision, with every Purchase
 * Demand Occurrence kept independent, the requested and the Catalog-resulting quantity side by side, and only the
 * preferences the customer really stated. It decides nothing for the recipient and creates no approval, commitment,
 * reservation or Order Commitment Time: those literals are part of the contract so no recipient can read them as given.
 */
import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { Schema } from 'effect';
import { CartRefSchema, CartRevisionIdSchema, CartSelectionIdSchema } from '../resources/cart.ts';
import type { CartDraft } from './cart-draft.ts';
import { CartBlockerSchema, CartCandidateReceiptSchema, CartChangeAuthoritySchema } from './cart-evaluation.ts';
import { CartRequestedQuantityAmountSchema, CartScopeSchema } from './cart-scope.ts';

export const CartHandoffPurposeSchema = Schema.Literals([
  'DELIVERY_OFFER',
  'CHECKOUT_ENTRY',
  'ORDER_COMMITMENT_CONTEXT',
  'FINAL_CANDIDATE_OUTPUT',
]);
export type CartHandoffPurpose = typeof CartHandoffPurposeSchema.Type;

const QuantitySchema = Schema.Struct({
  amount: CartRequestedQuantityAmountSchema,
  unitRef: ProductUnitRefSchema,
});

export const CartHandoffOccurrenceSchema = Schema.Struct({
  /** The independent identity of this occurrence; two value-identical occurrences stay two. */
  occurrenceId: CartSelectionIdSchema,
  /** What the customer asked for. */
  requested: QuantitySchema,
  /** The Catalog-prepared quantity every later owner judges; equals `requested` when none changed it. */
  resulting: QuantitySchema,
  /** The exact Catalog Selection with its package, Set and configuration revisions; never a latest or a SKU. */
  selection: CatalogSelectionSchema,
});
export type CartHandoffOccurrence = typeof CartHandoffOccurrenceSchema.Type;

/** A preference counts only when the customer really stated it; a default and an absence are different facts. */
export const CartHandoffPreferenceSchema = Schema.Struct({
  kind: Schema.Literals(['PAYMENT_PREFERENCE', 'PICKUP_POINT', 'PRELIMINARY_DESTINATION', 'SHIPPING_VOUCHER']),
  origin: Schema.Literals(['DEFAULT', 'EXPLICIT']),
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});
export type CartHandoffPreference = typeof CartHandoffPreferenceSchema.Type;

/**
 * The verified customer price mode of the merchandise of this very revision (#1990, #2284), by reference, so Delivery
 * can use it without a tariff or recalculation of the Cart's own. Absent means the Cart holds no verified result.
 */
export const CartHandoffGoodsPricingSchema = Schema.Struct({
  currencyCode: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(3)),
  termsRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
});

export const CartHandoffSourceSchema = Schema.Struct({
  cartRef: CartRefSchema,
  /** No approval, commitment or reservation exists because of this handoff, and no time T was fixed by it. */
  creates: Schema.Struct({
    approval: Schema.Literal('NONE'),
    commitment: Schema.Literal('NONE'),
    orderCommitmentTime: Schema.Literal('NONE'),
    reservation: Schema.Literal('NONE'),
  }),
  goodsPricing: Schema.optionalKey(CartHandoffGoodsPricingSchema),
  occurrences: Schema.Array(CartHandoffOccurrenceSchema),
  preferences: Schema.Array(CartHandoffPreferenceSchema),
  purpose: CartHandoffPurposeSchema,
  revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  /** Shipping is chosen in Checkout: an undetermined shipment is stated, never counted as zero or as free. */
  shipping: Schema.Literal('NOT_DETERMINED'),
});
export type CartHandoffSource = typeof CartHandoffSourceSchema.Type;

export const CART_HANDOFF_CREATES_NOTHING = {
  approval: 'NONE',
  commitment: 'NONE',
  orderCommitmentTime: 'NONE',
  reservation: 'NONE',
} as const;

export const CartHandoffRefusalSchema = Schema.Literals(['CART_CLOSED', 'EMPTY_CART']);
export type CartHandoffRefusal = typeof CartHandoffRefusalSchema.Type;

/**
 * The source intent of one OPEN, non-empty revision. A closed or empty Cart has no source intent to hand over.
 * The resulting quantity is the Catalog's where one was prepared, else the requested one; the order is the Cart's.
 */
export const buildCartHandoffSource = (input: {
  readonly cart: CartDraft;
  readonly goodsPricing?: typeof CartHandoffGoodsPricingSchema.Type | undefined;
  readonly preferences?: readonly CartHandoffPreference[] | undefined;
  readonly purpose: CartHandoffPurpose;
}):
  | { readonly kind: 'REFUSED'; readonly refusal: CartHandoffRefusal }
  | { readonly kind: 'SOURCE'; readonly source: CartHandoffSource } => {
  const { cart } = input;
  if (cart.status !== 'OPEN') {
    return { kind: 'REFUSED', refusal: 'CART_CLOSED' };
  }
  if (cart.entries.length === 0) {
    return { kind: 'REFUSED', refusal: 'EMPTY_CART' };
  }
  const occurrences = cart.entries.map((entry): CartHandoffOccurrence => ({
    occurrenceId: entry.selectionId,
    requested: entry.quantity,
    resulting:
      entry.preparation === undefined
        ? entry.quantity
        : { amount: entry.preparation.resultingAmount, unitRef: entry.quantity.unitRef },
    selection: entry.selection,
  }));
  const base = {
    cartRef: cart.cartRef,
    creates: CART_HANDOFF_CREATES_NOTHING,
    occurrences,
    preferences: input.preferences ?? [],
    purpose: input.purpose,
    revision: cart.revisionRef.revision,
    shipping: 'NOT_DETERMINED',
  } as const;
  return {
    kind: 'SOURCE',
    source: input.goodsPricing === undefined ? base : { ...base, goodsPricing: input.goodsPricing },
  };
};

/** Checkout entry (#1995): what the Cart answers when the customer goes on. The Cart stays OPEN in every case. */
export type CheckoutEntryDecision =
  | { readonly blockers: readonly (typeof CartBlockerSchema.Type)[]; readonly kind: 'BLOCKED' | 'UNVERIFIABLE' }
  | { readonly currentRevision: number; readonly kind: 'REVISION_CHANGED' }
  | { readonly kind: 'ENTER'; readonly stays: 'OPEN' }
  | {
      readonly kind: 'REFUSED';
      readonly reason: 'AUTHORITY_DENIED' | 'AUTHORITY_UNAVAILABLE' | 'CART_CLOSED' | 'NO_OPEN_CART';
    };

/**
 * Entry into Checkout is allowed for one exact, authorized, READY revision and for nothing else. Entering locks and
 * closes nothing and fixes no time; a revision that moved since it was shown is never sent, and never silently
 * replaced by the new one: the customer is told, the changed inputs are verified again and confirmed again.
 */
export const decideCheckoutEntry = (input: {
  readonly authority: 'CURRENT' | 'DENIED' | 'UNAVAILABLE';
  readonly cart: { readonly revision: number; readonly status: 'CLOSED' | 'OPEN' } | null;
  readonly presentedRevision: number;
  readonly readiness: {
    readonly blockers: readonly (typeof CartBlockerSchema.Type)[];
    readonly revision: number;
    readonly state: 'NOT_READY' | 'READY' | 'UNVERIFIABLE';
  };
}): CheckoutEntryDecision => {
  if (input.authority === 'UNAVAILABLE') {
    return { kind: 'REFUSED', reason: 'AUTHORITY_UNAVAILABLE' };
  }
  if (input.authority === 'DENIED') {
    return { kind: 'REFUSED', reason: 'AUTHORITY_DENIED' };
  }
  if (input.cart === null) {
    return { kind: 'REFUSED', reason: 'NO_OPEN_CART' };
  }
  if (input.cart.status === 'CLOSED') {
    return { kind: 'REFUSED', reason: 'CART_CLOSED' };
  }
  if (input.cart.revision !== input.presentedRevision || input.readiness.revision !== input.cart.revision) {
    return { currentRevision: input.cart.revision, kind: 'REVISION_CHANGED' };
  }
  if (input.readiness.state === 'READY') {
    return { kind: 'ENTER', stays: 'OPEN' };
  }
  return {
    blockers: input.readiness.blockers,
    kind: input.readiness.state === 'NOT_READY' ? 'BLOCKED' : 'UNVERIFIABLE',
  };
};

/**
 * Order commitment context (#1996): the source plus a reference to owner evidence that a Commerce producer issued
 * (#1935). Without that producer's evidence the context is `UNAVAILABLE` and no positive context exists; a flag, a
 * client claim or an invented reference never stands in for it.
 */
export type CommitmentEvidenceAnswer =
  | { readonly evidenceRef: string; readonly status: 'ISSUED' }
  | { readonly status: 'UNAVAILABLE' };

export type OrderCommitmentContext =
  | {
      readonly evidenceRef: string;
      readonly kind: 'CONTEXT_READY';
      readonly orderCommitmentTime?: string | undefined;
      readonly source: CartHandoffSource;
      readonly submissionRef: string;
    }
  | { readonly code: 'COMMITMENT_EVIDENCE_UNAVAILABLE'; readonly kind: 'UNAVAILABLE' };

/** `orderCommitmentTime` is only ever the one the frozen candidate carries; the Cart never fixes or refreshes it. */
export const decideOrderCommitmentContext = (input: {
  readonly evidence: CommitmentEvidenceAnswer;
  readonly frozenCommitmentTime?: string | undefined;
  readonly source: CartHandoffSource;
  readonly submissionRef: string;
}): OrderCommitmentContext =>
  input.evidence.status === 'ISSUED'
    ? {
        evidenceRef: input.evidence.evidenceRef,
        kind: 'CONTEXT_READY',
        orderCommitmentTime: input.frozenCommitmentTime,
        source: input.source,
        submissionRef: input.submissionRef,
      }
    : { code: 'COMMITMENT_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' };

/**
 * The direct-path output for the confirmed final submission (#1993, for #2107): the source revision of the intent and
 * the closing revision the submission produced, kept apart, with exact decimal quantities and no approval, Principal
 * or integer stand-in. The approved B2B final candidate path (`FINAL_CART_CANDIDATE.v1`) is a separate contract and is
 * not changed by it.
 */
export interface DirectPathCandidateOutput {
  readonly cartRef: CartDraft['cartRef'];
  readonly closingRevision: { readonly revision: number; readonly revisionId: string };
  readonly occurrences: readonly CartHandoffOccurrence[];
  readonly sourceRevision: { readonly revision: number; readonly revisionId: string };
}

export const buildDirectPathCandidateOutput = (input: {
  readonly closing: { readonly revision: number; readonly revisionId: string };
  readonly source: CartDraft;
}): DirectPathCandidateOutput | undefined => {
  const handoff = buildCartHandoffSource({ cart: input.source, purpose: 'FINAL_CANDIDATE_OUTPUT' });
  if (
    handoff.kind !== 'SOURCE' ||
    input.closing.revision !== input.source.revisionRef.revision + 1 ||
    input.closing.revisionId === input.source.revisionRef.revisionId
  ) {
    return undefined;
  }
  return {
    cartRef: input.source.cartRef,
    closingRevision: input.closing,
    occurrences: handoff.source.occurrences,
    sourceRevision: { revision: input.source.revisionRef.revision, revisionId: input.source.revisionRef.revisionId },
  };
};

/**
 * Recovery by a revision reference names the SOURCE revision. Presenting the closing revision in its place, or any
 * other revision, is refused: the closing revision is evidence of the close, not the purchase intent.
 */
export const matchRecoveryRevision = (
  stored: { readonly closingRevisionId: string; readonly sourceRevisionId: string },
  presented: { readonly revisionId: string },
): 'CLOSING_REVISION_SUBSTITUTED' | 'MISMATCH' | 'SOURCE' => {
  if (presented.revisionId === stored.sourceRevisionId) {
    return 'SOURCE';
  }
  return presented.revisionId === stored.closingRevisionId ? 'CLOSING_REVISION_SUBSTITUTED' : 'MISMATCH';
};

/**
 * The wire contracts of the Cart handoff Reads (E29 #1992, #1993, #1995, #1996). Every request carries the customer's own
 * proof (the scope, the purchase-purpose context and, where the Cart verified the owner evidence, its sealed receipt) and
 * never a verdict; every answer carries the exact revision it is about and decides nothing for the recipient.
 */
export const CartHandoffRequestSchema = Schema.Struct({
  candidateReceipt: Schema.optionalKey(CartCandidateReceiptSchema),
  contextRef: CartChangeAuthoritySchema.fields.contextRef,
  scope: CartScopeSchema,
});

export const CartSourceHandoffSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({
    kind: Schema.Literal('REFUSED'),
    refusal: Schema.Literals(['CART_CLOSED', 'EMPTY_CART', 'REVISION_MOVED']),
  }),
  Schema.Struct({ kind: Schema.Literal('SOURCE'), source: CartHandoffSourceSchema }),
]);

export const CartCheckoutEntryRequestSchema = Schema.Struct({
  ...CartHandoffRequestSchema.fields,
  /** The revision the customer was shown; a Cart that moved since is never entered silently on the new one. */
  presentedRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
});

const RevisionNumberSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));

export const CheckoutEntryDecisionSchema = Schema.Union([
  Schema.Struct({ blockers: Schema.Array(CartBlockerSchema), kind: Schema.Literals(['BLOCKED', 'UNVERIFIABLE']) }),
  Schema.Struct({ currentRevision: RevisionNumberSchema, kind: Schema.Literal('REVISION_CHANGED') }),
  Schema.Struct({ kind: Schema.Literal('ENTER'), stays: Schema.Literal('OPEN') }),
  Schema.Struct({
    kind: Schema.Literal('REFUSED'),
    reason: Schema.Literals(['AUTHORITY_DENIED', 'AUTHORITY_UNAVAILABLE', 'CART_CLOSED', 'NO_OPEN_CART']),
  }),
]);

export const CartCheckoutEntrySchema = Schema.Struct({
  decision: CheckoutEntryDecisionSchema,
  source: Schema.optionalKey(CartHandoffSourceSchema),
});

export const CartFinalCandidateOutputRequestSchema = Schema.Struct({
  ...CartHandoffRequestSchema.fields,
  cartRef: CartRefSchema,
  closingRevision: RevisionNumberSchema,
  sourceRevision: RevisionNumberSchema,
});

const RevisionIdentitySchema = Schema.Struct({
  revision: RevisionNumberSchema,
  revisionId: CartRevisionIdSchema,
});

export const DirectPathCandidateOutputSchema = Schema.Struct({
  cartRef: CartRefSchema,
  closingRevision: RevisionIdentitySchema,
  occurrences: Schema.Array(CartHandoffOccurrenceSchema),
  sourceRevision: RevisionIdentitySchema,
});

export const CartFinalCandidateOutputResponseSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NOT_FOUND') }),
  Schema.Struct({
    code: Schema.Literal('RECIPIENT_AUTHORITY_UNAVAILABLE'),
    kind: Schema.Literal('UNAVAILABLE'),
  }),
  Schema.Struct({ kind: Schema.Literal('OUTPUT'), output: DirectPathCandidateOutputSchema }),
]);

export const CartOrderCommitmentContextRequestSchema = Schema.Struct({
  ...CartHandoffRequestSchema.fields,
  cartRef: CartRefSchema,
  revision: RevisionNumberSchema,
  submissionRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});

export const OrderCommitmentContextSchema = Schema.Union([
  Schema.Struct({
    evidenceRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
    kind: Schema.Literal('CONTEXT_READY'),
    orderCommitmentTime: Schema.optional(Schema.String),
    source: CartHandoffSourceSchema,
    submissionRef: Schema.String,
  }),
  Schema.Struct({ code: Schema.Literal('COMMITMENT_EVIDENCE_UNAVAILABLE'), kind: Schema.Literal('UNAVAILABLE') }),
]);

export const CartOrderCommitmentContextResponseSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NOT_FOUND') }),
  Schema.Struct({
    code: Schema.Literal('RECIPIENT_AUTHORITY_UNAVAILABLE'),
    kind: Schema.Literal('UNAVAILABLE'),
  }),
  Schema.Struct({ context: OrderCommitmentContextSchema, kind: Schema.Literal('CONTEXT') }),
]);
