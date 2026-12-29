/**
 * What a customer Cart says about the purchase it holds (E29 #1946, #1949, #1955, #1956, #1971, #1972).
 *
 * A Cart owns the purchase intent and the revisions of it. Every other fact that decides whether the intent may be
 * accepted or continued is stated by an owner, and a Cart only records what the owner said about the exact occurrence
 * or candidate, never a verdict of its own. The three outcomes stay apart on purpose: `CURRENT` means the owner
 * proved the condition for exactly this use, `REJECTED` means the owner knows the condition is not met, and
 * `UNVERIFIABLE` means no usable answer exists (outage, missing, stale or indeterminate evidence). An unverifiable
 * condition is never a rejection, never a success and never a zero.
 *
 * Nothing here is customer-visible authority: the reasons are closed, safe codes without owner internals.
 */
import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import {
  PurchasePurposePreviousTermsSchema,
  PurchasePurposeVoucherOutcomeSchema,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { Schema } from 'effect';
import { CartRefSchema, CartSelectionIdSchema } from '../resources/cart.ts';
import { CartChoiceChangeSchema, CartChoicesSchema } from './cart-choices.ts';
import {
  CartAdditionSchema,
  CartPreWriteBaseSchema,
  CartRequestedQuantityAmountSchema,
  CartScopeSchema,
} from './cart-scope.ts';

export const CART_CANDIDATE_RECEIPT_PREFIX = 'cart:candidate-receipt:';

/** An opaque sealed receipt. It is not parsed by any caller; the Cart that sealed it is the only one that opens it. */
export const CartCandidateReceiptSchema = Schema.String.check(
  Schema.isPattern(/^cart:candidate-receipt:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u),
  Schema.isMaxLength(262_144),
);
export type CartCandidateReceipt = typeof CartCandidateReceiptSchema.Type;

const ownerKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
/** The Catalog key under which two selections are the same purchase for the purpose; owner-issued, opaque. */
export const CartEquivalentSelectionKeySchema = ownerKey.pipe(
  Schema.brand('CartEquivalentSelectionKey'),
  Schema.decodeTo(ownerKey),
);

/** The owners whose result a Cart consumes. Each is a typed consumer port; none is read from a foreign table. */
export const CartOwnerKeySchema = Schema.Literals([
  'PURCHASING_CONTEXT',
  'CATALOG',
  'QUANTITY_RESOLUTION',
  'ASSORTMENT',
  'AVAILABILITY',
  'PRICING',
  'TAX',
  'PURCHASE_CURRENCY',
  'PAYMENT_TERMS',
]);
export type CartOwnerKey = typeof CartOwnerKeySchema.Type;

export const CartVerdictOutcomeSchema = Schema.Literals(['CURRENT', 'REJECTED', 'UNVERIFIABLE']);
export type CartVerdictOutcome = typeof CartVerdictOutcomeSchema.Type;

/** Why a condition is not met. Known negatives and unverifiable states have disjoint codes by construction. */
export const CartRejectedReasonSchema = Schema.Literals([
  'NOT_AUTHORIZED',
  'CONTEXT_MISMATCH',
  'SELECTION_INVALID',
  'SELECTION_CHANGED',
  'QUANTITY_INVALID',
  'QUANTITY_RULE_VIOLATED',
  'NOT_PURCHASABLE',
  'NOT_AVAILABLE',
  'INSUFFICIENT_QUANTITY',
  'CURRENCY_UNSUPPORTED',
  'TAX_NOT_ESTABLISHED',
  'PRICE_RECONFIRMATION_REQUIRED',
  'MANDATORY_CHOICE_UNRESOLVED',
]);
export const CartUnverifiableReasonSchema = Schema.Literals([
  'OWNER_UNAVAILABLE',
  'EVIDENCE_MISSING',
  'EVIDENCE_STALE',
  'EVIDENCE_INDETERMINATE',
]);
export type CartRejectedReason = typeof CartRejectedReasonSchema.Type;
export type CartUnverifiableReason = typeof CartUnverifiableReasonSchema.Type;

/** One owner's statement about one occurrence, or about the whole candidate when `occurrenceId` is absent. */
export const CartOwnerVerdictSchema = Schema.Union([
  Schema.Struct({
    occurrenceId: Schema.optionalKey(CartSelectionIdSchema),
    outcome: Schema.Literal('CURRENT'),
    owner: CartOwnerKeySchema,
  }),
  Schema.Struct({
    occurrenceId: Schema.optionalKey(CartSelectionIdSchema),
    outcome: Schema.Literal('REJECTED'),
    owner: CartOwnerKeySchema,
    reason: CartRejectedReasonSchema,
  }),
  Schema.Struct({
    occurrenceId: Schema.optionalKey(CartSelectionIdSchema),
    outcome: Schema.Literal('UNVERIFIABLE'),
    owner: CartOwnerKeySchema,
    reason: CartUnverifiableReasonSchema,
  }),
]);
export type CartOwnerVerdict = typeof CartOwnerVerdictSchema.Type;

/**
 * A verdict as an HTTP problem states it: one safe line `OWNER:OUTCOME[:REASON][:OCCURRENCE]`, built only from the
 * closed owner, outcome and reason vocabularies, so a Storefront can show why a change was not accepted without any
 * owner internals.
 */
export const cartVerdictLine = (verdict: CartOwnerVerdict): string =>
  [verdict.owner, verdict.outcome, verdict.outcome === 'CURRENT' ? undefined : verdict.reason, verdict.occurrenceId]
    .filter((part) => part !== undefined)
    .join(':');

/**
 * The Catalog preparation a held occurrence rests on (#1949). The requested amount is the customer's intent and stays
 * on the held selection; the resulting amount is the Catalog-owned quantity every later check and the Pricing of the
 * candidate use. Both are kept with the unit and the owner rule that explains a difference, so the customer can see a
 * change and no later check rounds the request again.
 */
export const CartQuantityPreparationSchema = Schema.Struct({
  changed: Schema.Boolean,
  equivalentSelectionKey: CartEquivalentSelectionKeySchema,
  notice: Schema.Union([Schema.Literal('ROUNDED'), Schema.Null]),
  /** The Catalog evidence owner revision the preparation was issued on. */
  ownerRevision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  purpose: Schema.Literal('CART_VALIDATION'),
  requestedAmount: CartRequestedQuantityAmountSchema,
  resultingAmount: CartRequestedQuantityAmountSchema,
  rounding: Schema.Literals(['UP', 'DOWN', 'HALF_UP']),
  step: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  unitRef: ProductUnitRefSchema,
  unitRuleRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
});
export type CartQuantityPreparation = typeof CartQuantityPreparationSchema.Type;

export const CartBlockerCodeSchema = Schema.Literals([
  'EMPTY_CART',
  'CART_CLOSED',
  'AUTHORITY',
  'SELECTION',
  'QUANTITY',
  'PURCHASE_ELIGIBILITY',
  'AVAILABILITY',
  'PRICING',
  'CURRENCY',
  'TAX',
  'PRICE_RECONFIRMATION',
  'MANDATORY_CHOICE',
]);
export type CartBlockerCode = typeof CartBlockerCodeSchema.Type;

/** One reason the held Cart may not go on to Checkout, safe to show and addressable to a customer correction. */
export const CartBlockerSchema = Schema.Struct({
  code: CartBlockerCodeSchema,
  occurrenceId: Schema.optionalKey(CartSelectionIdSchema),
  outcome: Schema.Literals(['REJECTED', 'UNVERIFIABLE']),
  owner: Schema.optionalKey(CartOwnerKeySchema),
  reason: Schema.Union([CartRejectedReasonSchema, CartUnverifiableReasonSchema]),
});
export type CartBlocker = typeof CartBlockerSchema.Type;

/**
 * Readiness is a result of checking one exact revision, not a Cart state and not a permission. `NOT_READY` means at
 * least one known condition is not met; `UNVERIFIABLE` means nothing is known to be wrong but a required condition
 * cannot be proven. Neither lets the customer continue.
 */
export const CartReadinessSchema = Schema.Struct({
  blockers: Schema.Array(CartBlockerSchema),
  revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  state: Schema.Literals(['READY', 'NOT_READY', 'UNVERIFIABLE']),
});
export type CartReadiness = typeof CartReadinessSchema.Type;

/** The minimal answer to a customer write: what happened and which revision, never the Cart (#1972). */
export const CartChangeAcknowledgementSchema = Schema.Struct({
  cartRef: CartRefSchema,
  outcome: Schema.Literals(['CREATED', 'UPDATED', 'REMOVED', 'EMPTIED', 'CONFIRMED']),
  revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
});
export type CartChangeAcknowledgement = typeof CartChangeAcknowledgementSchema.Type;

/**
 * An addition, a change or a removal that the server did not accept. `REJECTED` means a known owner negative,
 * `UNVERIFIABLE` means a required owner result could not be proven; in both the Cart is exactly as it was.
 */
export class CartChangeRejected extends Schema.TaggedError<CartChangeRejected>()('CartChangeRejected', {
  code: Schema.Literals([
    'cart_change_rejected',
    'cart_change_unverifiable',
    'cart_authority_unavailable',
    'cart_authority_denied',
    'cart_revision_conflict',
    'cart_price_terms_changed',
    'cart_not_found',
    'cart_closed',
    'cart_input_invalid',
    'cart_population_unavailable',
  ]),
  reason: Schema.String,
  verdicts: Schema.Array(CartOwnerVerdictSchema),
}) {}

/** One occurrence as the customer may see it. Internal owner evidence is deliberately absent. */
export const CartReadOccurrenceSchema = Schema.Struct({
  occurrenceId: CartSelectionIdSchema,
  preparation: Schema.optionalKey(CartQuantityPreparationSchema),
  requested: Schema.Struct({ amount: CartRequestedQuantityAmountSchema, unitRef: ProductUnitRefSchema }),
  selection: CatalogSelectionSchema,
});
export type CartReadOccurrence = typeof CartReadOccurrenceSchema.Type;

/** The benefit Pricing already included in the published amounts. It is not another deduction. */
export const CartVoucherResultSchema = Schema.Union([
  Schema.Struct({
    discount: PurchasePurposeVoucherOutcomeSchema.fields.discount.schema,
    kind: Schema.Literal('APPLIED'),
  }),
  Schema.Struct({ discount: Schema.optionalKey(Schema.Never), kind: Schema.Literal('NOT_APPLIED') }),
]);
export type CartVoucherResult = typeof CartVoucherResultSchema.Type;

/**
 * The verified amounts of the whole candidate in the one launch currency, as Pricing's safe projection states them.
 * Absent when Pricing issued no verified result: a missing amount is never shown as zero or as an old price.
 */
export const CartAmountsSchema = Schema.Struct({
  currencyCode: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(3)),
  /** How the customer is shown the merchandise; present only when TAX itself verified it for these very terms. */
  displayMode: Schema.optionalKey(Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED'])),
  lines: Schema.Array(Schema.Struct({ amount: Schema.String, occurrenceId: CartSelectionIdSchema })),
  /** The merchandise Tax TAX decided for these very terms; a Tax that TAX did not verify is absent, never zero. */
  tax: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ amount: Schema.String, currencyCode: Schema.String, kind: Schema.Literal('TAX_AMOUNT') }),
      Schema.Struct({ kind: Schema.Literal('SELLER_NOT_VAT_PAYER') }),
    ]),
  ),
  termsRef: Schema.String,
  total: Schema.String,
  /** Only the CART slot, and only from this verification. No code, identity or Promotion evidence. */
  voucher: Schema.optionalKey(CartVoucherResultSchema),
}).check(
  Schema.makeFilter(({ currencyCode, voucher }) =>
    voucher?.kind === 'APPLIED' && voucher.discount.currencyCode !== currencyCode
      ? 'The Cart Voucher benefit must use the priced currency'
      : undefined,
  ),
);
export type CartAmounts = typeof CartAmountsSchema.Type;

