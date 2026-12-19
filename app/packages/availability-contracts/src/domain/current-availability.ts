import { CATALOG_SEARCH_PRICING_TARGET_LIMIT } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSelectionWithQuantitySchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { DateTime, Option, Schema, SchemaGetter } from 'effect';

/*
 * The public values of Availability's current availability read. A consumer sees the decision and what it rests on,
 * never owner internals; Availability's own domain uses these same declarations.
 */

const nonEmpty = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed());
const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const positiveDecimal = Schema.makeFilter((quantity: { readonly amount: string }) =>
  /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(quantity.amount) && /[1-9]/u.test(quantity.amount)
    ? undefined
    : 'Requested quantity must be a positive exact decimal',
);

/** A canonical UTC instant with millisecond precision, kept as its wire text. */
export const AvailabilityInstantSchema = Schema.toEncoded(
  Schema.String.check(
    Schema.makeFilter((value) => {
      const parsed = DateTime.make(value);
      return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
        ? undefined
        : 'must be a valid canonical UTC instant with millisecond precision';
    }),
  ).pipe(
    Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
      decode: SchemaGetter.transform(DateTime.makeUnsafe),
      encode: SchemaGetter.transform(DateTime.formatIso),
    }),
  ),
);

/** Evidence health is not a fourth business outcome, nor a proven negative promise. */
export const AvailabilityDecisionOutcomeSchema = Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']);

export const AvailabilityDecisionReasonSchema = Schema.Literals([
  'WHOLE_REQUEST_SUPPORTED',
  'INSUFFICIENT_REUSABLE_QUANTITY',
  'INDEPENDENT_SUPPORT_INSUFFICIENT',
  'CURRENT_ZERO',
  'COMPLETE_EMPTY_SET',
  'OWNER_QUALIFICATION_MISMATCH',
  'SET_COMPLETENESS_UNPROVEN',
  'SET_SCOPE_MISMATCH',
  'STALE',
  'INDETERMINATE',
  'UNKNOWN',
  'MISSING',
  'CONFLICT',
  'SOURCE_UNAVAILABLE',
  'SOURCE_COVERAGE_UNCERTAIN',
  'UNRESOLVED_RESERVATION_EFFECT',
  'REUSABLE_QUANTITY_UNPROVEN',
  'POSITION_USABILITY_UNCERTAIN',
  'DUPLICATE_POSITION',
  'POSITION_SCOPE_MISMATCH',
  'OWNER_EVIDENCE_INVALID',
  'SELECTED_AUTHORITY_MISMATCH',
  'SELECTED_AUTHORITY_UNPROVEN',
  'POLICY_DENIED',
  'POLICY_INDETERMINATE',
]);

export const availabilityMaterialOwners = [
  'CATALOG',
  'COMMERCE_PURCHASING_CONTEXT',
  'ASSORTMENT',
  'INVENTORY',
  'AVAILABILITY_POLICY',
] as const;

/** Revisions are provenance; the issuing owner decides whether the represented facts remain usable. */
export const AvailabilityMaterialEvidenceSchema = Schema.Struct({
  businessAt: AvailabilityInstantSchema,
  contractRef: nonEmpty,
  evidenceRef: nonEmpty,
  invalidationConditions: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  observedAt: AvailabilityInstantSchema,
  owner: Schema.Literals(availabilityMaterialOwners),
  sourceRevisionRefs: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  validFrom: AvailabilityInstantSchema,
  validUntil: Schema.optionalKey(AvailabilityInstantSchema),
});

/**
 * Every Availability outcome concerns the general prospective purchase promise: neither an exact destination, a
 * carrier nor fulfillment is assessed.
 */
export const AvailabilityDeliveryBoundarySchema = Schema.Struct({
  carrierAndMethod: Schema.Literal('NOT_ASSESSED'),
  exactDestination: Schema.Literal('NOT_ASSESSED'),
  fulfillmentExecution: Schema.Literal('NOT_ASSESSED'),
  physicalDeliveryPrerequisite: Schema.Literal('NOT_REQUIRED'),
  promiseScope: Schema.Literal('GENERAL_PROSPECTIVE_PURCHASE'),
});

/** Requested use remains explicit; no recent evaluation is implicitly authority for a later use. */
export const AvailabilityUseBoundarySchema = Schema.Struct({
  kind: Schema.Literals(['INFORMATIONAL', 'CHECKOUT_SUBMISSION', 'ORDER_COMMITMENT']),
  requiredAt: AvailabilityInstantSchema,
});

export const AvailabilityRequestedQuantitySchema = Schema.Struct({
  ...CatalogSelectionWithQuantitySchema.fields.quantity.fields,
  unitRef: ProductUnitRefSchema,
});

const channelReference = reference.pipe(Schema.brand('AvailabilityChannelId'), Schema.decodeTo(Schema.String));
const legalEntityReference = reference.pipe(Schema.brand('AvailabilityLegalEntityId'), Schema.decodeTo(Schema.String));
const marketReference = reference.pipe(Schema.brand('AvailabilityMarketId'), Schema.decodeTo(Schema.String));
const tenantReference = reference.pipe(Schema.brand('AvailabilityTenantId'), Schema.decodeTo(Schema.String));

