import { Array as Arr, BigDecimal, DateTime, Schema } from 'effect';

import {
  CatalogQuantityBasisSchema,
  CatalogQuantityHandoffReadySchema,
  catalogQuantityPredicate,
  matchesConvertedAmount,
  matchesExactPurchaseIncrement,
  pricingLeaseEnd,
} from './catalog-quantity-handoff.ts';
import type { CatalogQuantityHandoffReady } from './catalog-quantity-handoff.ts';
import { CatalogRevisionNumberSchema } from './catalog-resource-reference.ts';
import { sameCatalogRevisionReference } from './catalog-revision-reference.ts';
import {
  CatalogSearchBasisSchema,
  CatalogSearchProductRefSchema,
  sameCatalogSearchBasis,
} from './catalog-search-basis.ts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchAllDistinct,
  catalogSearchRefKey,
} from './catalog-search-member.ts';
import {
  CatalogSearchProductRefsSchema,
  catalogSearchBoundedRefs,
  catalogSearchDistinctTenantRefs,
} from './catalog-search-source-contract.ts';
import { sameCatalogSelectionBasis } from './catalog-selection-evidence.ts';
import { CatalogSelectionSchema } from './catalog-selection.ts';
import { CatalogQuantityAmountSchema } from './quantity-basis-compatibility.ts';

/** A bound on the entire batch, not a per-Product page size. */
export const CATALOG_SEARCH_PRICING_TARGET_LIMIT = 30;
const strict = { parseOptions: CATALOG_SEARCH_PARSE_OPTIONS };
const inputs = { expectedBasis: CatalogSearchBasisSchema, productRefs: CatalogSearchProductRefsSchema };
const selectionInputs = Schema.Struct(inputs);
const sameTenant = Schema.makeFilter(
  ({ expectedBasis, productRefs }: typeof selectionInputs.Type) =>
    expectedBasis.tenantId === productRefs[0]?.tenantId || 'Basis and Products must share one Tenant',
);
export const CatalogSearchSelectionsRequestSchema = selectionInputs.check(sameTenant).annotate(strict);
export type CatalogSearchSelectionsRequest = typeof CatalogSearchSelectionsRequestSchema.Type;
export const CatalogSearchPricingRequestSchema = Schema.Struct({ ...inputs, amount: CatalogQuantityAmountSchema })
  .check(sameTenant)
  .annotate(strict);
export type CatalogSearchPricingRequest = typeof CatalogSearchPricingRequestSchema.Type;

export const CatalogSearchPricingChoiceSchema = Schema.Struct({
  packageRoleRevision: Schema.optionalKey(CatalogRevisionNumberSchema),
  quantityBasis: CatalogQuantityBasisSchema,
  selection: CatalogSelectionSchema,
  variantRevision: CatalogRevisionNumberSchema,
});
export type CatalogSearchPricingChoice = typeof CatalogSearchPricingChoiceSchema.Type;
const product = Schema.Struct({
  productRef: CatalogSearchProductRefSchema,
  productRevision: CatalogRevisionNumberSchema,
  selections: Schema.Array(CatalogSearchPricingChoiceSchema),
});
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);
const sameProduct = Schema.toEquivalence(CatalogSearchProductRefSchema);
const validAmount = Schema.is(CatalogQuantityAmountSchema);

type PackageRevision = NonNullable<CatalogQuantityHandoffReady['packageRevision']>;
type PackageContent = NonNullable<CatalogQuantityHandoffReady['packageContent']>;
type PricingEvidence = CatalogQuantityHandoffReady['evidence'];
const matchesPackageForm = (
  selection: CatalogSearchPricingChoice['selection'],
  packageRevision: PackageRevision,
  packageContent: PackageContent,
) =>
  packageRevision.configurationKey === undefined &&
  packageRevision.setComposition === undefined &&
  catalogSearchRefKey(packageRevision.form.productRef) === catalogSearchRefKey(selection.productRef) &&
  catalogSearchRefKey(packageRevision.form.variantRef) === catalogSearchRefKey(selection.variantRef) &&
  packageRevision.unitRef.tenantId === selection.productRef.tenantId &&
  packageRevision.unitRef.resourceType === 'commerce.catalog.product-unit' &&
  catalogSearchRefKey(packageRevision.unitRef) === catalogSearchRefKey(packageContent.unitRef);
const matchesPackagePath = (
  quantity: CatalogQuantityHandoffReady['quantity'],
  packageRevision: PackageRevision,
  packageContent: PackageContent,
  contents: readonly PricingEvidence['basis'][number][],
) =>
  matchesConvertedAmount(quantity, packageContent, packageRevision) &&
  contents.length === packageContent.path.length &&
  catalogSearchAllDistinct(packageContent.path.map(({ resourceRef }) => catalogSearchRefKey(resourceRef))) &&
  (packageRevision.lower === undefined
    ? packageContent.path.length === 1
    : packageContent.path[1] !== undefined &&
      sameCatalogRevisionReference(packageRevision.lower.revision, packageContent.path[1])) &&
  packageContent.path.every((reference) =>
    contents.some(({ source }) => sameCatalogRevisionReference(source, reference)),
  );
