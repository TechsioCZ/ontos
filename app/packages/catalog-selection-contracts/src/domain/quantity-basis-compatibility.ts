import { Match, Schema } from 'effect';

import {
  CATALOG_PRICING_QUESTIONS_MAXIMUM,
  CatalogQuantityBasisSchema,
  CatalogQuantityHandoffReadySchema,
} from './catalog-quantity-handoff.ts';
import { CatalogResourceRefSchema, CatalogRevisionInstantSchema } from './catalog-resource-reference.ts';
import { sameCatalogRevisionReference } from './catalog-revision-reference.ts';
import { CatalogSelectionRevisionSchema, CatalogSelectionSchema } from './catalog-selection.ts';
import {
  CatalogUnitConversionEvidenceSchema,
  catalogUnitConversionProves,
} from './catalog-unit-conversion-evidence.ts';

const positiveDecimalPattern = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;
const catalogModuleId = 'commerce.catalog';
export const CatalogQuantityAmountSchema = Schema.String.check(
  Schema.isPattern(positiveDecimalPattern),
  Schema.isMaxLength(256),
  Schema.isTrimmed(),
  Schema.makeFilter((value) => {
    const [whole = '', fraction = ''] = value.split('.');
    return BigInt(`${whole}${fraction}`) > 0n ? undefined : 'Quantity must be positive';
  }),
);

export const CatalogQuantityBasisCompatibilityEndpointSchema = Schema.Struct({
  quantity: CatalogQuantityAmountSchema,
  quantityBasis: CatalogQuantityBasisSchema,
});
export type CatalogQuantityBasisCompatibilityEndpoint = typeof CatalogQuantityBasisCompatibilityEndpointSchema.Type;

/** Whether the quantities one prepared handoff is priced in share its Product Unit basis. */
export const QuantityBasisCompatibilityQuestionSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  handoff: CatalogQuantityHandoffReadySchema,
  price: CatalogQuantityBasisCompatibilityEndpointSchema,
  tier: Schema.optionalKey(CatalogQuantityBasisCompatibilityEndpointSchema),
}).check(
  Schema.makeFilter(({ effectiveAt, handoff }) =>
    effectiveAt === handoff.evidence.assessedAt
      ? undefined
      : 'Compatibility effectiveAt must bind the exact prepared Quantity handoff',
  ),
  Schema.makeFilter(({ handoff, price, tier }) => {
    const { tenantId } = handoff.selection.productRef;
    const bases = [price.quantityBasis, tier?.quantityBasis].filter(
      (basis): basis is typeof CatalogQuantityBasisSchema.Type => basis !== undefined,
    );
    return bases.every(({ targetRef, unitRef }) => targetRef.tenantId === tenantId && unitRef.tenantId === tenantId)
      ? undefined
      : 'Quantity-basis compatibility request must stay inside the trusted Tenant';
  }),
);

export type QuantityBasisCompatibilityQuestion = typeof QuantityBasisCompatibilityQuestionSchema.Type;

export const QuantityBasisCompatibilityRequestSchema = Schema.Struct({
  questions: Schema.Array(QuantityBasisCompatibilityQuestionSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CATALOG_PRICING_QUESTIONS_MAXIMUM),
  ),
});

export const CatalogQuantityBasisCompatibilityEndpointsSchema = Schema.Struct({
  price: CatalogQuantityBasisCompatibilityEndpointSchema,
  purchase: CatalogQuantityBasisCompatibilityEndpointSchema,
  requested: CatalogQuantityBasisCompatibilityEndpointSchema,
  tier: Schema.optionalKey(CatalogQuantityBasisCompatibilityEndpointSchema),
});
export type CatalogQuantityBasisCompatibilityEndpoints = typeof CatalogQuantityBasisCompatibilityEndpointsSchema.Type;

export const CatalogQuantityBasisEndpointRoleSchema = Schema.Literals(['REQUESTED', 'PURCHASE', 'PRICE', 'TIER']);
export type CatalogQuantityBasisEndpointRole = typeof CatalogQuantityBasisEndpointRoleSchema.Type;
export const CatalogQuantityBasisConversionStepSchema = Schema.Struct({
  conversion: CatalogUnitConversionEvidenceSchema,
  from: CatalogQuantityBasisEndpointRoleSchema,
  fromQuantity: CatalogQuantityAmountSchema,
  to: CatalogQuantityBasisEndpointRoleSchema,
  toQuantity: CatalogQuantityAmountSchema,
});