/** What the caller's verified purchasing context was, as owner references only. */
export const AvailabilityDecisionContextSchema = Schema.Struct({
  contextRef: reference,
  contextRevision: reference,
  dimensions: Schema.optionalKey(
    Schema.Struct({
      cartRef: Schema.optionalKey(reference),
      choicesEvidenceRef: Schema.optionalKey(reference),
      locale: Schema.optionalKey(reference),
      ownerRef: reference,
      ownerRevisionRef: reference,
      storefrontRef: Schema.optionalKey(reference),
    }),
  ),
  scope: Schema.Struct({
    channelId: channelReference,
    legalEntityId: legalEntityReference,
    marketId: marketReference,
    tenantId: tenantReference,
  }),
  verificationRef: reference,
});

/** Identifiers request owner resolution; no client proof, context scope or timestamp is trusted. */
export const AvailabilityConsumerRequestSchema = Schema.Struct({
  contextResolutionRef: reference,
  previousResultRef: Schema.optionalKey(reference),
  quantity: AvailabilityRequestedQuantitySchema.check(positiveDecimal),
  representedInBundle: Schema.Boolean,
  requestedUse: AvailabilityUseBoundarySchema.fields.kind,
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
});
export type AvailabilityConsumerRequest = typeof AvailabilityConsumerRequestSchema.Type;

export const AvailabilityConsumerDecisionSchema = Schema.Struct({
  authority: Schema.Literals(['INFORMATIONAL_ONLY', 'CURRENT_EXACT_USE', 'HISTORICAL_ONLY', 'UNPROVEN']),
  currentness: Schema.Literals(['OWNER_VERIFIED_CURRENT', 'INDETERMINATE']),
  deliveryBoundary: AvailabilityDeliveryBoundarySchema,
  evaluatedAt: AvailabilityInstantSchema,
  materialEvidence: Schema.Array(AvailabilityMaterialEvidenceSchema),
  outcome: AvailabilityDecisionOutcomeSchema,
  purchasingContext: AvailabilityDecisionContextSchema,
  quantity: AvailabilityRequestedQuantitySchema,
  reasons: Schema.Array(AvailabilityDecisionReasonSchema),
  reservationProof: Schema.Literal('NOT_PROVIDED'),
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
  useBoundary: AvailabilityUseBoundarySchema,
});
export const AvailabilityConsumerResponseSchema = Schema.Struct({
  bundleDisposition: Schema.Literals(['NOT_REPRESENTED', 'UNCHANGED', 'REPLACEMENT_REQUIRED']),
  currentDecision: AvailabilityConsumerDecisionSchema,
  originalDecision: Schema.optional(AvailabilityConsumerDecisionSchema),
});
export type AvailabilityConsumerResponse = typeof AvailabilityConsumerResponseSchema.Type;

/**
 * One listing page of at most 24 Products names at most this many Catalog Selections, the same bound Catalog sets for
 * one page roster.
 */
export const CURRENT_AVAILABILITY_SET_MAXIMUM = CATALOG_SEARCH_PRICING_TARGET_LIMIT;

const setQuestion = Schema.Struct({
  selection: CatalogSelectionWithQuantitySchema.fields.selection,
  unitRef: ProductUnitRefSchema,
});
const sameSetQuestion = Schema.toEquivalence(setQuestion);
const distinctSetQuestions = Schema.makeFilter(
  (items: readonly (typeof setQuestion.Type)[]) =>
    items.every((item, index) => items.findIndex((other) => sameSetQuestion(item, other)) === index) ||
    'Each Selection and Unit item may appear only once',
);

export const AvailabilitySetRequestSchema = Schema.Struct({
  contextResolutionRef: reference,
  items: Schema.Array(setQuestion).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CURRENT_AVAILABILITY_SET_MAXIMUM),
    distinctSetQuestions,
  ),
});
export type AvailabilitySetRequest = typeof AvailabilitySetRequestSchema.Type;

const stockAmount = Schema.Struct({
  amount: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u)),
  unitRef: ProductUnitRefSchema,
});

const sameUnitRef = (left: typeof ProductUnitRefSchema.Type, right: typeof ProductUnitRefSchema.Type): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

export const AvailabilitySetItemSchema = Schema.Struct({
  ...setQuestion.fields,
  available: Schema.optionalKey(stockAmount),
  state: Schema.Literals(['IN_STOCK', 'OUT_OF_STOCK', 'UNKNOWN']),
}).check(
  Schema.makeFilter(
    ({ available, state, unitRef }) =>
      ((state === 'UNKNOWN') === (available === undefined) &&
        (available === undefined || sameUnitRef(available.unitRef, unitRef))) ||
      'Unknown state carries no available amount, and a proven state carries it in the requested Unit',
  ),
);
export type AvailabilitySetItem = typeof AvailabilitySetItemSchema.Type;

export const AvailabilitySetResponseSchema = Schema.Struct({
  evaluatedAt: AvailabilityInstantSchema,
  items: Schema.Array(AvailabilitySetItemSchema).check(Schema.isMaxLength(CURRENT_AVAILABILITY_SET_MAXIMUM)),
  purchasingContext: AvailabilityDecisionContextSchema,
});
export type AvailabilitySetResponse = typeof AvailabilitySetResponseSchema.Type;