const matchesPackage = (
  { packageRoleRevision, selection }: CatalogSearchPricingChoice,
  { evidence, packageContent, packageRevision, quantity }: CatalogQuantityHandoffReady,
) => {
  const option = selection.packageOption;
  const contents = evidence.basis.filter(({ role }) => role === 'PACKAGE_CONTENT');
  const roles = evidence.basis.filter(({ role }) => role === 'PACKAGE_OPTION_ROLE');
  if (option === undefined) {
    return (
      packageRoleRevision === undefined &&
      roles.length === 0 &&
      contents.length === 0 &&
      packageRevision === undefined &&
      packageContent === undefined
    );
  }
  const role = roles[0]?.source;
  const first = packageContent?.path[0];
  return (
    roles.length === 1 &&
    role !== undefined &&
    role.revision === packageRoleRevision &&
    catalogSearchRefKey(role.resourceRef) === catalogSearchRefKey(option.optionRef) &&
    packageRevision !== undefined &&
    packageContent !== undefined &&
    first !== undefined &&
    sameCatalogRevisionReference(first, option.contentRevision) &&
    sameCatalogRevisionReference(packageRevision.reference, first) &&
    matchesPackageForm(selection, packageRevision, packageContent) &&
    matchesPackagePath(quantity, packageRevision, packageContent, contents)
  );
};

const groupFacts = (evidence: PricingEvidence) => Map.groupBy(evidence.basis, ({ role }) => role);
type PricingFacts = ReturnType<typeof groupFacts>;
const matchesProductType = (selection: CatalogSearchPricingChoice['selection'], facts: PricingFacts) => {
  const axes = facts.get('VARIANT_AXIS');
  const decisions = facts.get('PRODUCT_TYPE_UNTYPED_DECISION');
  const typed = facts.get('PRODUCT_TYPE');
  return typed === undefined
    ? axes === undefined &&
        decisions?.length === 1 &&
        decisions[0]?.provenance === 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION' &&
        catalogSearchRefKey(decisions[0].source.resourceRef) === catalogSearchRefKey(selection.productRef)
    : typed.length === 1 &&
        decisions === undefined &&
        axes?.length === 1 &&
        axes[0]?.axisAllowances !== undefined &&
        catalogSearchRefKey(axes[0].source.resourceRef) === catalogSearchRefKey(selection.productRef);
};
const matchesPricingSelection = (
  choice: CatalogSearchPricingChoice,
  handoff: CatalogQuantityHandoffReady,
  facts: PricingFacts,
) => {
  const { selection, variantRevision } = choice;
  const { evidence } = handoff;
  return (
    selection.configuration === undefined &&
    selection.setComposition === undefined &&
    sameSelection(selection, handoff.selection) &&
    sameSelection(selection, evidence.selection) &&
    evidence.membership.variant.revision === variantRevision &&
    evidence.purpose === 'PRICING' &&
    evidence.basis.every(({ subject }) => subject === undefined) &&
    facts.has('CATEGORY') &&
    facts.get('PRODUCT')?.length === 1 &&
    facts.get('VARIANT')?.length === 1 &&
    !facts.has('SET_COMPOSITION') &&
    !facts.has('COMPONENT') &&
    !facts.has('CONFIGURATION_DEFINITION') &&
    matchesProductType(selection, facts)
  );
};
const hasPricingLease = (evidence: PricingEvidence) => {
  const { assessedAt, validUntil } = evidence;
  return (
    validUntil !== undefined &&
    evidence.membership.observedAt === assessedAt &&
    DateTime.isLessThan(DateTime.makeUnsafe(assessedAt), DateTime.makeUnsafe(validUntil)) &&
    DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(validUntil), DateTime.makeUnsafe(pricingLeaseEnd(assessedAt)))
  );
};
const hasExactCoverage = (handoff: CatalogQuantityHandoffReady) => {
  const { completeness, evidence, quantity } = handoff;
  return (
    completeness.scope.kind === 'EXACT_PREDICATE' &&
    completeness.scope.predicateRef ===
      catalogQuantityPredicate(handoff.equivalentSelectionKey, evidence.purpose, quantity.requested) &&
    validAmount(quantity.requested) &&
    completeness.ownerRevision === handoff.ownerRevision &&
    completeness.observedAt === evidence.assessedAt &&
    completeness.nextApplicabilityBoundary === evidence.validUntil
  );
};
const matchesPurchaseQuantity = (
  choice: CatalogSearchPricingChoice,
  handoff: CatalogQuantityHandoffReady,
  facts: PricingFacts,
) => {
  const { quantityBasis, selection } = choice;
  const { quantity, unitRef } = handoff;
  const target = selection.packageOption?.optionRef ?? selection.variantRef;
  const unit = facts.get('UNIT_RULE');
  const divisibility = facts.get('UNIT_TARGET_DIVISIBILITY');
  return (
    sameBasis(quantityBasis, handoff.quantityBasis) &&
    catalogSearchRefKey(quantityBasis.targetRef) === catalogSearchRefKey(target) &&
    catalogSearchRefKey(unitRef) === catalogSearchRefKey(quantityBasis.unitRef) &&
    unit?.length === 1 &&
    unit[0]?.source.revision === quantityBasis.unitRuleRevision &&
    catalogSearchRefKey(unit[0].source.resourceRef) === catalogSearchRefKey(unitRef) &&
    divisibility?.length === 1 &&
    divisibility[0]?.source.revision === quantityBasis.targetDivisibilityRevision &&
    catalogSearchRefKey(divisibility[0].source.resourceRef) === catalogSearchRefKey(target) &&
    quantity.unitRuleRevision === quantityBasis.unitRuleRevision &&
    quantity.unitId === unitRef.resourceId &&
    quantity.targetId === target.resourceId &&
    quantity.tenantId === target.tenantId &&
    matchesExactPurchaseIncrement(quantity, handoff.divisible)
  );
};
export const catalogSearchPricingHandoffMatches = (
  choice: CatalogSearchPricingChoice,
  handoff: CatalogQuantityHandoffReady,
) => {
  const facts = groupFacts(handoff.evidence);
  return (
    matchesPricingSelection(choice, handoff, facts) &&
    hasPricingLease(handoff.evidence) &&
    hasExactCoverage(handoff) &&
    matchesPurchaseQuantity(choice, handoff, facts) &&
    matchesPackage(choice, handoff)
  );
};

