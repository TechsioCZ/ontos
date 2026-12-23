import { Schema } from 'effect';

const id = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const tenantId = id.pipe(Schema.brand('DeliveryTenantId'), Schema.decodeTo(id));
const legalEntityId = id.pipe(Schema.brand('DeliveryLegalEntityId'), Schema.decodeTo(id));
const marketId = id.pipe(Schema.brand('DeliveryMarketId'), Schema.decodeTo(id));
const tariffId = id.pipe(Schema.brand('DeliveryTariffId'), Schema.decodeTo(id));
const counterpartyId = id.pipe(Schema.brand('DeliveryCounterpartyId'), Schema.decodeTo(id));
const occurrenceId = id.pipe(Schema.brand('DeliveryOccurrenceId'), Schema.decodeTo(id));
const proofId = id.pipe(Schema.brand('DeliveryProofId'), Schema.decodeTo(id));
const merchandiseProofId = id.pipe(Schema.brand('DeliveryMerchandiseProofId'), Schema.decodeTo(id));
const applicationId = id.pipe(Schema.brand('DeliveryApplicationId'), Schema.decodeTo(id));
const shippingAmountId = id.pipe(Schema.brand('DeliveryShippingAmountId'), Schema.decodeTo(id));
const minor = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const decimal = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^(?:0\.0*[1-9]\d*|[1-9]\d*(?:\.\d+)?)$/u),
);
const basis = Schema.Literals(['NET', 'GROSS']);
const display = Schema.Literals(['NET', 'GROSS', 'FINAL']);
const scope = { legalEntityId, marketId, tenantId };
const target = { country: id, methodRef: id };
const money = { amountBasis: basis, amountMinor: minor, currency: Schema.Literal('CZK') };
export const TariffSchema = Schema.Struct({
  ...scope,
  ...target,
  ...money,
  audience: Schema.Literals(['COMMON', 'B2B']),
  bandRef: Schema.optionalKey(id),
  revision,
  tariffId,
  validFrom: Schema.Int,
  validUntil: Schema.Int,
}).check(Schema.makeFilter((t) => t.validFrom < t.validUntil || 'Empty tariff period'));
export type Tariff = typeof TariffSchema.Type;
export const ChargePurchaseSchema = Schema.Struct({
  ...scope,
  cartRevision: id,
  channel: Schema.Literals(['B2B', 'B2C']),
  counterpartyId: Schema.optionalKey(counterpartyId),
  purchaseRef: id,
});
const evidence = { purchase: ChargePurchaseSchema, revision: id, sourceRef: id, validUntil: Schema.Int };
const occurrence = Schema.Struct({
  occurrenceId,
  quantity: decimal,
  requestedQuantity: decimal,
  unitRef: id,
  weight: Schema.optionalKey(Schema.Struct({ kgPerUnit: decimal, unitRef: id })),
});
const occurrences = Schema.NonEmptyArray(occurrence);
const service = Schema.Struct({
  ...evidence,
  ...target,
  bandRef: Schema.optionalKey(id),
  kind: Schema.Literals(['FIXED', 'WEIGHT']),
  status: Schema.Literals(['SUPPORTED', 'LIMIT_EXCEEDED', 'UNVERIFIED']),
  weightKg: Schema.optionalKey(decimal),
});
const goods = Schema.Struct({
  ...evidence,
  buyerVatPayer: Schema.optionalKey(Schema.Boolean),
  displayBasis: display,
  sellerVatPayer: Schema.Boolean,
});
const presentation = { displayBasis: display, displayMinor: minor };
const tax = Schema.Struct({
  ...evidence,
  ...presentation,
  affectedOccurrenceIds: Schema.NonEmptyArray(occurrenceId),
  tariff: TariffSchema,
});
const offer = { offerRef: id, ownerRevision: id, validUntil: Schema.Int };
export const SelectedOfferSchema = Schema.Struct({
  ...offer,
  evidenceRef: id,
  methodRef: id,
  purchase: ChargePurchaseSchema,
});
/** Server-side observations only. The caller authenticates owner facts and binds the offer revision to the destination. */
export const ChargeInputSchema = Schema.Struct({
  ...target,
  ...offer,
  b2bVerified: Schema.Boolean,
  goods: Schema.optionalKey(goods),
  now: Schema.Int,
  occurrences,
  purchase: ChargePurchaseSchema,
  service,
  tariffs: Schema.Array(TariffSchema),
  tax: Schema.optionalKey(tax),
});
export type ChargeInput = typeof ChargeInputSchema.Type;
export const PricedChargeSchema = Schema.TaggedStruct('PRICED', {
  ...money,
  ...presentation,
  goods,
  occurrences,
  selectedOffer: SelectedOfferSchema,
  service,
  tariff: TariffSchema,
  tax: Schema.optionalKey(tax),
  validUntil: Schema.Int,
});
export type PricedCharge = typeof PricedChargeSchema.Type;
const unavailable = Schema.TaggedStruct('UNAVAILABLE', {
  reason: Schema.Literals([
    'INVALID_INPUT',
    'SERVICE_UNVERIFIED',
    'WEIGHT_UNKNOWN',
    'BAND_UNVERIFIED',
    'BAND_GAP',
    'B2B_UNVERIFIED',
    'TARIFF_MISSING',
    'TARIFF_CONFLICT',
    'GOODS_UNVERIFIED',
    'BUYER_STATUS_UNKNOWN',
    'BASIS_CONFLICT',
    'TAX_UNVERIFIED',
    'OFFER_CHANGED',
    'PROMOTION_UNVERIFIED',
  ]),
});
const excluded = Schema.TaggedStruct('EXCLUDED', { reason: Schema.Literal('LIMIT_EXCEEDED') });
export const ChargeResultSchema = Schema.Union([PricedChargeSchema, unavailable, excluded]);
export type ChargeResult = typeof ChargeResultSchema.Type;
const promotion = Schema.Struct({
  application: Schema.optionalKey(
    Schema.Struct({
      applicationId,
      benefit: Schema.Literal('FREE_SHIPPING'),
      promotionRef: id,
      voucherRef: Schema.optionalKey(id),
    }),
  ),
  delivery: SelectedOfferSchema,
  merchandiseProofId,
  outcome: Schema.Literals(['APPLIED', 'PROVEN_NONE']),
  proofId,
  stage: Schema.Literal('SHIPPING'),
  validUntil: Schema.Int,
});
const sourceRef = Schema.Struct({ revision, shippingAmountId });
export const AdoptionInputSchema = Schema.Struct({
  ...sourceRef.fields,
  current: ChargeInputSchema,
  merchandiseProofId: Schema.optionalKey(merchandiseProofId),
  promotion: Schema.optionalKey(promotion),
  promotionRequired: Schema.Boolean,
  selected: PricedChargeSchema,
});
export type AdoptionInput = typeof AdoptionInputSchema.Type;
export const ShippingHandoffSchema = Schema.Struct({
  purchase: Schema.Struct({ shippingSourceRef: sourceRef }),
  shipping: Schema.Struct({
    affectedOccurrenceIds: Schema.NonEmptyArray(occurrenceId),
    source: Schema.TaggedStruct('CURRENT', {
      amount: Schema.Struct({
        amount: Schema.Struct({ denominator: Schema.String, numerator: Schema.String }),
        amountBasis: basis,
        currency: Schema.Literal('CZK'),
      }),
      shippingSourceRef: sourceRef,
    }),
  }),
});
export const AdoptionResultSchema = Schema.Union([
  unavailable,
  excluded,
  Schema.TaggedStruct('CURRENT', {
    ...ShippingHandoffSchema.fields,
    ...money,
    ...presentation,
    promotion: Schema.optionalKey(promotion),
    selected: PricedChargeSchema,
    validUntil: Schema.Int,
  }),
]);
export type AdoptionResult = typeof AdoptionResultSchema.Type;
