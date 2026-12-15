import { CatalogQuantityBasisSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import {
  CatalogRevisionInstantSchema,
  CatalogRevisionNumberSchema,
} from '@app/catalog-selection-contracts/catalog-resource-reference';
import { CatalogSearchCandidateSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogQuantityAmountSchema } from '@app/catalog-selection-contracts/quantity-basis-compatibility';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { canonicalCoreSearchDecimal, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { DateTime, Schema } from 'effect';

import { FacetDecimalSchema } from '@app/commerce-search-contracts/domain/facets';
import { ExactTargetSchema } from '@app/commerce-search-contracts/domain/target-hint';
import { PriceAvailabilityPolicySchema, VariantPolicySchema } from '../../shared/configuration/policy.ts';
import { CommerceSearchContextClaimsSchema } from '../../shared/domain/context.ts';
import { FACET_PARSE_OPTIONS } from './model.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const catalog = CatalogSearchCandidateSchema.fields;

/** Internal, already admitted D24 scope. Decoding it cannot issue an admission or an owner grant. */
const MetricContextSchema = Schema.Struct({
  claims: CommerceSearchContextClaimsSchema,
  currency: reference,
  marketId: GuestStorefrontDiscoveryContextSchema.fields.marketId,
  quantity: CatalogQuantityAmountSchema,
  /** The admitted comparison basis, not inferred from equal amounts or a shared Unit. */
  selectionBasis: reference,
  taxBasis: reference,
  unitRef: ProductUnitRefSchema,
  unitRuleRevision: CatalogQuantityBasisSchema.fields.unitRuleRevision,
}).check(Schema.makeFilter(({ claims, unitRef }) => claims.tenantId === unitRef.tenantId));

const targetFields = {
  packageRoleRevision: Schema.optionalKey(CatalogRevisionNumberSchema),
  quantityBasis: CatalogQuantityBasisSchema,
  selection: CatalogSelectionSchema,
  variantRevision: CatalogRevisionNumberSchema,
};
const observationFields = {
  nextApplicabilityBoundary: Schema.optionalKey(CatalogRevisionInstantSchema),
  observedAt: CatalogRevisionInstantSchema,
};
const decisionFields = {
  ...targetFields,
  ...observationFields,
  context: MetricContextSchema,
  evidenceRef: reference,
};

/**
 * A trusted adapter supplies the verified roster independently of the decisions. Only selections
 * granted for this customer belong here. Within a ready family a missing decision is unknown;
 * omission of the entire family is an owner outage, never a successful empty batch.
 */
const CompleteEvidenceSchema = Schema.Struct({
  availability: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...decisionFields,
        outcome: Schema.Literals(['AVAILABLE', 'NOT_AVAILABLE', 'INDETERMINATE']),
        purpose: Schema.Literal('INFORMATIONAL'),
      }),
    ),
  ),
  catalogDigest: catalog.docDigest,
  completeness: Schema.Struct({
    ...OwnerVerifiableSetCompletenessEvidenceSchema.fields,
    ...observationFields,
  }).pipe(Schema.decodeTo(OwnerVerifiableSetCompletenessEvidenceSchema)),
  context: MetricContextSchema,
  kind: Schema.Literal('complete'),
  prices: Schema.optionalKey(Schema.Array(Schema.Struct({ ...decisionFields, amount: FacetDecimalSchema }))),
  productRef: catalog.productRef,
  /** The verified owner head and roster cardinality, not inferred from the returned rows. */
  receipt: Schema.Struct({
    ownerRevision: reference,
    selectionCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  selections: Schema.Array(Schema.Struct(targetFields)),
});

const MetricInputSchema = Schema.Struct({
  candidate: CatalogSearchCandidateSchema,
  context: MetricContextSchema,
  evidence: Schema.Union([
    CompleteEvidenceSchema,
    Schema.Struct({ kind: Schema.Literals(['incomplete', 'unavailable']) }),
  ]),
  exactTargets: Schema.optionalKey(Schema.Array(ExactTargetSchema)),
  expectedPredicateRef: reference,
  matchingVariantKeys: Schema.optionalKey(
    Schema.Array(reference.pipe(Schema.brand('DiscoveryVariantKey'), Schema.decodeTo(reference))),
  ),
  options: Schema.Struct({
    priceAvailabilityPolicy: PriceAvailabilityPolicySchema,
    variantPolicy: VariantPolicySchema,
  }),
  priceRange: Schema.optionalKey(
    Schema.Struct({ max: Schema.optionalKey(FacetDecimalSchema), min: Schema.optionalKey(FacetDecimalSchema) }),
  ),
  priceSort: Schema.optionalKey(Schema.Literals(['PRICE_ASC', 'PRICE_DESC'])),
  requireAvailable: Schema.Boolean,
});