const roster = Schema.Struct({
  basis: CatalogSearchBasisSchema,
  kind: Schema.Literal('verified'),
  products: catalogSearchBoundedRefs(product),
});
const verified = Schema.Struct({
  ...roster.fields,
  handoffs: Schema.Array(CatalogQuantityHandoffReadySchema).check(
    Schema.isMaxLength(CATALOG_SEARCH_PRICING_TARGET_LIMIT),
  ),
});
const hasMatchingVariants = ({ productRef, selections }: typeof product.Type) => {
  const variants = new Map(
    selections
      .filter(({ selection }) => selection.packageOption === undefined)
      .map(({ selection, variantRevision }) => [selection.variantRef.resourceId, variantRevision]),
  );
  return selections.every(
    ({ packageRoleRevision, quantityBasis, selection, variantRevision }) =>
      sameProduct(productRef, selection.productRef) &&
      selection.configuration === undefined &&
      selection.setComposition === undefined &&
      (packageRoleRevision === undefined) === (selection.packageOption === undefined) &&
      quantityBasis.unitRef.resourceType === 'commerce.catalog.product-unit' &&
      catalogSearchRefKey(quantityBasis.targetRef) ===
        catalogSearchRefKey(selection.packageOption?.optionRef ?? selection.variantRef) &&
      variants.get(selection.variantRef.resourceId) === variantRevision,
  );
};
const shareOrderedLease = (handoffs: (typeof verified.Type)['handoffs']) => {
  let previous: DateTime.Utc | undefined;
  let expiry: DateTime.Utc | undefined;
  for (const {
    evidence: { assessedAt, validUntil },
  } of handoffs) {
    if (validUntil === undefined) {
      return false;
    }
    const observed = DateTime.makeUnsafe(assessedAt);
    const until = DateTime.makeUnsafe(validUntil);
    expiry = expiry === undefined ? until : DateTime.min(expiry, until);
    if ((previous !== undefined && DateTime.isLessThan(observed, previous)) || !DateTime.isLessThan(observed, expiry)) {
      return false;
    }
    previous = observed;
  }
  return true;
};
const completeRoster = ({ basis, products }: typeof roster.Type) =>
  products[0]?.productRef.tenantId === basis.tenantId &&
  catalogSearchDistinctTenantRefs(products.map(({ productRef }) => productRef)) &&
  products.every(hasMatchingVariants) &&
  catalogSearchAllDistinct(
    products.flatMap(({ selections }) =>
      selections.map(({ selection }) =>
        catalogSearchRefKey(selection.packageOption?.optionRef ?? selection.variantRef),
      ),
    ),
  );

