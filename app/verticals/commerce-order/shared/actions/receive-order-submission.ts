// Public contract adapted from the generated commerce.order Action.
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { Schema } from 'effect';
import { AcceptedCommercialSchema } from '../domain/accepted-commercial.ts';
import { AcceptedPurchaseSchema } from '../domain/accepted-purchase.ts';
import { DirectBindingSchema, DirectBundleSchema } from '../domain/direct-order.ts';

const ref = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(256));
const { continuityId, legalEntityId, submissionId, tenantId } = DirectBindingSchema.fields;
const { candidateHash, candidateId, orderCommitmentTime } = DirectBundleSchema.fields;
const { cartId, cartRevision, closedCartRevision, storefrontId } = AcceptedPurchaseSchema.fields;
const { buyer, channel, choices, contacts, deliveryDestination, invoiceRecipient, lines, market } =
  AcceptedPurchaseSchema.fields;
const { configuration, lineId, membership, normalization, packageOption, product, quantity, set, unit, variant } =
  lines.value.fields;
const { delivery, payable, payment, pricing, pricingResultId, pricingResultRevision } = AcceptedCommercialSchema.fields;
const { displayBasis, displayMinor, method, offerId, offerRevision, origin, service } = delivery.members[0].fields;
const { guestEvidenceRef, guestId, kind } = buyer.members[0].fields;
// Attribution may follow submission. A newly resolved Party or Profile never replaces the original Guest.
const purchaser = Schema.Union([
  Schema.Struct({ guestEvidenceRef, guestId, kind }),
  buyer.members[1],
  buyer.members[2],
]);
const { evidence, purpose, recipientId, role } = contacts.value.fields;

// Checkout retains addresses and contacts. The Gate needs its exact references and confirmed
// amounts before the final Tax result exists. No Attempt or Bundle identity exists yet.
export const ConfirmedOrderIntentSchema = Schema.Struct({
  buyer: purchaser,
  candidateHash,
  candidateId,
  cartId,
  cartRevision,
  channel,
  choices,
  closedCartRevision,
  confirmation: Schema.Struct({ evidence, recipientId }),
  contacts: Schema.Array(Schema.Struct({ evidence, purpose, recipientId, role })),
  continuityId,
  currentDecision: Schema.optionalKey(CurrentPricingDecisionRequestSchema),
  delivery: Schema.Union([
    Schema.Null,
    Schema.Struct({
      amount: payable,
      basis: Schema.Literals(['NET', 'GROSS']),
      displayBasis,
      displayMinor,
      method,
      offerId,
      offerRevision,
      origin,
      service,
    }),
  ]),
  destination: Schema.Union([
    deliveryDestination.members[0].fields.evidence,
    deliveryDestination.members[1].fields.evidence,
  ]),
  invoice: invoiceRecipient.fields.evidence,
  legalEntityId,
  lines: Schema.NonEmptyArray(
    Schema.Struct({
      ...pricing.fields.lines.value.fields,
      configuration,
      lineId,
      membership,
      normalization,
      packageOption,
      product,
      quantity,
      set,
      unit,
      variant,
    }),
  ),
  market,
  orderCommitmentTime,
  payable,
  paymentMethod: payment.fields.method,
  paymentMethodId: ref.pipe(Schema.brand('PaymentMethodId')),
  paymentMethodRevision: payment.fields.methodRevision,
  paymentTermId: ref.pipe(Schema.brand('PaymentTermId')),
  paymentTermSemantics: ref,
  pricingResultId,
  pricingResultRevision,
  promotionResultRef: pricing.fields.promotionResultRef,
  storefrontId,
  submissionId,
  tax: payable,
  tenantId,
});
export type ConfirmedOrderIntent = typeof ConfirmedOrderIntentSchema.Type;
export const FrozenOrderSubmissionSchema = Schema.Struct({
  closingRevisionId: ref.pipe(Schema.brand('CartRevisionId')),
  intent: ConfirmedOrderIntentSchema,
  reviewId: ref.pipe(Schema.brand('ReviewId')),
  sourceRevisionId: ref.pipe(Schema.brand('CartRevisionId')),
});
export const ReceiveOrderSubmissionPayloadSchema = Schema.Struct({
  reference: ref,
  submission: FrozenOrderSubmissionSchema,
});
export type ReceiveOrderSubmissionPayload = typeof ReceiveOrderSubmissionPayloadSchema.Type;
const submissionStatus = Schema.Literals(['RECEIVED', 'STOPPED']);
export const ReceiveOrderSubmissionResultSchema = Schema.Union([
  Schema.Struct({ orderCommitmentTime, status: submissionStatus, submissionId }),
  Schema.Struct({
    binding: DirectBindingSchema,
    orderCommitmentTime,
    status: Schema.Literal('ATTEMPT_EXISTS'),
    submissionId,
  }),
]);

/** The Gate supplies the same verified purchase continuity on every lookup, including after reply retention. */
export const SubmissionLookupSchema = Schema.Struct({
  buyer: purchaser,
  cartId,
  cartRevision,
  continuityId,
  legalEntityId,
  reference: ref,
  storefrontId,
  tenantId,
});
export type SubmissionLookup = typeof SubmissionLookupSchema.Type;
// A closed Attempt alone does not establish that compensation finished. Only acceptance
// has a customer-visible identifier, and it is always the original string including leading zeros.
export { SubmissionOutcomeSchema } from '@app/commerce-order-contracts/order-terminal-non-commit';