const physicalUnitRevision = CatalogSelectionRevisionSchema.check(
  Schema.makeFilter(({ resourceRef }) =>
    resourceRef.resourceType === 'commerce.catalog.unit'
      ? undefined
      : 'Product Unit mapping must name an exact physical Catalog Unit revision',
  ),
);
export const CatalogProductUnitPhysicalMappingEvidenceSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  observedAt: CatalogRevisionInstantSchema,
  ownerModuleId: Schema.Literal(catalogModuleId),
  ownerRevision: CatalogQuantityHandoffReadySchema.fields.ownerRevision,
  physicalUnitRevision,
  productUnitBasis: CatalogQuantityBasisSchema,
  role: CatalogQuantityBasisEndpointRoleSchema,
  source: Schema.Literal('CATALOG_OWNER_CURRENT_READ'),
}).check(
  Schema.makeFilter(({ productUnitBasis }) =>
    productUnitBasis.unitRef.resourceType === 'commerce.catalog.product-unit'
      ? undefined
      : 'Physical mapping evidence must start from an exact Product Unit rule basis',
  ),
);
export type CatalogProductUnitPhysicalMappingEvidence = typeof CatalogProductUnitPhysicalMappingEvidenceSchema.Type;

const sameQuantityBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);
const sameResourceRef = Schema.toEquivalence(CatalogResourceRefSchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameQuantity = (left: string, right: string): boolean => {
  const [leftWhole = '', leftFraction = ''] = left.split('.');
  const [rightWhole = '', rightFraction = ''] = right.split('.');
  return (
    BigInt(`${leftWhole}${leftFraction}`) * 10n ** BigInt(rightFraction.length) ===
    BigInt(`${rightWhole}${rightFraction}`) * 10n ** BigInt(leftFraction.length)
  );
};
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const ownerReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());

export const CatalogQuantityBasisCompatibilityGenerationSchema = ownerReference.pipe(
  Schema.brand('CatalogQuantityBasisCompatibilityGeneration'),
  Schema.decodeTo(Schema.String),
);

export const CatalogQuantityBasisCompatibilityPredicateSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  price: CatalogQuantityBasisCompatibilityEndpointSchema,
  requestedQuantity: CatalogQuantityAmountSchema,
  requestedQuantityBasis: CatalogQuantityBasisSchema,
  requestedUnitRef: CatalogResourceRefSchema,
  selection: CatalogSelectionSchema,
  tier: Schema.optionalKey(CatalogQuantityBasisCompatibilityEndpointSchema),
});

export const CatalogQuantityBasisCompatibilityCurrentnessEvidenceSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  generation: CatalogQuantityBasisCompatibilityGenerationSchema,
  observedAt: CatalogRevisionInstantSchema,
  predicateRef: ownerReference,
  revalidatedAt: CatalogRevisionInstantSchema,
  validUntil: Schema.optionalKey(CatalogRevisionInstantSchema),
  verificationMode: Schema.Literal('OWNER_CURRENT_QUANTITY_REVALIDATED'),
}).check(
  Schema.makeFilter(({ effectiveAt, observedAt, revalidatedAt, validUntil }) =>
    effectiveAt <= observedAt && observedAt <= revalidatedAt && (validUntil === undefined || revalidatedAt < validUntil)
      ? undefined
      : 'Catalog Quantity-basis Currentness must preserve evaluation, observation, revalidation, and validity order',
  ),
);

export const CatalogQuantityBasisCompatibilityVerificationReceiptSchema = Schema.Struct({
  generation: CatalogQuantityBasisCompatibilityGenerationSchema,
  issuedAt: CatalogRevisionInstantSchema,
  ownerModuleId: Schema.Literal(catalogModuleId),
  ownerRevision: CatalogQuantityHandoffReadySchema.fields.ownerRevision,
  predicate: CatalogQuantityBasisCompatibilityPredicateSchema,
  predicateRef: ownerReference,
  verificationRef: ownerReference,
});