const incomplete = Schema.Struct({ kind: Schema.Literal('incomplete') });
const unavailable = Schema.Struct({ kind: Schema.Literal('unavailable') });
export const CatalogSearchSelectionsResponseSchema = Schema.Union([
  roster.check(
    Schema.makeFilter((value) => completeRoster(value) || 'Expected a distinct Catalog selection roster for one basis'),
  ),
  incomplete,
  unavailable,
]).annotate(strict);
export type CatalogSearchSelectionsResponse = typeof CatalogSearchSelectionsResponseSchema.Type;

// A Product has one classification and one set of axis allowances, including on its packaged choices.
const productFacts = ({ evidence }: CatalogQuantityHandoffReady) =>
  evidence.basis.filter(
    ({ role }) =>
      role === 'PRODUCT' ||
      role === 'PRODUCT_TYPE' ||
      role === 'PRODUCT_TYPE_UNTYPED_DECISION' ||
      role === 'CATEGORY' ||
      role === 'VARIANT_AXIS',
  );
const matchesProduct = (
  { productRef, productRevision, selections }: typeof product.Type,
  handoffs: (typeof verified.Type)['handoffs'],
) => {
  const [first] = handoffs;
  if (first === undefined) {
    return selections.length === 0;
  }
  const shared = productFacts(first);
  const head = shared.find(({ role }) => role === 'PRODUCT')?.source;
  if (head?.revision !== productRevision || catalogSearchRefKey(head.resourceRef) !== catalogSearchRefKey(productRef)) {
    return false;
  }
  return selections.every((choice, index) => {
    const handoff = handoffs[index];
    if (handoff === undefined || !catalogSearchPricingHandoffMatches(choice, handoff)) {
      return false;
    }
    const facts = productFacts(handoff);
    return (
      facts.length === shared.length &&
      shared.every((fact) => facts.some((other) => sameCatalogSelectionBasis(fact, other)))
    );
  });
};
const complete = (response: typeof verified.Type) => {
  const { handoffs, products } = response;
  if (!completeRoster(response) || !shareOrderedLease(handoffs)) {
    return false;
  }
  let offset = 0;
  for (const entry of products) {
    const end = offset + entry.selections.length;
    if (!matchesProduct(entry, handoffs.slice(offset, end))) {
      return false;
    }
    offset = end;
  }
  const [first] = handoffs;
  return (
    offset === handoffs.length &&
    (first === undefined ||
      handoffs.every(
        ({ quantity, quantityBasis, unitRef }) =>
          quantity.requested === first.quantity.requested &&
          quantity.step === first.quantity.step &&
          quantity.rounding === first.quantity.rounding &&
          quantityBasis.unitRuleRevision === first.quantityBasis.unitRuleRevision &&
          catalogSearchRefKey(unitRef) === catalogSearchRefKey(first.unitRef),
      ))
  );
};
export const CatalogSearchPricingResponseSchema = Schema.Union([
  verified.check(
    Schema.makeFilter(
      (value) => complete(value) || 'Expected one aligned Pricing handoff per exact choice on a shared lease',
    ),
  ),
  incomplete,
  unavailable,
]).annotate(strict);
export type CatalogSearchPricingResponse = typeof CatalogSearchPricingResponseSchema.Type;

const sameProducts = Arr.makeEquivalence(sameProduct);
const sameRoster = Schema.toEquivalence(verified.fields.products);

export const catalogSearchSelectionsMatchRequest = (
  request: CatalogSearchSelectionsRequest,
  response: CatalogSearchSelectionsResponse,
): boolean =>
  response.kind === 'verified' &&
  sameCatalogSearchBasis(request.expectedBasis, response.basis) &&
  sameProducts(
    request.productRefs,
    response.products.map(({ productRef }) => productRef),
  );

export const catalogSearchPricingMatchesBasis = (
  request: CatalogSearchPricingRequest,
  response: CatalogSearchPricingResponse,
): boolean => {
  if (
    response.kind !== 'verified' ||
    !catalogSearchSelectionsMatchRequest(request, response) ||
    !validAmount(request.amount)
  ) {
    return false;
  }
  // The Catalog assessment normalizes decimal spelling, never the numerical value.
  const amount = BigDecimal.fromStringUnsafe(request.amount);
  return response.handoffs.every(
    ({ quantity }) =>
      validAmount(quantity.requested) && BigDecimal.equals(amount, BigDecimal.fromStringUnsafe(quantity.requested)),
  );
};

/** An internally consistent response may still omit a selectable option and its handoff together.
 * Compare against the independently admitted choices, including Products without a current selection. */
export const catalogSearchPricingMatchesRequest = (
  request: CatalogSearchPricingRequest,
  response: CatalogSearchPricingResponse,
  authorizedProducts: (typeof verified.Type)['products'],
): boolean =>
  response.kind === 'verified' &&
  catalogSearchPricingMatchesBasis(request, response) &&
  sameRoster(authorizedProducts, response.products);