/** What TAX verified about the merchandise Tax of the priced terms, as the Cart keeps it with them. */
export const CartTaxStatementSchema = Schema.Struct({
  displayMode: CartAmountsSchema.fields.displayMode.schema,
  tax: CartAmountsSchema.fields.tax.schema,
});
export type CartTaxStatement = typeof CartTaxStatementSchema.Type;

/**
 * `NO_OPEN_CART` is an answer, not an error: a read never creates a Cart and never reveals another one. `CART_EXPIRED`
 * says the holder's own Cart reached its inactivity boundary and is no longer restorable (#1977, #1978): it states no
 * content, no revision and no date, and the Cart stays as stored until the next write or the sweep closes it.
 */
export const CartCurrentReadSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({ state: Schema.Literal('CART_EXPIRED') }),
  Schema.Struct({
    amounts: Schema.optionalKey(CartAmountsSchema),
    cartRef: CartRefSchema,
    choices: Schema.optionalKey(CartChoicesSchema),
    /**
     * The Pricing terms the customer last confirmed on this Cart, as Pricing's own `previousTerms` states them (the
     * candidate reference and pre-tax projection with the terms reference). It is for the Cart-to-edge hop only: the
     * Storefront API edge hands it to Pricing's first hop and never states it to the client.
     */
    heldTerms: Schema.optionalKey(PurchasePurposePreviousTermsSchema),
    occurrences: Schema.Array(CartReadOccurrenceSchema),
    readiness: CartReadinessSchema,
    revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
    state: Schema.Literal('OPEN_CART'),
  }),
]);
export type CartCurrentRead = typeof CartCurrentReadSchema.Type;

