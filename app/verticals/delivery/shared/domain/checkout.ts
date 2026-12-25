import { SavedAddressViewRefSchema } from '@app/commerce-customer-context-contracts/domain/customer-profile-ref';
import { Schema } from 'effect';
import { SelectedOfferSchema, ShippingHandoffSchema } from './charge.ts';
import { PickupSnapshotSchema, PickupTextSchema } from './pickup.ts';

const ref = PickupTextSchema;
const money = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identity = { methodRef: ref, offerRef: ref, offerRevision: ref, validUntil: Schema.Int };
const purchase = { cartRef: ref, cartRevision: ref, purchaseRef: ref };
const candidateRef = Schema.optionalKey(ref);
const selection = Schema.Struct(identity);
const request = {
  ...purchase,
  candidateHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  candidateRef,
  cartRevisionId: Schema.optionalKey(
    Schema.String.check(Schema.isUUID()).pipe(Schema.brand('CartRevisionId'), Schema.decodeTo(Schema.String)),
  ),
  contextRef: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300)),
  destinationChoice: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal('SAVED_ADDRESS'),
        pickupDestinationRef: Schema.optionalKey(Schema.Never),
        postalAddress: Schema.optionalKey(Schema.Never),
        savedAddressRef: SavedAddressViewRefSchema,
      }),
      Schema.Struct({
        kind: Schema.Literals(['PICKUP', 'MERCHANT']),
        pickupDestinationRef: PickupSnapshotSchema.fields.pickupDestinationRef,
        postalAddress: Schema.optionalKey(Schema.Never),
        savedAddressRef: Schema.optionalKey(Schema.Never),
      }),
      Schema.Struct({
        choiceEvidenceRef: ref,
        kind: Schema.optionalKey(Schema.Literal('ONE_TIME')),
        pickupDestinationRef: Schema.optionalKey(Schema.Never),
        postalAddress: PickupSnapshotSchema.fields.postalAddress,
        savedAddressRef: Schema.optionalKey(Schema.Never),
      }),
    ]),
  ),
};
export const CheckoutRequestSchema = Schema.Union([
  Schema.TaggedStruct('DISCOVER', request),
  Schema.TaggedStruct('VERIFY_PRICE', { ...request, selection }),
  Schema.TaggedStruct('SELECT', { ...request, selection }),
  Schema.TaggedStruct('VERIFY', { ...request, chargeRef: ref, selection }),
]);
export type CheckoutRequest = typeof CheckoutRequestSchema.Type;
const price = {
  amountBasis: Schema.Literals(['NET', 'GROSS']),
  amountMinor: money,
  currency: Schema.Literal('CZK'),
  displayBasis: Schema.Literals(['NET', 'GROSS', 'FINAL']),
  displayMinor: money,
};
export const OfferSchema = Schema.Struct({
  ...identity,
  ...price,
  destinationRef: ref,
  destinationRevision: ref,
  kind: Schema.Literals(['HOME', 'PICKUP', 'MERCHANT']),
  language: ref,
  prepaymentOnly: Schema.Boolean,
  requiresPhone: Schema.Boolean,
  serviceRef: ref,
  shortName: ref,
});
export type Offer = typeof OfferSchema.Type;
const issue = Schema.Struct({
  methodRef: ref,
  reason: Schema.Literals([
    'DESTINATION',
    'SHIPMENT',
    'PRODUCT',
    'PURCHASE',
    'PAYMENT',
    'TRANSPORT_WEIGHT',
    'SCOPE',
    'SERVICE',
    'PICKUP',
    'TARIFF_MISSING',
    'TARIFF_CONFLICT',
    'BAND_GAP',
    'BAND_UNVERIFIED',
    'WEIGHT_UNKNOWN',
    'SERVICE_UNVERIFIED',
    'B2B_UNVERIFIED',
    'GOODS_UNVERIFIED',
    'BUYER_STATUS_UNKNOWN',
    'BASIS_CONFLICT',
    'TAX_UNVERIFIED',
    'OFFER_CHANGED',
    'PROMOTION_UNVERIFIED',
    'INVALID_INPUT',
    'LIMIT_EXCEEDED',
  ]),
  status: Schema.Literals(['RESTRICTED', 'MISSING_INPUT', 'CONFLICT', 'STALE', 'UNAVAILABLE', 'UNVERIFIABLE']),
});
export type MethodIssue = typeof issue.Type;
export const DeliveryTermsSchema = Schema.Struct({
  ...purchase,
  candidateRef,
  ...ShippingHandoffSchema.fields,
  ...price,
  carrierRef: Schema.optionalKey(ref),
  chargeRef: ref,
  collectionTermsRef: ref,
  entitlementRef: Schema.optionalKey(ref),
  offer: OfferSchema,
  pickup: Schema.optionalKey(PickupSnapshotSchema),
  promotionProofRef: Schema.optionalKey(ref),
  tariffRef: ref,
  tariffRevision: Schema.Int,
  validUntil: Schema.Int,
});
export type DeliveryTerms = typeof DeliveryTermsSchema.Type;
export const CheckoutResponseSchema = Schema.Union([
  Schema.TaggedStruct('DISCOVERY', {
    complete: Schema.Boolean,
    inventoryRevision: ref,
    issues: Schema.Array(issue),
    offers: Schema.Array(OfferSchema),
  }),
  Schema.TaggedStruct('DELIVERY_NOT_REQUIRED', { ...purchase, candidateRef, evidenceRef: ref, validUntil: Schema.Int }),
  Schema.TaggedStruct('PRICE_VERIFIED', { delivery: SelectedOfferSchema, observedAt: Schema.Int, offer: OfferSchema }),
  Schema.TaggedStruct('SELECTED', { terms: DeliveryTermsSchema }),
  Schema.TaggedStruct('VERIFIED', { terms: DeliveryTermsSchema }),
  Schema.TaggedStruct('RECONFIRM', { offer: OfferSchema, terms: Schema.optionalKey(DeliveryTermsSchema) }),
  Schema.TaggedStruct('BLOCKED', {
    issue: Schema.optionalKey(issue),
    reason: Schema.Literals([
      'MISMATCH',
      'EXPIRED',
      'RESELECT',
      'UNAVAILABLE',
      'MISSING_INPUT',
      'CONFLICT',
      'RESTRICTED',
      'STALE',
      'UNVERIFIABLE',
      'PROMOTION_UNVERIFIED',
    ]),
  }),
]);
export type CheckoutResponse = typeof CheckoutResponseSchema.Type;
