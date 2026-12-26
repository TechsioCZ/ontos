/**
 * The owners the Checkout choices are judged by (E33 #2125, #2126, #2127, #2128), seen from the Cart.
 *
 * Delivery states the offers for the purchase, whether it needs delivery at all, and whether one chosen offer is still
 * the same for exactly this Cart revision and destination (#1988, #1989, #1990, #343). Customer Context resolves the
 * invoice recipient (#342). Payment states which methods apply to the whole payable amount (#1147, #1153). The Cart
 * decides none of it and keeps no second registry of it.
 *
 * A Cart Action makes no owner call of its own: only a Read declares owner calls. Their answers reach the Action as
 * `CheckoutChoiceEvidence`, gathered by such a Read and sealed in the candidate receipt, bound to the exact Cart revision
 * and choices it was gathered for. Without evidence, or with evidence of another revision or other choices, every owner
 * answers `UNAVAILABLE`: never an offer, a method or a price the owner did not state.
 */
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { CartResourceIdSchema } from '@app/commerce-cart-contracts/resources/cart';
import { TaxableSupplyUnitIdSchema } from '@app/tax-contracts/domain/tax-kernel/taxable-supply-unit';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Context, Effect, Match, Option, Schema } from 'effect';

const ref = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** One offer as Delivery stated it: its opaque identity, the customer price in its own basis, and its service needs. */
const CheckoutDeliveryOfferSchema = Schema.Struct({
  /** The source charge before any TAX-backed display conversion. */
  amountBasis: Schema.Literals(['NET', 'GROSS']),
  amountMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  currencyCode: Schema.Literal('CZK'),
  /** The customer price basis Delivery stated; `FINAL` is the price of a seller who adds no Tax. */
  displayBasis: Schema.Literals(['NET', 'GROSS', 'FINAL']),
  displayMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  label: ref,
  language: ref,
  offerRef: ref,
  offerRevision: ref,
  requiresPhone: Schema.Boolean,
  validUntil: instant,
});
export type CheckoutDeliveryOffer = typeof CheckoutDeliveryOfferSchema.Type;

