import { Schema } from 'effect';
import { PickupScopeSchema, PickupInstantSchema, PickupTextSchema } from './pickup.ts';

const ref = PickupTextSchema;
const minor = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
const amount = { amountMinor: minor, currency: Schema.Literal('CZK') };
export const CollectionTargetSchema = Schema.Struct({
  ...PickupScopeSchema.fields,
  ...amount,
  destinationRef: ref,
  destinationRevision: ref,
  kind: Schema.Literals(['HOME', 'PICKUP', 'MERCHANT']),
  offerRef: ref,
  offerRevision: ref,
  purchaseRef: ref,
});
export const MerchantVariantSchema = Schema.Literals(['CASH', 'CARD']);
export const CarrierVariantSchema = Schema.Literals(['CASH', 'CARD', 'APP']);
export const CollectionSelectionSchema = Schema.Union([
  Schema.Struct({
    ...CollectionTargetSchema.fields,
    kind: Schema.Literal('MERCHANT'),
    pickupCapabilityRef: ref,
    variant: MerchantVariantSchema,
  }),
  Schema.Struct({
    ...CollectionTargetSchema.fields,
    kind: Schema.Literals(['HOME', 'PICKUP']),
    variant: CarrierVariantSchema,
  }),
]);
// Authoritative facts are supplied independently of the requested selection.
export const CollectionProofSchema = Schema.Struct({
  authority: Schema.Literals(['CARRIER', 'OPERATOR', 'POS']),
  capabilityEvidenceRef: ref,
  configuredVariants: Schema.Array(CarrierVariantSchema),
  destinationVerified: Schema.Boolean,
  maximumMinor: Schema.optionalKey(minor),
  methodEnabled: Schema.Boolean,
  minimumMinor: Schema.optionalKey(minor),
  selection: CollectionSelectionSchema,
  supportedVariants: Schema.Array(CarrierVariantSchema),
  validFrom: PickupInstantSchema,
  validUntil: PickupInstantSchema,
});
const evidence = { capabilityEvidenceRef: ref };
const cod = { deliveryOfferRef: ref };
const pickup = { pickupCapabilityRef: ref };
const carrier = Schema.Struct({ accountRef: ref, environment: ref, sourceSystem: ref });
const supportedCod = { ...evidence, ...cod, carrier };
const supportedPickup = { ...evidence, ...pickup };
const deniedCod = Schema.TaggedStruct('NOT_SUPPORTED', {
  ...cod,
  reason: Schema.Literals(['OFFER_NOT_CURRENT', 'OFFER_NOT_COD_CAPABLE', 'AMOUNT_OUTSIDE_COD_CONSTRAINTS']),
});
const deniedPickup = Schema.TaggedStruct('NOT_SUPPORTED', {
  ...pickup,
  reason: Schema.Literals([
    'CAPABILITY_NOT_CURRENT',
    'COLLECTION_NOT_SUPPORTED',
    'AMOUNT_OUTSIDE_COLLECTION_CONSTRAINTS',
  ]),
});
export const PaymentCodCapabilitySchema = Schema.Union([Schema.TaggedStruct('SUPPORTED', supportedCod), deniedCod]);
export const PaymentPickupCollectionCapabilitySchema = Schema.Union([
  Schema.TaggedStruct('SUPPORTED', supportedPickup),
  deniedPickup,
]);
export const PaymentEvidenceSchema = Schema.Union([
  PaymentCodCapabilitySchema,
  PaymentPickupCollectionCapabilitySchema,
]);
export const CollectionDecisionSchema = Schema.Union([
  Schema.TaggedStruct('SUPPORTED', { ...supportedCod, validUntil: PickupInstantSchema }),
  Schema.TaggedStruct('SUPPORTED', { ...supportedPickup, validUntil: PickupInstantSchema }),
  deniedCod,
  deniedPickup,
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
export const MerchantOptionsSchema = Schema.Array(
  Schema.Struct({
    method: Schema.Literal('PAY_ON_PICKUP_OR_ON_SITE'),
    variants: Schema.NonEmptyArray(
      Schema.Struct({ pickupCapabilityRef: ref, validUntil: PickupInstantSchema, variant: MerchantVariantSchema }),
    ),
  }),
).check(Schema.isMaxLength(1));
export class CollectionUnavailable extends Schema.TaggedError<CollectionUnavailable>()('CollectionUnavailable', {
  port: Schema.Literals(['DELIVERY_CAPABILITY', 'PICKUP_CAPABILITY']),
}) {}
export type CollectionTarget = typeof CollectionTargetSchema.Type;
export type CollectionSelection = typeof CollectionSelectionSchema.Type;
export type CollectionProof = typeof CollectionProofSchema.Type;
export type CollectionDecision = typeof CollectionDecisionSchema.Type;
export type PaymentEvidence = typeof PaymentEvidenceSchema.Type;
export type MerchantOptions = typeof MerchantOptionsSchema.Type;

const paymentScope = Schema.Struct({
  legalEntityId: PickupScopeSchema.fields.legalEntityId,
  tenantId: PickupScopeSchema.fields.tenantId,
});
const paymentRequest = { amount: Schema.Struct(amount), scope: paymentScope };
export const PaymentCapabilityRequestSchema = Schema.Union([
  Schema.Struct({ ...paymentRequest, ...cod }),
  Schema.Struct({ ...paymentRequest, ...pickup }),
]);
export type PaymentCapabilityRequest = typeof PaymentCapabilityRequestSchema.Type;
