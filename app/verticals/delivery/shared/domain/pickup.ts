import { Schema } from 'effect';

export const PickupTextSchema = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200));
const ref = PickupTextSchema;
export const PickupInstantSchema = Schema.Int.check(Schema.isBetween({ maximum: 8_640_000_000_000_000, minimum: 0 }));
const country = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u));
export const PickupScopeSchema = Schema.Struct({
  accountRef: ref,
  channel: Schema.Literals(['B2B', 'B2C']),
  country,
  environment: ref,
  legalEntityId: ref.pipe(Schema.brand('LegalEntityId'), Schema.decodeTo(ref)),
  marketId: ref.pipe(Schema.brand('MarketId'), Schema.decodeTo(ref)),
  methodRef: ref,
  serviceRef: ref,
  sourceSystem: ref,
  storefrontId: ref.pipe(Schema.brand('StorefrontId'), Schema.decodeTo(ref)),
  tenantId: ref.pipe(Schema.brand('TenantId'), Schema.decodeTo(ref)),
});
const pointScope = { ...PickupScopeSchema.fields, kind: Schema.Literals(['PICKUP', 'MERCHANT']) };
const addressText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const postalAddress = Schema.Struct({
  addressLine1: addressText,
  addressLine2: Schema.optionalKey(addressText),
  city: addressText,
  countryCode: country,
  postalCode: addressText,
  region: Schema.optionalKey(addressText),
});
const validity = { validFrom: PickupInstantSchema, validUntil: PickupInstantSchema };
const location = { destinationRef: ref, destinationRevision: ref, postalAddress };
const display = { ...location, displayName: ref, ...validity };
const status = Schema.Literals(['OPEN', 'CLOSED', 'REMOVED']);
// The owner assigns an opaque destinationRef per incarnation. A recycled local code is insufficient.
export const PickupIdentitySchema = Schema.Struct({
  destinationRef: ref,
  incarnationRef: ref,
  originalId: ref.pipe(Schema.brand('OriginalId'), Schema.decodeTo(ref)),
  ownerModuleId: ref.pipe(Schema.brand('OwnerModuleId'), Schema.decodeTo(ref)),
});
const point = Schema.Struct({ ...display, identity: PickupIdentitySchema, safeProviderCorrelation: ref, status });
export const PickupQuerySchema = Schema.Struct({ ...pointScope, area: ref });
export const PickupPageSchema = Schema.Struct({
  query: PickupQuerySchema,
  ...validity,
  availability: Schema.Literals(['AVAILABLE', 'OUTAGE']),
  coverage: Schema.Literals(['COMPLETE', 'PARTIAL']),
  points: Schema.Array(point),
});
export const PickupDirectorySchema = Schema.Struct({
  candidates: Schema.Array(
    Schema.Struct({ ...display, state: Schema.Literals(['CANDIDATE', 'INFORMATION_ONLY', 'CLOSED']) }),
  ),
  complete: Schema.Boolean,
  warning: Schema.optionalKey(Schema.Literal('PROVIDER_UNAVAILABLE')),
});
export const PickupOccurrenceSchema = Schema.Struct({
  configurationRevision: ref,
  occurrenceRef: ref,
  quantity: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u), Schema.isPattern(/[1-9]/u)),
  selectionRef: ref,
  unitOfMeasure: ref,
  variantRef: ref,
});
export const PickupBindingSchema = Schema.Struct({
  ...pointScope,
  destinationRef: ref,
  offerRef: ref,
  offerRevision: ref,
  purchaseRef: ref,
});
export const PickupSelectionSchema = Schema.Struct({
  ...PickupBindingSchema.fields,
  ...location,
  identity: PickupIdentitySchema,
  occurrences: Schema.NonEmptyArray(PickupOccurrenceSchema),
});
export const PickupProofSchema = Schema.Struct({
  binding: PickupBindingSchema,
  checks: Schema.Array(Schema.Struct({ eligible: Schema.Boolean, occurrence: PickupOccurrenceSchema })),
  point,
  ...validity,
});
export const PickupSnapshotSchema = Schema.Struct({
  displayName: ref,
  ownerRevision: ref,
  pickupDestinationRef: Schema.Struct({
    moduleId: ref.pipe(Schema.brand('ModuleId'), Schema.decodeTo(ref)),
    resourceId: ref.pipe(Schema.brand('ResourceId'), Schema.decodeTo(ref)),
    resourceType: Schema.Literal('fulfillment.pickup-destination'),
    tenantId: ref.pipe(Schema.brand('TenantId'), Schema.decodeTo(ref)),
  }),
  postalAddress,
  safeProviderCorrelation: ref,
  validFrom: Schema.toEncoded(Schema.DateTimeUtcFromString),
  validUntil: Schema.toEncoded(Schema.DateTimeUtcFromString),
});
export const PickupVerificationSchema = Schema.Union([
  Schema.TaggedStruct('VERIFIED', { snapshot: PickupSnapshotSchema, validUntil: PickupInstantSchema }),
  Schema.TaggedStruct('RETRY', {}),
  Schema.TaggedStruct('STALE', {}),
  Schema.TaggedStruct('RESELECT', {}),
  Schema.TaggedStruct('RECONFIRM', {}),
  Schema.TaggedStruct('INELIGIBLE', {}),
]);
export type PickupQuery = typeof PickupQuerySchema.Type;
export type PickupPage = typeof PickupPageSchema.Type;
export type PickupDirectory = typeof PickupDirectorySchema.Type;
export type PickupSelection = typeof PickupSelectionSchema.Type;
export type PickupProof = typeof PickupProofSchema.Type;
export type PickupVerification = typeof PickupVerificationSchema.Type;
