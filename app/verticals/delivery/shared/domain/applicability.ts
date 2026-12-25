import { Schema } from 'effect';
import { PickupSnapshotSchema } from './pickup.ts';

const ref = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1));
const decimal = Schema.String.check(
  Schema.isMaxLength(1000),
  Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u),
  Schema.isPattern(/[1-9]/u),
);
const measure = Schema.Struct({ unit: ref, value: decimal });
const scope = {
  channel: Schema.Literals(['B2B', 'B2C']),
  legalEntityId: ref.pipe(Schema.brand('LegalEntityId'), Schema.decodeTo(ref)),
  marketId: ref.pipe(Schema.brand('MarketId'), Schema.decodeTo(ref)),
  storefrontId: ref.pipe(Schema.brand('StorefrontId'), Schema.decodeTo(ref)),
  tenantId: ref.pipe(Schema.brand('TenantId'), Schema.decodeTo(ref)),
};
const proof = { revision: ref, sourceRef: ref, validUntil: Schema.Int };
const state = Schema.Literals(['CURRENT', 'STALE', 'CONFLICT', 'UNAVAILABLE', 'UNVERIFIABLE']);
const binding = { cartRef: ref, cartRevision: ref, contextRef: ref, purchaseRef: ref };
const dimensions = Schema.Struct({ height: decimal, length: decimal, unit: ref, width: decimal });
const occurrence = Schema.Struct({
  availability: measure,
  catalog: Schema.Struct({
    ...proof,
    conversionRef: Schema.optionalKey(ref),
    reason: Schema.optionalKey(ref),
    selectionRef: ref,
  }),
  catalogSelectionIdentity: ref,
  occurrenceRef: ref,
  package: Schema.optionalKey(Schema.Struct({ contentRevision: ref, optionRef: ref })),
  pricing: measure,
  requested: measure,
  resulting: measure,
  selectionRef: ref,
  setCompositionRevision: Schema.optionalKey(ref),
  variantRef: ref,
  weight: Schema.optionalKey(
    Schema.Struct({
      ...proof,
      amount: measure,
      meaning: Schema.Literals(['TRANSPORT', 'NET']),
      perUnit: ref,
      selectionRef: ref,
      state,
    }),
  ),
});
export const PurchaseSchema = Schema.Struct({
  ...scope,
  ...binding,
  ...proof,
  actor: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal('PRINCIPAL'),
      principalId: ref.pipe(Schema.brand('PrincipalId'), Schema.decodeTo(ref)),
      subjectId: ref.pipe(Schema.brand('SubjectId'), Schema.decodeTo(ref)),
    }),
    Schema.Struct({
      continuityVerified: Schema.Literal(true),
      guestContextRef: ref,
      guestId: ref.pipe(Schema.brand('GuestId'), Schema.decodeTo(ref)),
      kind: Schema.Literal('GUEST'),
    }),
  ]),
  cartRevisionId: Schema.String.check(Schema.isUUID()).pipe(
    Schema.brand('CartRevisionId'),
    Schema.decodeTo(Schema.String),
  ),
  contextRevision: ref,
  finalCandidate: Schema.optionalKey(Schema.Struct({ ...binding, candidateRef: ref })),
  occurrences: Schema.NonEmptyArray(occurrence),
  preparation: Schema.Literal('VERIFIED'),
  priceMode: Schema.Struct({ ...binding, ...proof, mode: Schema.Literals(['NET', 'GROSS', 'FINAL']), state }),
  shipment: Schema.optionalKey(
    Schema.Struct({
      ...binding,
      ...proof,
      dimensions: Schema.optionalKey(dimensions),
      meaning: Schema.Literal('PACKED_SHIPMENT'),
      state,
      weight: Schema.optionalKey(measure),
    }),
  ),
  state,
});
const kind = Schema.Literals(['HOME', 'PICKUP', 'MERCHANT']);
export const DestinationSchema = Schema.Struct({
  country: ref,
  destinationRef: Schema.optionalKey(ref),
  kind,
  postalCode: Schema.optionalKey(ref),
  postalIdentity: Schema.optionalKey(ref),
  ...proof,
  pickup: Schema.optionalKey(PickupSnapshotSchema),
  point: Schema.optionalKey(
    Schema.Struct({ compatible: Schema.Boolean, locationRef: ref, providerRef: ref, serviceRef: ref }),
  ),
  proposedCarrierRef: Schema.optionalKey(ref),
  proposedMethodRef: Schema.optionalKey(ref),
  state: Schema.Literals(['CURRENT', 'CANDIDATE', 'INVALID', 'UNAVAILABLE', 'STALE', 'CONFLICT', 'UNVERIFIABLE']),
});
export const MethodSchema = Schema.Struct({
  enabled: Schema.Boolean,
  kind,
  methodRef: ref,
  serviceRef: ref,
  ...proof,
  countries: Schema.Array(ref),
  excludedSelections: Schema.Array(ref),
  excludedVariants: Schema.Array(ref),
  geography: Schema.Struct({
    ...proof,
    authority: Schema.Literals(['CARRIER', 'AUTHORIZED_CONFIGURATION']),
    carrierProvidesRules: Schema.Boolean,
    destinationRefs: ref.pipe(Schema.Array, Schema.optionalKey),
    postalCodes: ref.pipe(Schema.Array, Schema.optionalKey),
    requirement: Schema.Literals(['COUNTRY', 'POSTAL', 'EXACT']),
    serviceRef: ref,
    state,
  }),
  locationRef: Schema.optionalKey(ref),
  maxPackedDimensions: Schema.optionalKey(dimensions),
  maxPackedWeight: Schema.optionalKey(measure),
  prepaymentOnly: Schema.Boolean,
  providerRef: Schema.optionalKey(ref),
  quantityLimits: Schema.Array(Schema.Struct({ maximum: measure, variantRef: ref })),
  scopes: Schema.Array(Schema.Struct(scope)),
  state,
  transportWeightUnit: Schema.optionalKey(ref),
});
export type Purchase = typeof PurchaseSchema.Type;
export type Destination = typeof DestinationSchema.Type;
export type Method = typeof MethodSchema.Type;