const CatalogQuantityBasisOwnerEvidenceSchema = Schema.Struct({
  completeness: CatalogQuantityHandoffReadySchema.fields.completeness,
  currentness: Schema.Struct({
    observedAt: CatalogQuantityHandoffReadySchema.fields.evidence.fields.assessedAt,
    ownerRevision: CatalogQuantityHandoffReadySchema.fields.ownerRevision,
    status: Schema.Literal('CURRENT'),
    validUntil: Schema.optionalKey(CatalogQuantityHandoffReadySchema.fields.evidence.fields.validUntil),
  }),
  currentnessEvidence: CatalogQuantityBasisCompatibilityCurrentnessEvidenceSchema,
  effectiveAt: CatalogRevisionInstantSchema,
  equivalentSelectionKey: CatalogQuantityHandoffReadySchema.fields.equivalentSelectionKey,
  generation: CatalogQuantityBasisCompatibilityGenerationSchema,
  hierarchyRevision: CatalogQuantityHandoffReadySchema.fields.hierarchyRevision,
  observedAt: CatalogQuantityHandoffReadySchema.fields.evidence.fields.assessedAt,
  ownerModuleId: Schema.Literal(catalogModuleId),
  ownerRevision: CatalogQuantityHandoffReadySchema.fields.ownerRevision,
  requestedOwnerRevision: CatalogQuantityHandoffReadySchema.fields.ownerRevision,
  requestedQuantity: CatalogQuantityAmountSchema,
  requestedQuantityBasis: CatalogQuantityBasisSchema,
  requestedUnitRef: CatalogResourceRefSchema,
  selection: CatalogSelectionSchema,
  source: Schema.Literal('CATALOG_OWNER_CURRENT_READ'),
  verificationReceipt: CatalogQuantityBasisCompatibilityVerificationReceiptSchema,
}).check(
  Schema.makeFilter(
    ({
      completeness,
      currentness,
      currentnessEvidence,
      effectiveAt,
      generation,
      observedAt,
      ownerRevision,
      verificationReceipt,
    }) =>
      completeness.scope.kind === 'EXACT_PREDICATE' &&
      completeness.scope.predicateRef === currentnessEvidence.predicateRef &&
      completeness.scope.predicateRef === verificationReceipt.predicateRef &&
      completeness.observedAt === observedAt &&
      completeness.ownerRevision === ownerRevision &&
      currentness.observedAt === observedAt &&
      currentness.ownerRevision === ownerRevision &&
      currentness.validUntil === completeness.nextApplicabilityBoundary &&
      currentnessEvidence.effectiveAt === effectiveAt &&
      currentnessEvidence.generation === generation &&
      currentnessEvidence.observedAt === observedAt &&
      currentnessEvidence.revalidatedAt === verificationReceipt.issuedAt &&
      currentnessEvidence.validUntil === currentness.validUntil &&
      generation === ownerRevision
        ? undefined
        : 'Catalog Quantity-basis owner evidence must bind one exact owner predicate, generation, and Current interval',
  ),
  Schema.makeFilter(
    ({
      effectiveAt,
      generation,
      ownerRevision,
      requestedQuantity,
      requestedQuantityBasis,
      requestedUnitRef,
      selection,
      verificationReceipt,
    }) =>
      verificationReceipt.generation === generation &&
      verificationReceipt.ownerRevision === ownerRevision &&
      verificationReceipt.predicate.effectiveAt === effectiveAt &&
      verificationReceipt.predicate.requestedQuantity === requestedQuantity &&
      sameQuantityBasis(verificationReceipt.predicate.requestedQuantityBasis, requestedQuantityBasis) &&
      sameResourceRef(verificationReceipt.predicate.requestedUnitRef, requestedUnitRef) &&
      sameSelection(verificationReceipt.predicate.selection, selection)
        ? undefined
        : 'Catalog Quantity-basis verification receipt must bind the exact prepared Quantity predicate',
  ),
);
const evidenceFields = CatalogQuantityBasisOwnerEvidenceSchema.fields;
const ownerEvidenceFilter = Schema.makeFilter((value) =>
  Schema.is(CatalogQuantityBasisOwnerEvidenceSchema)(value)
    ? undefined
    : 'Catalog Quantity-basis response must retain coherent owner verification evidence',
);