export type ProductMetricInput = typeof MetricInputSchema.Encoded;
export type MetricRequest = typeof MetricInputSchema.Type;
type Context = MetricRequest['context'];
type Evidence = typeof CompleteEvidenceSchema.Type;
export type SelectionTarget = Evidence['selections'][number];
export const decodeMetricInput = Schema.decodeUnknownEffect(MetricInputSchema, FACET_PARSE_OPTIONS);

const equivalentContext = Schema.toEquivalence(MetricContextSchema);
export const sameMetricContext = (expected: Context, actual: Context) =>
  equivalentContext(
    { ...expected, quantity: canonicalCoreSearchDecimal(expected.quantity) },
    { ...actual, quantity: canonicalCoreSearchDecimal(actual.quantity) },
  );

export const selectionKey = ({ packageRoleRevision, quantityBasis, selection, variantRevision }: SelectionTarget) =>
  coreSearchStableJson([selection, variantRevision, packageRoleRevision ?? null, quantityBasis]);

export const beforeBoundary = (now: DateTime.Utc, boundary: string | undefined) =>
  boundary === undefined || DateTime.isLessThan(now, DateTime.makeUnsafe(boundary));

/** The Storefront was Current at admission. Its own timestamp cannot keep that admission alive. */
export const currentMetricScope = ({ claims: { storefront } }: Context, now: DateTime.Utc) =>
  !DateTime.isLessThan(now, DateTime.makeUnsafe(storefront.effectiveAt)) &&
  beforeBoundary(now, storefront.effectiveInterval.effectiveTo) &&
  beforeBoundary(now, storefront.nextApplicabilityBoundary);

/** Same Variant identities as mapAuthorizedFacetValues; a packaging-only level has no entry. */
export const indexCatalogTargets = (candidate: MetricRequest['candidate']) => {
  const variants = new Map<string, number>();
  const options = new Map<
    string,
    { readonly contentRevision: number; readonly roleRevision: number; readonly variant: string }
  >();
  for (const member of candidate.variants) {
    const variant = catalogSearchRefKey(member.variantRef);
    variants.set(variant, member.revision);
    for (const option of member.packages) {
      if (option.role === 'SELECTABLE_OPTION') {
        options.set(catalogSearchRefKey(option.definitionRef), {
          contentRevision: option.contentRevision,
          roleRevision: option.roleRevision,
          variant,
        });
      }
    }
  }
  return { options, variants };
};

/** Exact selection identity includes the Option's content and selectable role, not just its GTIN. */
export const currentRoster = (
  { candidate, context, expectedPredicateRef }: MetricRequest,
  evidence: Evidence,
  { options, variants }: ReturnType<typeof indexCatalogTargets>,
  now: DateTime.Utc,
) => {
  const { completeness, receipt, selections } = evidence;
  const boundary = completeness.nextApplicabilityBoundary;
  if (
    evidence.catalogDigest !== candidate.docDigest ||
    catalogSearchRefKey(evidence.productRef) !== catalogSearchRefKey(candidate.productRef) ||
    !sameMetricContext(context, evidence.context) ||
    completeness.scope.predicateRef !== expectedPredicateRef ||
    receipt.ownerRevision !== completeness.ownerRevision ||
    receipt.selectionCount !== selections.length ||
    DateTime.isGreaterThan(completeness.observedAt, now) ||
    (boundary !== undefined && !DateTime.isLessThan(now, boundary)) ||
    (candidate.validUntil.kind === 'BOUNDED' && !beforeBoundary(now, candidate.validUntil.at))
  ) {
    return false;
  }
  const seen = new Set<string>();
  return selections.every(({ packageRoleRevision, quantityBasis, selection, variantRevision }) => {
    const { configuration, packageOption, productRef, setComposition, variantRef } = selection;
    const variantKey = catalogSearchRefKey(variantRef);
    const key = packageOption === undefined ? variantKey : catalogSearchRefKey(packageOption.optionRef);
    if (
      configuration !== undefined ||
      setComposition !== undefined ||
      seen.has(key) ||
      catalogSearchRefKey(productRef) !== catalogSearchRefKey(candidate.productRef) ||
      catalogSearchRefKey(quantityBasis.targetRef) !== key ||
      catalogSearchRefKey(quantityBasis.unitRef) !== catalogSearchRefKey(context.unitRef) ||
      quantityBasis.unitRuleRevision !== context.unitRuleRevision ||
      variants.get(variantKey) !== variantRevision
    ) {
      return false;
    }
    seen.add(key);
    if (packageOption === undefined) {
      return packageRoleRevision === undefined;
    }
    const option = options.get(key);
    return (
      option?.variant === variantKey &&
      option.contentRevision === packageOption.contentRevision.revision &&
      option.roleRevision === packageRoleRevision
    );
  });
};