/**
 * What every customer Cart write states about its authority (#1930, #1972). Nothing here is trusted by itself: the
 * `contextRef` is the purchase-purpose Commerce Purchasing Context Customer Context issued for exactly this
 * candidate, and the Cart asks Customer Context to verify it again at every use, replays included.
 */
export const CartChangeAuthoritySchema = Schema.Struct({
  base: CartPreWriteBaseSchema,
  /**
   * The sealed receipt of the owner evidence the Cart verified for exactly this candidate (AD-1). Without a valid one
   * every owner is unavailable and nothing is written; it is never a verdict the caller states.
   */
  candidateReceipt: Schema.optionalKey(CartCandidateReceiptSchema),
  contextRef: Schema.String.check(Schema.isPattern(/^ccc:purchase:[A-Za-z0-9._-]{20,1500}$/u)),
  scope: CartScopeSchema,
});
export type CartChangeAuthority = typeof CartChangeAuthoritySchema.Type;

const CartChangeQuantitySchema = Schema.Struct({
  amount: CartRequestedQuantityAmountSchema,
  unitRef: ProductUnitRefSchema,
});

/** Adds exact selections with their requested Quantity and Unit; the first addition opens the Cart (#1946, #1927). */
export const AddCartItemPayloadSchema = Schema.Struct({
  ...CartChangeAuthoritySchema.fields,
  additions: Schema.Array(CartAdditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type AddCartItemPayload = typeof AddCartItemPayloadSchema.Type;

/** Changes one held occurrence into a new one: another Quantity, another exact selection, or both. */
export const ChangeCartItemPayloadSchema = Schema.Struct({
  ...CartChangeAuthoritySchema.fields,
  occurrenceId: CartSelectionIdSchema,
  quantity: Schema.optionalKey(CartChangeQuantitySchema),
  selection: Schema.optionalKey(CatalogSelectionSchema),
}).check(
  Schema.makeFilter((payload) =>
    payload.base.kind === 'OPEN_CART' && (payload.quantity !== undefined || payload.selection !== undefined)
      ? undefined
      : 'A change names an open Cart revision and a new Quantity or selection',
  ),
);
export type ChangeCartItemPayload = typeof ChangeCartItemPayloadSchema.Type;

/** Removes exactly one held occurrence; removing the last one leaves the same, empty, OPEN Cart. */
export const RemoveCartItemPayloadSchema = Schema.Struct({
  ...CartChangeAuthoritySchema.fields,
  occurrenceId: CartSelectionIdSchema,
}).check(
  Schema.makeFilter((payload) =>
    payload.base.kind === 'OPEN_CART' ? undefined : 'A removal names an open Cart revision',
  ),
);
export type RemoveCartItemPayload = typeof RemoveCartItemPayloadSchema.Type;

/**
 * The customer's explicit confirmation of exactly the proposed terms they were shown (#1955, #898). It names the
 * terms by Pricing's own reference: terms that changed again since are not covered by it, whatever their amounts.
 */
export const ConfirmCartPriceTermsPayloadSchema = Schema.Struct({
  ...CartChangeAuthoritySchema.fields,
  termsRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
}).check(
  Schema.makeFilter((payload) =>
    payload.base.kind === 'OPEN_CART' ? undefined : 'A price confirmation names an open Cart revision',
  ),
);
export type ConfirmCartPriceTermsPayload = typeof ConfirmCartPriceTermsPayloadSchema.Type;

/**
 * The explicit change of one held choice (#1957, #1960, #1972): a Voucher identity in its slot or a Payment Term. It
 * names an open Cart revision, and the whole candidate is judged again with the choice in place.
 */
export const ChangeCartChoicePayloadSchema = Schema.Struct({
  ...CartChangeAuthoritySchema.fields,
  choice: CartChoiceChangeSchema,
}).check(
  Schema.makeFilter((payload) =>
    payload.base.kind === 'OPEN_CART' ? undefined : 'A choice names an open Cart revision',
  ),
);
export type ChangeCartChoicePayload = typeof ChangeCartChoicePayloadSchema.Type;

/** The authorized read of one's own Cart (#1971). The same context proof applies with the READ operation. */
export const CartCurrentReadRequestSchema = Schema.Struct({
  /**
   * The Cart revision the READ candidate was judged on: the held revision of a verified read, or none for the first
   * read that learns it (the candidate then states no open Cart and the read is not fenced). A stated revision that is
   * not the held one is a conflict, never a read of another state.
   */
  base: Schema.optionalKey(CartPreWriteBaseSchema),
  candidateReceipt: Schema.optionalKey(CartCandidateReceiptSchema),
  contextRef: CartChangeAuthoritySchema.fields.contextRef,
  scope: CartScopeSchema,
});
export type CartCurrentReadRequest = typeof CartCurrentReadRequestSchema.Type;

/**
 * The exact candidate a purchase-purpose context is issued for and verified against: the scope, the revision the
 * change was based on, and the change itself. Its canonical JSON text is hashed (SHA-256, lowercase hexadecimal) into
 * the `candidateDigest` Customer Context binds a context to, so the context issued for one change authorizes no other.
 */
export const CartChangeCandidateMaterialSchema = Schema.Struct({
  base: CartPreWriteBaseSchema,
  change: Schema.Union([
    Schema.Struct({ additions: Schema.Array(CartAdditionSchema), kind: Schema.Literal('ADD') }),
    Schema.Struct({
      kind: Schema.Literal('CHANGE'),
      occurrenceId: CartSelectionIdSchema,
      quantity: Schema.optionalKey(CartChangeQuantitySchema),
      selection: Schema.optionalKey(CatalogSelectionSchema),
    }),
    Schema.Struct({ kind: Schema.Literal('REMOVE'), occurrenceId: CartSelectionIdSchema }),
    Schema.Struct({ kind: Schema.Literal('CONFIRM_PRICE'), termsRef: Schema.String }),
    Schema.Struct({ choice: CartChoiceChangeSchema, kind: Schema.Literal('CHOICE') }),
    Schema.Struct({ kind: Schema.Literal('READ') }),
  ]),
  operation: Schema.Literals(['PREPARE', 'READ']),
  scope: CartScopeSchema,
  version: Schema.Literal('cart-change-candidate.v1'),
});
export type CartChangeCandidateMaterial = typeof CartChangeCandidateMaterialSchema.Type;
export const encodeCartChangeCandidateMaterial = Schema.encodeEffect(
  Schema.fromJsonString(CartChangeCandidateMaterialSchema),
);