/** What Delivery stated about delivery for the purchase as a whole. */
const CheckoutDeliveryDiscoverySchema = Schema.Union([
  Schema.TaggedStruct('OFFERS', {
    /** False when a source could not be verified: the offers stated stay usable, the list is admitted incomplete. */
    complete: Schema.Boolean,
    offers: Schema.Array(CheckoutDeliveryOfferSchema),
  }),
  Schema.TaggedStruct('DELIVERY_NOT_REQUIRED', { evidenceRef: ref, validUntil: instant }),
  /** A known refusal: the destination or another input the customer gave is not usable for this purchase. */
  Schema.TaggedStruct('REFUSED', { reason: Schema.Literals(['DESTINATION', 'PURCHASE']) }),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
export type CheckoutDeliveryDiscovery = typeof CheckoutDeliveryDiscoverySchema.Type;

/** Delivery's verification of the one chosen offer against the same Cart revision, destination and price (#1989). */
const CheckoutDeliverySelectionSchema = Schema.Union([
  Schema.TaggedStruct('VERIFIED', { chargeRef: ref, offer: CheckoutDeliveryOfferSchema }),
  /** The offer changed (price, terms or revision): the customer chooses again, nothing is substituted. */
  Schema.TaggedStruct('RECONFIRM', {}),
  Schema.TaggedStruct('REFUSED', {}),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
export type CheckoutDeliverySelection = typeof CheckoutDeliverySelectionSchema.Type;

/** Customer Context's resolution of the invoice recipient for this purchase and buyer (#342). */
const CheckoutInvoiceResolutionSchema = Schema.Union([
  Schema.TaggedStruct('RESOLVED', { evidenceRef: ref }),
  Schema.TaggedStruct('REFUSED', { reason: Schema.Literals(['INVALID', 'DENIED']) }),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
type CheckoutInvoiceResolution = typeof CheckoutInvoiceResolutionSchema.Type;

/** Payment's applicability of each method to the whole payable amount; nothing is selected for the customer. */
const CheckoutPaymentApplicabilitySchema = Schema.Union([
  Schema.TaggedStruct('ANSWERED', {
    methods: Schema.Array(
      Schema.Struct({
        id: ref,
        label: ref,
        outcome: Schema.Literals(['AVAILABLE', 'NOT_APPLICABLE', 'UNVERIFIABLE']),
      }),
    ),
  }),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
type CheckoutPaymentApplicability = typeof CheckoutPaymentApplicabilitySchema.Type;

/** The exact Cart revision and choices one set of answers is about. */
export interface CheckoutChoiceRequest {
  readonly cartId: string;
  readonly choices: CheckoutChoices;
  readonly revision: number;
}

/**
 * The owner answers of one Checkout choice set, as a Read gathers and the receipt seals them. `choicesDigest` binds
 * them to the choices the owners judged, without keeping the customer's address in the binding.
 */
const taxAmount = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u), Schema.isMaxLength(80));
const PurchaseTaxSchema = Schema.Struct({
  chargeRef: ref,
  /** For GROSS charges, TAX's unrounded NET contributions for this same selection, one per supply unit. */
  checkoutNetTax: Schema.optionalKey(
    Schema.Struct({
      exactAmount: taxAmount,
      taxableSupplyUnitId: TaxableSupplyUnitIdSchema.check(Schema.isMaxLength(300)),
    }).pipe(Schema.NonEmptyArray),
  ),
  currencyCode: Schema.Literal('CZK'),
  displayMode: Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED']),
  evidenceRef: ref,
  purchaseTaxTotal: Schema.optionalKey(taxAmount),
  /** TAX revision 2: sum of separately rounded shipping VAT per rate, including an explicit 0.00 for free freight. */
  shippingTax: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)\.\d{2}$/u), Schema.isMaxLength(80)),
  ),
});
export type CheckoutPurchaseTax = typeof PurchaseTaxSchema.Type;

export const CheckoutChoiceEvidenceSchema = Schema.Struct({
  binding: Schema.Struct({
    cartId: CartResourceIdSchema,
    choicesDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  }),
  delivery: CheckoutDeliveryDiscoverySchema,
  invoice: CheckoutInvoiceResolutionSchema,
  payment: CheckoutPaymentApplicabilitySchema,
  /** A TAX-verified whole purchase including exactly the selected customer charge, even when it is zero. */
  purchaseTax: Schema.optionalKey(PurchaseTaxSchema),
  /** Present only when a stated offer was chosen and verified. */
  selection: Schema.optionalKey(CheckoutDeliverySelectionSchema),
});
export type CheckoutChoiceEvidence = typeof CheckoutChoiceEvidenceSchema.Type;

/** Length-prefixed parts cannot collide whatever characters a choice contains; an absent choice is `~`. */
const part = (value: string | undefined) => (value === undefined ? '~' : `${value.length}:${value}`);
const addressParts = (value: CheckoutChoices['invoice']) =>
  value === undefined
    ? ['~']
    : [value.recipientName, value.addressLine1, value.city, value.postalCode, value.countryCode].map(part);

/**
 * The canonical digest of the choices the owners judge. The contact is judged by the Cart alone and is no owner input,
 * so changing it does not invalidate owner answers. Fields are listed in one fixed order, absent ones as `~`.
 */
export const checkoutChoicesDigest = (choices: CheckoutChoices): string =>
  bytesToHex(
    sha256(
      utf8ToBytes(
        [
          'checkout-choices.v1',
          ...addressParts(choices.destination),
          ...addressParts(choices.invoice),
          part(choices.deliveryOfferId),
          part(choices.paymentMethodId),
          part(choices.paymentTermId),
        ].join('|'),
      ),
    ),
  );

/**
 * Every owner port of the Checkout choices as one service. Each answers with a value, never a failure of its own:
 * `UNAVAILABLE` is an owner that gave no usable answer and is a different fact from a known refusal.
 */
export class CheckoutChoiceOwners extends Context.Service<
  CheckoutChoiceOwners,
  {
    readonly delivery: {
      readonly discover: (request: CheckoutChoiceRequest) => Effect.Effect<CheckoutDeliveryDiscovery>;
      readonly verify: (
        request: CheckoutChoiceRequest & { readonly offer: CheckoutDeliveryOffer },
      ) => Effect.Effect<CheckoutDeliverySelection>;
    };
    readonly invoice: {
      readonly resolve: (request: CheckoutChoiceRequest) => Effect.Effect<CheckoutInvoiceResolution>;
    };
    readonly payment: {
      readonly applicability: (request: CheckoutChoiceRequest) => Effect.Effect<CheckoutPaymentApplicability>;
    };
    readonly tax?: (
      request: CheckoutChoiceRequest & { readonly selection: Extract<CheckoutDeliverySelection, { _tag: 'VERIFIED' }> },
    ) => Effect.Effect<Option.Option<CheckoutPurchaseTax>>;
  }
>()('@app/commerce-cart/services/checkout-choices-owners/CheckoutChoiceOwners') {}

export type CheckoutChoiceOwnerSet = typeof CheckoutChoiceOwners.Service;

const unavailable = Effect.succeed({ _tag: 'UNAVAILABLE' } as const);

/** No owner reachable: every answer is `UNAVAILABLE`, so no choice passes and nothing is offered. */
export const unavailableCheckoutChoiceOwners: CheckoutChoiceOwnerSet = {
  delivery: { discover: () => unavailable, verify: () => unavailable },
  invoice: { resolve: () => unavailable },
  payment: { applicability: () => unavailable },
};

const boundTo = (evidence: CheckoutChoiceEvidence, request: CheckoutChoiceRequest) =>
  evidence.binding.cartId === request.cartId &&
  evidence.binding.revision === request.revision &&
  evidence.binding.choicesDigest === checkoutChoicesDigest(request.choices);

/**
 * The owners as the sealed evidence states them, for exactly the revision and choices it was gathered for. Evidence of
 * another revision or other choices, or none at all, answers nothing but `UNAVAILABLE`; a verification of another
 * offer than the one asked about is no verification of it.
 */
export const checkoutChoiceOwnersFromEvidence = (
  evidence: CheckoutChoiceEvidence | undefined,
): CheckoutChoiceOwnerSet => {
  if (evidence === undefined) {
    return unavailableCheckoutChoiceOwners;
  }
  const answer = <A>(request: CheckoutChoiceRequest, value: A) =>
    boundTo(evidence, request) ? Effect.succeed(value) : unavailable;
  return {
    delivery: {
      discover: (request) => answer(request, evidence.delivery),
      verify: (request) => {
        const { selection } = evidence;
        if (selection === undefined) {
          return unavailable;
        }
        return Match.valueTags(selection, {
          RECONFIRM: (stated) => answer(request, stated),
          REFUSED: (stated) => answer(request, stated),
          UNAVAILABLE: (stated) => answer(request, stated),
          VERIFIED: (stated) =>
            stated.offer.offerRef === request.offer.offerRef &&
            stated.offer.offerRevision === request.offer.offerRevision
              ? answer(request, stated)
              : unavailable,
        });
      },
    },
    invoice: { resolve: (request) => answer(request, evidence.invoice) },
    payment: { applicability: (request) => answer(request, evidence.payment) },
    tax: (request) =>
      Effect.succeed(
        boundTo(evidence, request) && evidence.purchaseTax?.chargeRef === request.selection.chargeRef
          ? Option.some(evidence.purchaseTax)
          : Option.none(),
      ),
  };
};