export const CatalogQuantityBasisNoConversionRequiredSchema = Schema.Struct({
  ...evidenceFields,
  endpoints: CatalogQuantityBasisCompatibilityEndpointsSchema,
  outcome: Schema.Literal('NO_CONVERSION_REQUIRED'),
}).check(
  ownerEvidenceFilter,
  Schema.makeFilter(({ endpoints }) => {
    const candidates = [endpoints.requested, endpoints.purchase, endpoints.price, endpoints.tier].filter(
      (endpoint): endpoint is CatalogQuantityBasisCompatibilityEndpoint => endpoint !== undefined,
    );
    const [first, ...rest] = candidates;
    return first !== undefined &&
      rest.every(({ quantityBasis }) => sameQuantityBasis(first.quantityBasis, quantityBasis))
      ? undefined
      : 'No-conversion evidence requires one exact Catalog Product Unit rule basis';
  }),
);
export const CatalogQuantityBasisCompatibleConversionSchema = Schema.Struct({
  ...evidenceFields,
  endpoints: CatalogQuantityBasisCompatibilityEndpointsSchema,
  mappings: Schema.Array(CatalogProductUnitPhysicalMappingEvidenceSchema).check(
    Schema.isMinLength(2),
    Schema.makeFilter((mappings) =>
      new Set(mappings.map(({ role }) => role)).size === mappings.length
        ? undefined
        : 'Physical Unit mappings must have unique endpoint roles',
    ),
  ),
  outcome: Schema.Literal('COMPATIBLE_CONVERSION'),
  steps: Schema.Array(CatalogQuantityBasisConversionStepSchema).check(Schema.isMinLength(1)),
}).check(
  ownerEvidenceFilter,
  Schema.makeFilter(({ effectiveAt, endpoints, mappings, observedAt, ownerRevision, steps }) => {
    const endpointFor = (role: CatalogQuantityBasisEndpointRole) =>
      Match.value(role).pipe(
        Match.when('REQUESTED', () => endpoints.requested),
        Match.when('PURCHASE', () => endpoints.purchase),
        Match.when('PRICE', () => endpoints.price),
        Match.when('TIER', () => endpoints.tier),
        Match.exhaustive,
      );
    return steps.every(({ conversion, from, fromQuantity, to, toQuantity }) => {
      const fromEndpoint = endpointFor(from);
      const toEndpoint = endpointFor(to);
      const fromMapping = mappings.find(({ role }) => role === from);
      const toMapping = mappings.find(({ role }) => role === to);
      return (
        fromEndpoint !== undefined &&
        toEndpoint !== undefined &&
        fromMapping !== undefined &&
        toMapping !== undefined &&
        from !== to &&
        sameQuantityBasis(fromEndpoint.quantityBasis, fromMapping.productUnitBasis) &&
        sameQuantityBasis(toEndpoint.quantityBasis, toMapping.productUnitBasis) &&
        sameCatalogRevisionReference(fromMapping.physicalUnitRevision, conversion.from) &&
        sameCatalogRevisionReference(toMapping.physicalUnitRevision, conversion.to) &&
        fromMapping.effectiveAt === effectiveAt &&
        toMapping.effectiveAt === effectiveAt &&
        fromMapping.observedAt === observedAt &&
        toMapping.observedAt === observedAt &&
        fromMapping.ownerRevision === ownerRevision &&
        toMapping.ownerRevision === ownerRevision &&
        conversion.observedAt === observedAt &&
        (from !== 'PURCHASE' || to !== 'PRICE' || sameQuantity(fromQuantity, endpoints.purchase.quantity)) &&
        catalogUnitConversionProves(conversion, conversion.from, conversion.to, fromQuantity, toQuantity)
      );
    })
      ? undefined
      : 'Every conversion step requires exact owner-issued Product Unit to physical Unit mappings';
  }),
);
export const CatalogQuantityBasisIncompatibleSchema = Schema.Struct({
  ...evidenceFields,
  outcome: Schema.Literal('INCOMPATIBLE'),
  reason,
}).check(ownerEvidenceFilter);
export const CatalogQuantityBasisInvalidSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  outcome: Schema.Literal('INVALID'),
  reason,
});
export const CatalogQuantityBasisUnavailableSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  outcome: Schema.Literal('UNAVAILABLE'),
  reason,
  retryable: Schema.Boolean,
});
export const CatalogQuantityBasisUnverifiableSchema = Schema.Union([
  Schema.Struct({
    ...evidenceFields,
    outcome: Schema.Literal('UNVERIFIABLE'),
    reason,
  }).check(ownerEvidenceFilter),
  Schema.Struct({ effectiveAt: CatalogRevisionInstantSchema, outcome: Schema.Literal('UNVERIFIABLE'), reason }),
]);
