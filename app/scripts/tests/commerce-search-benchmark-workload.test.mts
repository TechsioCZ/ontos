import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CatalogProductInventoryRequestSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { ConfigurationRequestSchema } from '../../verticals/assortment/shared/apis/configuration.ts';
import { ActivatePackageDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/activate-package-definition.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import {
  CreateAttributeDefinitionPayloadSchema,
  CreateControlledAttributeValuePayloadSchema,
} from '../../verticals/catalog/shared/actions/attribute-governance.ts';
import { SetVariantAttributeOverridePayloadSchema } from '../../verticals/catalog/shared/actions/attribute-value-mutations.ts';
import { ConfirmGtinPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { ConfirmVariantCombinationPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { CreatePackageDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/create-package-definition.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { CreateProductTypePayloadSchema } from '../../verticals/catalog/shared/actions/create-product-type.ts';
import { CreateProductUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { CreateVariantPayloadSchema } from '../../verticals/catalog/shared/actions/create-variant.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernProductAttributeApplicabilityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-product-attribute-applicability.ts';
import { GovernVariantAllowedValuesPayloadSchema } from '../../verticals/catalog/shared/actions/govern-variant-allowed-values.ts';
import { GovernVariantAxesPayloadSchema } from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { RetireProductPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import { SetProductTypePayloadSchema } from '../../verticals/catalog/shared/actions/set-product-type.ts';
import { UpdateProductPayloadSchema } from '../../verticals/catalog/shared/actions/update-product.ts';
import { GtinCurrentRequestSchema } from '../../verticals/catalog/shared/apis/gtin-current.ts';
import { ListRecordedVariantsRequestSchema } from '../../verticals/catalog/shared/apis/list-recorded-variants.ts';
import { PackageDefinitionHistoryRequestSchema } from '../../verticals/catalog/shared/apis/package-definition-history.ts';
import { ProductCategoryClassificationRequestSchema } from '../../verticals/catalog/shared/apis/product-category-classification.ts';
import { ProductHistoryRequestSchema } from '../../verticals/catalog/shared/apis/product-history.ts';
import { SkuLookupRequestSchema } from '../../verticals/catalog/shared/apis/sku-lookup.ts';
import { VariantHistoryRequestSchema } from '../../verticals/catalog/shared/apis/variant-history.ts';
import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontFullSearchRequestSchema,
  StorefrontListingRequestSchema,
  StorefrontSuggestionsRequestSchema,
} from '../../verticals/commerce-search/shared/storefront-search-contracts.ts';
import { OpenSelectionPopulationRequestSchema } from '../../packages/commerce-cart-contracts/src/apis/open-selection-population.ts';
import type {
  BenchmarkBinding,
  BenchmarkNativeGateway,
  BenchmarkOwnerProduct,
  BenchmarkOwnerReply,
  BenchmarkOwnerRequest,
  BenchmarkOwnerSnapshot,
  BenchmarkOwnerTransport,
} from '../bench/commerce-search/seed.mts';
import {
  benchmarkCatalogRef,
  benchmarkCohorts,
  benchmarkEligibleCount,
  benchmarkFixture,
  benchmarkImportBounds,
  benchmarkNativeRoute,
  benchmarkProduct,
  runBenchmarkSeed,
  verifyBenchmarkPopulation,
} from '../bench/commerce-search/seed.mts';
import { benchmarkWorkload, benchmarkWorkloadProfile } from '../bench/commerce-search/workload.mts';

const seed = 42;
const tenantId = 'c3bc8ab5-ef6a-4a46-90a0-060a6ea29554';
const population = 32;
const ownerRef = <const Kind extends string>(kind: Kind, id: number) =>
  benchmarkCatalogRef(tenantId, kind, `a0000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`);
const productRef = (ordinal: number) => ownerRef('product', ordinal === 0 ? 99 : ordinal + 1);
const variantRef = (ordinal: number, position: number) => ownerRef('variant', 200 + ordinal * 5 + position);
const packageKind = 'package-definition';
const definitionKind = 'attribute-definition';
const commonTitle = 'Zkušební košile';
const cartAudience = 'commerce-cart';
const packageRef = (ordinal: number, position: number) => ownerRef(packageKind, 500 + ordinal * 5 + position);
const categoryKind = 'product-category';
const categories = { common: ownerRef(categoryKind, 1), rare: ownerRef(categoryKind, 2) };
const sizeKind = 'controlled-attribute-value';
const sizeValues = {
  L: ownerRef(sizeKind, 4),
  M: ownerRef(sizeKind, 3),
  S: ownerRef(sizeKind, 2),
  XL: ownerRef(sizeKind, 5),
  XS: ownerRef(sizeKind, 1),
};
const sizeDefinition = ownerRef(definitionKind, 1);
const fixtures = (value: number) =>
  Array.from({ length: population }, (_, ordinal) => benchmarkProduct(value, ordinal, population));
/** A hand-built binding only exercises the pure schedule; the import handoff below uses the recorded writes. */
const makeBinding = (value: number): BenchmarkBinding => ({
  categories,
  population,
  products: Object.fromEntries(
    fixtures(value).map(({ id, variants }, ordinal) => [
      id,
      {
        members: Object.fromEntries(
          variants.map((variant, position) => [
            variant.id,
            {
              packageDefinitionRef: packageRef(ordinal, position),
              variantRef: variantRef(ordinal, position),
            },
          ]),
        ),
        productRef: productRef(ordinal),
      },
    ]),
  ),
  seed: value,
  sizeDefinition,
  sizeValues,
  tenantId,
});
const buildWorkload = (value = seed) => Result.getOrThrow(benchmarkWorkload(value, makeBinding(value)));
// Separate owner facts for seed 42. Do not generate these through benchmarkProduct.
const recordedToken = (ordinal: number) => `d260000002ap${String(ordinal).padStart(6, '0')}`;
const recordedGtin = (ordinal: number, position: number) => {
  const serial = ordinal * 5 + position + 1;
  const hundreds = Math.floor(serial / 100) % 10;
  const tens = Math.floor(serial / 10) % 10;
  const units = serial % 10;
  const checkDigit = (48 - 3 * hundreds - tens - 3 * units) % 10;
  return `200${String(serial).padStart(9, '0')}${checkDigit}`;
};
const specialTitles = new Map([
  [5, { cs: 'Židle', en: 'Chair' }],
  [6, { cs: commonTitle, en: 'Phone' }],
  [30, { cs: 'Žžž košile', en: 'Zzz shirt' }],
]);
const recordedTitle = (ordinal: number) => {
  const title = specialTitles.get(ordinal) ?? { cs: commonTitle, en: 'Benchmark shirt' };
  return { cs: `${title.cs} ${recordedToken(ordinal)}`, en: `${title.en} ${recordedToken(ordinal)}` };
};
const csPhrase = 'Sdílený vzor';
const enPhrase = 'Shared pattern';
const recordedDescriptions = new Map([
  [2, { cs: 'Jemná tkanina', en: enPhrase }],
  [3, { cs: csPhrase, en: enPhrase }],
  [4, { cs: csPhrase, en: 'Soft fabric' }],
]);
const replaceFirstVariantRevision = (product: BenchmarkOwnerProduct, revision: number) => ({
  ...product,
  variants: product.variants.map((variant, index) => (index === 0 ? { ...variant, revision } : variant)),
});

const makeSnapshot = (): BenchmarkOwnerSnapshot => ({
  products: Array.from({ length: 32 }, (_, ordinal): BenchmarkOwnerProduct => ({
    categoryRefs: [ordinal === 31 ? categories.rare : categories.common],
    decision: ordinal < 2 ? 'DENY' : 'ALLOW',
    description: recordedDescriptions.get(ordinal),
    lifecycle: ordinal === 1 ? 'RETIRED' : 'ACTIVE',
    productRef: productRef(ordinal),
    revision: 3,
    title: recordedTitle(ordinal),
    variants: (['XS', 'S', 'M', 'L', 'XL'] as const).map((size, position) => ({
      package: {
        confirmedGtin: recordedGtin(ordinal, position),
        definitionRef: packageRef(ordinal, position),
        gtinTargetRef: packageRef(ordinal, position),
        memberRef: variantRef(ordinal, position),
        units: 2,
      },
      revision: 1,
      sizeValueRef: sizeValues[size],
      sku: `${recordedToken(ordinal)}-${size}`,
      variantRef: variantRef(ordinal, position),
    })),
  })),
  sizeAxis: { definitionRef: sizeDefinition, values: sizeValues },
  tenantId,
  version: 'd26-capacity-v3',
});
const payloadSchemas = {
  autocomplete: Schema.decodeUnknownResult(StorefrontSuggestionsRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS),
  filtered: Schema.decodeUnknownResult(StorefrontListingRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS),
  full: Schema.decodeUnknownResult(StorefrontFullSearchRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS),
};

const workload = buildWorkload();
const request = (triplet: number, operation: 'autocomplete' | 'filtered' | 'full') =>
  workload[triplet * 3 + { autocomplete: 0, filtered: 2, full: 1 }[operation]];

// ---------------------------------------------------------------------------------------------
// Recording owner transport: a small, stateful stand-in for the native owner routes. It allocates
// identities that differ from fixture keys, answers reads only from what was written, and lets a
// test alter the read side after identical writes.

const instant = '2020-01-01T00:00:00.000Z';
const invocationId = '4a000000-0000-4000-8000-000000000001';
const missingId = 'not-a-uuid';
const packageLevel = 'PACKAGE_LEVEL';
const recordedReason = 'recorded owner fact';
const seller = {
  legalEntityId: '5b0c3a52-6f0e-4f43-9a4e-0d1f6c3e2a10',
  marketId: '6c1d4b63-7a1f-4b54-8b5f-1e2a7d4f3b21',
  storefrontApplicationId: '7d2e5c74-8b2f-4c65-9c6f-2f3b8e5f4c32',
  tenantId,
};
const allocated = (family: string, index: number) =>
  `${family}${index.toString(16).padStart(7, '0')}-0000-4000-8000-000000000001`;
/** Owner-allocated Product identity: UUID order deliberately differs from fixture and write order. */
const allocatedProductId = (ordinal: number) => allocated('c', ((ordinal * 37) % 97) + 1);
const assortmentModule = 'commerce.assortment';
const assortmentRef = (tenant: string, kind: string, resourceId: string) => ({
  moduleId: assortmentModule,
  resourceId,
  resourceType: `${assortmentModule}.${kind}`,
  tenantId: tenant,
});
const slugOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const requestSchemas = new Map<string, Schema.Codec<unknown, unknown>>([
  ['activate-package-definition', ActivatePackageDefinitionPayloadSchema],
  ['add-product-category-assignment', AddProductCategoryAssignmentPayloadSchema],
  ['assign-sku', AssignSkuPayloadSchema],
  ['catalog-product-inventory', CatalogProductInventoryRequestSchema],
  ['configuration', ConfigurationRequestSchema],
  ['confirm-gtin', ConfirmGtinPayloadSchema],
  ['confirm-variant-combination', ConfirmVariantCombinationPayloadSchema],
  ['create-applicability-binding', CreateApplicabilityBindingPayloadSchema],
  ['create-attribute-definition', CreateAttributeDefinitionPayloadSchema],
  ['create-controlled-attribute-value', CreateControlledAttributeValuePayloadSchema],
  ['create-package-definition', CreatePackageDefinitionPayloadSchema],
  ['create-product', CreateProductPayloadSchema],
  ['create-product-category', CreateProductCategoryPayloadSchema],
  ['create-product-type', CreateProductTypePayloadSchema],
  ['create-product-unit', CreateProductUnitPayloadSchema],
  ['create-rule', CreateRulePayloadSchema],
  ['create-variant', CreateVariantPayloadSchema],
  ['govern-discovery-authority', GovernDiscoveryAuthorityPayloadSchema],
  ['govern-product-attribute-applicability', GovernProductAttributeApplicabilityPayloadSchema],
  ['govern-variant-allowed-values', GovernVariantAllowedValuesPayloadSchema],
  ['govern-variant-axes', GovernVariantAxesPayloadSchema],
  ['gtin-current', GtinCurrentRequestSchema],
  ['list-recorded-variants', ListRecordedVariantsRequestSchema],
  ['open-selection-population', OpenSelectionPopulationRequestSchema],
  ['package-definition-history', PackageDefinitionHistoryRequestSchema],
  ['product-category-classification', ProductCategoryClassificationRequestSchema],
  ['product-detail', ProductDetailRequestSchema],
  ['product-history', ProductHistoryRequestSchema],
  ['retire-product', RetireProductPayloadSchema],
  ['set-product-localized-facts', SetProductLocalizedFactsPayloadSchema],
  ['set-product-type', SetProductTypePayloadSchema],
  ['set-variant-attribute-override', SetVariantAttributeOverridePayloadSchema],
  ['sku-lookup', SkuLookupRequestSchema],
  ['update-product', UpdateProductPayloadSchema],
  ['variant-history', VariantHistoryRequestSchema],
]);
const schemaOf = ({ path }: BenchmarkOwnerRequest) => requestSchemas.get(slugOf(path));
const decodeCall = <A, I>(schema: Schema.Codec<A, I>, call: BenchmarkOwnerRequest) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: 'error' })(call.payload);
const payloadsOf = <A, I>(calls: readonly BenchmarkOwnerRequest[], schema: Schema.Codec<A, I>) =>
  calls.filter((call) => schemaOf(call) === schema).map((call) => decodeCall(schema, call));

const faithful = 'faithful';
const omitLastProduct = 'omit-last-product';
const omitRetiredMember = 'omit-retired-member';
const siblingSku = 'sibling-sku';
const extraDraftVariant = 'extra-draft-variant';
const emptyMorePage = 'empty-more-page';
const missingThrough = 'missing-through';
const futureBinding = 'future-binding';
const foreignUnit = 'foreign-unit';
const otherVariantRevision = 'other-variant-revision';
const siblingClassification = 'sibling-classification';
const foreignAxisDefinition = 'foreign-definition';
const siblingContentRevision = 'sibling-content-revision';
const ReadModeSchema = Schema.Literals([
  faithful,
  omitLastProduct,
  omitRetiredMember,
  siblingSku,
  extraDraftVariant,
  emptyMorePage,
  missingThrough,
  futureBinding,
  foreignUnit,
  otherVariantRevision,
  siblingClassification,
  foreignAxisDefinition,
  siblingContentRevision,
]);
type ReadMode = typeof ReadModeSchema.Type;
const foreignTenantId = 'c3bc8ab5-ef6a-4a46-90a0-060a6ea29556';
/** The one Product whose read (or write) reply an altered mode substitutes. */
const alteredOrdinal = 7;
const ownerRefusal = Symbol.for('d26-recorded-owner-refusal');
const activeLifecycle = 'ACTIVE';
const variantDraft = 'WORK_IN_PROGRESS';

interface OwnerRefJson {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}

interface OwnerProduct {
  readonly categories: OwnerRefJson[];
  lifecycle: 'ACTIVE' | 'DRAFT' | 'RETIRED';
  readonly localized: Map<string, { readonly description?: string; readonly name: string }>;
  readonly ref: OwnerRefJson;
  revision: number;
  readonly variants: OwnerRefJson[];
}

const localizedRevision = (locale: string, facts: { readonly description?: string; readonly name: string }) => {
  const base = {
    evidenceRefs: [],
    historical: true,
    kind: 'SET',
    locale,
    name: facts.name,
    reason: recordedReason,
    recordedAt: instant,
    revision: 1,
  };
  return facts.description === undefined ? base : { ...base, description: facts.description };
};

interface OwnerPackage {
  readonly amount: string;
  lifecycle: string;
  readonly productId: string;
  revision: number;
  readonly unitRef: OwnerRefJson;
  readonly variantId: string;
}

interface OwnerAxis {
  readonly allowed: Set<string>;
  readonly definitionId: string;
  readonly revision: number;
}

/** Member identity orders exactly as the detail and recorded-combination replies returned them. */
interface ReplyOrders {
  readonly detail: string[][];
  readonly recorded: string[][];
}

const byResourceId = (left: OwnerRefJson, right: OwnerRefJson) => (left.resourceId < right.resourceId ? -1 : 1);

/**
 * A stateful stand-in for the native owners. It enforces the owner preconditions the import
 * depends on (Cart impact basis, applicability before values and axes, allowed values before a
 * combination, ACTIVE Product and Variant before package activation, GTIN and SKU) and refuses
 * any call made out of that order.
 */
const makeRecordingOwner = (mode: ReadMode, tenant = tenantId) => {
  const calls: BenchmarkOwnerRequest[] = [];
  /** Member identity orders exactly as the detail and recorded-combination replies returned them. */
  const replyOrders: ReplyOrders = { detail: [], recorded: [] };
  const counter = { outstanding: 0, packages: 0, peak: 0, sequence: 0 };
  const allocate = (family: string) => {
    counter.sequence += 1;
    return allocated(family, counter.sequence);
  };
  const products = new Map<string, OwnerProduct>();
  const variantOwner = new Map<string, string>();
  const variantValue = new Map<string, OwnerRefJson>();
  const variantRevision = new Map<string, number>();
  const variantLifecycle = new Map<string, string>();
  const typedProducts = new Set<string>();
  const applicable = new Set<string>();
  const axes = new Map<string, OwnerAxis>();
  const packages = new Map<string, OwnerPackage>();
  const skus = new Map<string, string>();
  const gtins = new Map<string, string>();
  const rules = new Map<string, { effect: string; revisionRef: unknown; selector: unknown }>();
  const bindings = new Map<string, { commercialScope: unknown; ruleRevision: unknown }>();
  const definitionRef = benchmarkCatalogRef(tenant, definitionKind, allocated('f', 1));
  const cartDigest = 'b'.repeat(64);
  const cartToken = `cart:v1:${tenant}:0:${cartDigest}`;
  const alteredProductId = allocatedProductId(alteredOrdinal);
  // An unknown identity answers with a record that cannot decode, never with a guessed fact.
  const missingProduct: OwnerProduct = {
    categories: [],
    lifecycle: 'DRAFT',
    localized: new Map(),
    ref: benchmarkCatalogRef(tenant, 'product', missingId),
    revision: 0,
    variants: [],
  };
  const missingRef = benchmarkCatalogRef(tenant, 'product-unit', missingId);
  const missingPackage: OwnerPackage = {
    amount: '0',
    lifecycle: 'MISSING',
    productId: missingId,
    revision: 0,
    unitRef: missingRef,
    variantId: missingId,
  };
  const productOf = (ref: { readonly resourceId: string }) => products.get(ref.resourceId) ?? missingProduct;
  const isActive = (productId: string, variantId: string) =>
    products.get(productId)?.lifecycle === activeLifecycle && variantLifecycle.get(variantId) === activeLifecycle;
  const variantJson = (product: OwnerProduct) => (ref: OwnerRefJson) => ({
    lifecycle: variantLifecycle.get(ref.resourceId) ?? variantDraft,
    productRef: product.ref,
    variantId: ref.resourceId,
    variantRef: ref,
  });
  const productJson = (product: OwnerProduct, variants = product.variants) => ({
    catalogReady: false,
    createdAt: instant,
    lifecycle: product.lifecycle,
    name: product.localized.get('cs')?.name ?? 'draft',
    productRef: product.ref,
    revision: product.revision,
    updatedAt: instant,
    variants: variants.map(variantJson(product)),
  });
  /** The members an owner read reports; the omitting mode drops one retired member from every read. */
  const membersOf = (product: OwnerProduct) =>
    mode === omitRetiredMember && product.lifecycle === 'RETIRED' ? product.variants.slice(1) : product.variants;
  const combinationKey = (variantId: string) =>
    (variantValue.get(variantId)?.resourceId ?? '').replaceAll('-', '').padEnd(64, '0');
  const listed = () => {
    const all = [...products.values()].toSorted((left, right) => byResourceId(left.ref, right.ref));
    return mode === omitLastProduct ? all.slice(0, -1) : all;
  };
  const basis = {
    contractVersion: '1',
    epoch: '7',
    epochScope: 'product_identity_and_lifecycle',
    ownerModuleId: 'commerce.catalog',
    population: 'all_product_lifecycles',
    revisionSemantics: 'observed_in_page_snapshot',
    sort: 'product_id_uuid_ascending',
    tenantId: tenant,
  };
  const inventory = (call: BenchmarkOwnerRequest) => {
    const page = decodeCall(CatalogProductInventoryRequestSchema, call);
    const all = listed();
    const after = page.kind === 'after' ? page.cursor.afterProductId : undefined;
    if (page.kind === 'after' && mode === emptyMorePage) {
      return {
        basis,
        coverage: 'identity_lifecycle_interval',
        interval: { afterProductId: after, kind: 'after' },
        items: [],
        kind: 'page',
        position: { cursor: page.cursor, kind: 'more' },
      };
    }
    const start = after === undefined ? 0 : all.findIndex(({ ref }) => ref.resourceId === after) + 1;
    const items = all.slice(start, start + 10);
    const through = items.at(-1)?.ref.resourceId;
    const root = mode === missingThrough ? { kind: 'root' } : { kind: 'root', throughProductId: through };
    return {
      basis,
      coverage: 'identity_lifecycle_interval',
      interval: after === undefined ? root : { afterProductId: after, kind: 'after', throughProductId: through },
      items: items.map((product) => ({
        currentRevision: product.revision,
        lifecycle: product.lifecycle,
        productRef: product.ref,
      })),
      kind: 'page',
      position:
        start + 10 >= all.length
          ? { kind: 'suffix_exhausted' }
          : { cursor: { afterProductId: through, basis }, kind: 'more' },
    };
  };
  const handlers = {
    'activate-package-definition': (call: BenchmarkOwnerRequest) => {
      const { expectedCurrent } = decodeCall(ActivatePackageDefinitionPayloadSchema, call);
      const stored = packages.get(expectedCurrent.resourceRef.resourceId);
      if (
        stored === undefined ||
        stored.revision !== expectedCurrent.revision ||
        !isActive(stored.productId, stored.variantId)
      ) {
        return ownerRefusal;
      }
      stored.lifecycle = activeLifecycle;
      stored.revision += 1;
      return {
        contentRevision: { resourceRef: expectedCurrent.resourceRef, revision: stored.revision },
        definitionRef: expectedCurrent.resourceRef,
      };
    },
    'add-product-category-assignment': (call: BenchmarkOwnerRequest) => {
      const assignment = decodeCall(AddProductCategoryAssignmentPayloadSchema, call);
      productOf(assignment.productRef).categories.push(assignment.categoryRef);
      return {
        assignmentRevision: 1,
        categoryRef: assignment.categoryRef,
        changed: true,
        productRef: assignment.productRef,
      };
    },
    'assign-sku': (call: BenchmarkOwnerRequest) => {
      const { code, target } = decodeCall(AssignSkuPayloadSchema, call);
      const variantId = target.kind === 'VARIANT' ? target.variantId : missingId;
      if (!isActive(variantOwner.get(variantId) ?? missingId, variantId)) {
        return ownerRefusal;
      }
      skus.set(code, variantId);
      return { revision: 1 };
    },
    'catalog-product-inventory': inventory,
    configuration: (call: BenchmarkOwnerRequest) => {
      const { resource } = decodeCall(ConfigurationRequestSchema, call);
      const binding = bindings.get(resource.resourceId);
      const rule = rules.get(resource.resourceId);
      if (binding !== undefined) {
        return {
          configuration: {
            kind: 'BINDING',
            value: {
              audience: { kind: 'SHARED' },
              bindingRef: resource,
              commercialScope: binding.commercialScope,
              effectiveFrom: mode === futureBinding ? '2099-01-01T00:00:00.000Z' : instant,
              ruleRevision: binding.ruleRevision,
            },
          },
        };
      }
      return {
        configuration: {
          kind: 'REVISION',
          value: {
            createdAt: instant,
            decisionPurpose: 'VISIBILITY',
            effect: rule?.effect,
            meaningFingerprint: 'a'.repeat(64),
            revision: rule?.revisionRef,
            selector: rule?.selector,
          },
        },
      };
    },
    'confirm-gtin': (call: BenchmarkOwnerRequest) => {
      const { code, target } = decodeCall(ConfirmGtinPayloadSchema, call);
      const packageId = target.kind === packageLevel ? target.packageDefinitionId : missingId;
      const stored = packages.get(packageId) ?? missingPackage;
      if (stored.lifecycle !== activeLifecycle || !isActive(stored.productId, stored.variantId)) {
        return ownerRefusal;
      }
      gtins.set(code, packageId);
      return { revision: 1 };
    },
    'confirm-variant-combination': (call: BenchmarkOwnerRequest) => {
      const confirmed = decodeCall(ConfirmVariantCombinationPayloadSchema, call);
      const axis = axes.get(confirmed.productRef.resourceId);
      const value = variantValue.get(confirmed.variantRef.resourceId);
      if (
        axis === undefined ||
        axis.revision !== confirmed.expectedAxisRevision ||
        value === undefined ||
        !axis.allowed.has(value.resourceId) ||
        variantOwner.get(confirmed.variantRef.resourceId) !== confirmed.productRef.resourceId
      ) {
        return ownerRefusal;
      }
      variantRevision.set(confirmed.variantRef.resourceId, 2);
      variantLifecycle.set(confirmed.variantRef.resourceId, activeLifecycle);
      return {
        changed: true,
        combinationAxisRevision: axis.revision,
        combinationKey: combinationKey(confirmed.variantRef.resourceId),
        variant: {
          lifecycle: 'ACTIVE',
          productRef: confirmed.productRef,
          variantId: confirmed.variantRef.resourceId,
          variantRef: confirmed.variantRef,
        },
        variantRevision: 2,
      };
    },
    'create-applicability-binding': (call: BenchmarkOwnerRequest) => {
      const created = decodeCall(CreateApplicabilityBindingPayloadSchema, call);
      const id = allocate('6');
      bindings.set(id, { commercialScope: created.commercialScope, ruleRevision: created.ruleRevisionRef });
      return { applicabilityBindingRef: assortmentRef(tenant, 'applicability-binding', id), created: true };
    },
    'create-attribute-definition': () => ({ attributeDefinitionRef: definitionRef, revision: 1 }),
    'create-controlled-attribute-value': () => ({
      controlledValueRef: benchmarkCatalogRef(tenant, sizeKind, allocate('9')),
      revision: 1,
    }),
    'create-package-definition': (call: BenchmarkOwnerRequest) => {
      const created = decodeCall(CreatePackageDefinitionPayloadSchema, call);
      packages.set(created.definitionRef.resourceId, {
        amount: created.content.amount,
        lifecycle: 'DRAFT',
        productId: created.content.form.productRef.resourceId,
        revision: 1,
        unitRef: created.content.unitRef,
        variantId: created.content.form.variantRef.resourceId,
      });
      counter.packages += 1;
      // The substituting mode confirms the proposed package but names a sibling's content revision.
      const contentRef =
        mode === siblingContentRevision && counter.packages === 1
          ? benchmarkCatalogRef(tenant, packageKind, allocate('4'))
          : created.definitionRef;
      return {
        contentRevision: { resourceRef: contentRef, revision: 1 },
        definitionRef: created.definitionRef,
      };
    },
    'create-product': (call: BenchmarkOwnerRequest) => {
      const { name } = decodeCall(CreateProductPayloadSchema, call);
      const ordinal = Number((name ?? '').slice(-6));
      const ref = benchmarkCatalogRef(tenant, 'product', allocatedProductId(ordinal));
      const initial = benchmarkCatalogRef(tenant, 'variant', allocated('d', ordinal + 1));
      const product: OwnerProduct = {
        categories: [],
        lifecycle: 'DRAFT',
        localized: new Map(),
        ref,
        revision: 1,
        variants: [initial],
      };
      products.set(ref.resourceId, product);
      variantOwner.set(initial.resourceId, ref.resourceId);
      variantRevision.set(initial.resourceId, 1);
      variantLifecycle.set(initial.resourceId, variantDraft);
      return { initialVariantRevision: 1, product: productJson(product), variantId: initial.resourceId };
    },
    'create-product-category': (call: BenchmarkOwnerRequest) => ({
      category: {
        categoryRef: benchmarkCatalogRef(tenant, categoryKind, allocate('e')),
        lifecycle: 'ACTIVE',
        name: decodeCall(CreateProductCategoryPayloadSchema, call).name,
        revision: 1,
      },
      changed: true,
      hierarchyRevision: 1,
    }),
    'create-product-type': () => ({
      productTypeRef: benchmarkCatalogRef(tenant, 'product-type', allocate('8')),
      revision: 1,
    }),
    'create-product-unit': (call: BenchmarkOwnerRequest) => {
      const { rule, unitRef } = decodeCall(CreateProductUnitPayloadSchema, call);
      return { ruleRevision: { ...rule, revision: 1, unit: unitRef }, unit: unitRef };
    },
    'create-rule': (call: BenchmarkOwnerRequest) => {
      const created = decodeCall(CreateRulePayloadSchema, call);
      const id = allocate('7');
      const revisionRef = {
        ownerModuleId: assortmentModule,
        revision: '1',
        sourceRef: assortmentRef(tenant, 'rule-revision', id),
      };
      rules.set(id, { effect: created.effect, revisionRef, selector: created.selector });
      return {
        created: true,
        initialRuleRevisionRef: revisionRef,
        stableRuleRef: assortmentRef(tenant, 'stable-rule', allocate('7')),
      };
    },
    'create-variant': (call: BenchmarkOwnerRequest) => {
      const created = decodeCall(CreateVariantPayloadSchema, call);
      const product = productOf(created.productRef);
      if (!typedProducts.has(product.ref.resourceId) || created.expectedProductRevision !== product.revision) {
        return ownerRefusal;
      }
      product.variants.push(created.variantRef);
      variantOwner.set(created.variantRef.resourceId, created.productRef.resourceId);
      variantRevision.set(created.variantRef.resourceId, 1);
      variantLifecycle.set(created.variantRef.resourceId, variantDraft);
      return {
        variant: {
          lifecycle: variantDraft,
          productRef: created.productRef,
          variantId: created.variantRef.resourceId,
          variantRef: created.variantRef,
        },
      };
    },
    'govern-discovery-authority': (call: BenchmarkOwnerRequest) => ({
      changes: decodeCall(GovernDiscoveryAuthorityPayloadSchema, call).changes.map(({ kind }) => ({
        id: allocate('5'),
        kind,
        revision: 1,
      })),
    }),
    'govern-product-attribute-applicability': (call: BenchmarkOwnerRequest) => {
      const governed = decodeCall(GovernProductAttributeApplicabilityPayloadSchema, call);
      if (!typedProducts.has(governed.productRef.resourceId)) {
        return ownerRefusal;
      }
      applicable.add(governed.productRef.resourceId);
      return {
        attributeDefinitionRef: governed.attributeDefinitionRef,
        productLevel: governed.productLevel,
        productRef: governed.productRef,
        revision: 1,
        variantLevel: governed.variantLevel,
      };
    },
    'govern-variant-allowed-values': (call: BenchmarkOwnerRequest) => {
      const governed = decodeCall(GovernVariantAllowedValuesPayloadSchema, call);
      const axis = axes.get(governed.productRef.resourceId);
      if (
        axis === undefined ||
        axis.revision !== governed.expectedAxisRevision ||
        axis.definitionId !== governed.attributeDefinitionRef.resourceId
      ) {
        return ownerRefusal;
      }
      for (const value of governed.values) {
        if (value.kind === 'CONTROLLED') {
          axis.allowed.add(value.valueRef.resourceId);
        }
      }
      return { allowanceRevision: 1, changed: true, productRef: governed.productRef };
    },
    'govern-variant-axes': (call: BenchmarkOwnerRequest) => {
      const governed = decodeCall(GovernVariantAxesPayloadSchema, call);
      const [axis] = governed.axes;
      if (axis === undefined || !applicable.has(governed.productRef.resourceId)) {
        return ownerRefusal;
      }
      axes.set(governed.productRef.resourceId, {
        allowed: new Set(),
        definitionId: axis.attributeDefinitionRef.resourceId,
        revision: 1,
      });
      return { axisRevision: 1, changed: true, productRef: governed.productRef };
    },
    'gtin-current': (call: BenchmarkOwnerRequest) => {
      const { code } = decodeCall(GtinCurrentRequestSchema, call);
      return {
        attributionEvidenceRef: 'fixture:d26-capacity-benchmark',
        code,
        revision: 1,
        state: 'CONFIRMED',
        target: { kind: packageLevel, packageDefinitionId: gtins.get(code), tenantId: tenant },
        targetEligible: true,
      };
    },
    // Recorded combinations list only ACTIVE members, rotated: an order independent of write order and detail.
    'list-recorded-variants': (call: BenchmarkOwnerRequest) => {
      const product = productOf(decodeCall(ListRecordedVariantsRequestSchema, call).productRef);
      const foreign = mode === foreignAxisDefinition && product.ref.resourceId === alteredProductId;
      const active = membersOf(product).filter(
        ({ resourceId }) => variantLifecycle.get(resourceId) === activeLifecycle,
      );
      const members = [...active.slice(2), ...active.slice(0, 2)];
      replyOrders.recorded.push(members.map(({ resourceId }) => resourceId));
      return {
        axisRevision: 1,
        productRef: product.ref,
        variants: members.map((ref, index) => ({
          combinationKey: combinationKey(ref.resourceId),
          values: [
            {
              attributeDefinitionRef:
                foreign && index === 0 ? { ...definitionRef, tenantId: foreignTenantId } : definitionRef,
              definitionRevision: 1,
              values: [{ kind: 'CONTROLLED', valueRef: variantValue.get(ref.resourceId) }],
            },
          ],
          variantRef: ref,
        })),
      };
    },
    'open-selection-population': () => ({
      complete: true,
      digest: cartDigest,
      entries: [],
      generation: '0',
      observedAt: instant,
      owner: 'commerce.cart',
      protocol: 'CART_OPEN_SELECTION_POPULATION.v1',
      revisionToken: cartToken,
      scope: 'TENANT_ALL_DURABLE_OPEN_CART_SELECTIONS',
      selectionCount: 0,
      tenantId: tenant,
    }),
    'package-definition-history': (call: BenchmarkOwnerRequest) => {
      const { reference } = decodeCall(PackageDefinitionHistoryRequestSchema, call);
      const memberPackage = packages.get(reference.resourceRef.resourceId) ?? missingPackage;
      const unitResourceId =
        mode === foreignUnit && memberPackage.productId === alteredProductId
          ? allocated('3', 1)
          : memberPackage.unitRef.resourceId;
      return {
        actionInvocationId: invocationId,
        amount: memberPackage.amount,
        changeKind: 'ACTIVATED',
        configurationKey: null,
        effectiveAt: instant,
        evidenceRefs: [],
        historical: true,
        lifecycle: memberPackage.lifecycle,
        lowerCount: null,
        lowerPackageDefinitionId: null,
        lowerRevision: null,
        priorErrorExplanation: null,
        productId: memberPackage.productId,
        reason: recordedReason,
        recordedAt: instant,
        reference: { resourceRef: reference.resourceRef, revision: memberPackage.revision },
        setCompositionResourceId: null,
        setCompositionRevision: null,
        unitResourceId,
        unitResourceType: memberPackage.unitRef.resourceType,
        variantId: memberPackage.variantId,
      };
    },
    'product-category-classification': (call: BenchmarkOwnerRequest) => {
      const requested = productOf(decodeCall(ProductCategoryClassificationRequestSchema, call).productRef);
      // The substituting mode answers with another common Product's classification.
      const product =
        mode === siblingClassification && requested.ref.resourceId === alteredProductId
          ? productOf({ resourceId: allocatedProductId(alteredOrdinal + 1) })
          : requested;
      return {
        ancestors: [],
        categoryNames: product.categories.map((categoryRef) => ({ categoryRef, name: 'Recorded category' })),
        directCategories: product.categories,
        productRef: product.ref,
        revision: { assignments: 1, hierarchy: 0 },
        status: 'AVAILABLE',
      };
    },
    // The complete membership of every lifecycle, in Variant UUID order: independent of write order.
    'product-detail': (call: BenchmarkOwnerRequest) => {
      const product = productOf(decodeCall(ProductDetailRequestSchema, call).productRef);
      const members = membersOf(product).toSorted(byResourceId);
      const draft = benchmarkCatalogRef(tenant, 'variant', allocated('b', 1));
      const variants =
        mode === extraDraftVariant && product.ref.resourceId === alteredProductId ? [...members, draft] : members;
      const name = product.localized.get('cs')?.name ?? 'draft';
      replyOrders.detail.push(variants.map(({ resourceId }) => resourceId));
      return {
        localized: { kind: 'PRESENT', locale: 'cs', name, revision: 1 },
        product: productJson(product, variants),
      };
    },
    'product-history': (call: BenchmarkOwnerRequest) => {
      const { locale = 'cs', productRef: requested } = decodeCall(ProductHistoryRequestSchema, call);
      const product = productOf(requested);
      const facts = product.localized.get(locale);
      return {
        history: {
          historical: true,
          lifecycle: [],
          productRef: product.ref,
          revisions: [1, product.revision].map((revision) => ({
            actionInvocationId: invocationId,
            changeKind: 'UPDATED',
            evidenceRefs: [],
            lifecycle: revision === product.revision ? product.lifecycle : 'DRAFT',
            productRef: product.ref,
            reason: recordedReason,
            recordedAt: instant,
            revision,
            revisionReference: { resourceRef: product.ref, revision, revisionId: invocationId },
          })),
        },
        localizedRevisions: facts === undefined ? [] : [localizedRevision(locale, facts)],
      };
    },
    'retire-product': (call: BenchmarkOwnerRequest) => {
      const retired = decodeCall(RetireProductPayloadSchema, call);
      const product = productOf(retired.productRef);
      if (product.lifecycle !== activeLifecycle || retired.expectedRevision !== product.revision) {
        return ownerRefusal;
      }
      product.lifecycle = 'RETIRED';
      product.revision += 1;
      return { product: productJson(product) };
    },
    'set-product-localized-facts': (call: BenchmarkOwnerRequest) => {
      const { facts, locale, productRef: target } = decodeCall(SetProductLocalizedFactsPayloadSchema, call);
      productOf(target).localized.set(locale, { ...facts, name: facts.name ?? '' });
      return { changed: true, revision: 1 };
    },
    'set-product-type': (call: BenchmarkOwnerRequest) => {
      const typed = decodeCall(SetProductTypePayloadSchema, call);
      const product = productOf(typed.productRef);
      if (typed.impactBasis !== cartToken || typed.expectedProductRevision !== product.revision) {
        return ownerRefusal;
      }
      typedProducts.add(product.ref.resourceId);
      product.revision += 1;
      return {
        currentProductTypeRef: typed.nextProductTypeRef,
        productRef: product.ref,
        revision: product.revision,
        unresolvedProductRefs: [],
      };
    },
    'set-variant-attribute-override': (call: BenchmarkOwnerRequest) => {
      const {
        productRef: owner,
        values,
        variantRef: member,
      } = decodeCall(SetVariantAttributeOverridePayloadSchema, call);
      const [value] = values;
      if (!applicable.has(owner.resourceId) || value?.kind !== 'CONTROLLED') {
        return ownerRefusal;
      }
      variantValue.set(member.resourceId, value.valueRef);
      return { attributeValueSetId: allocate('2'), revision: 1, state: 'SET' };
    },
    'sku-lookup': (call: BenchmarkOwnerRequest) => {
      const { code } = decodeCall(SkuLookupRequestSchema, call);
      const variantId = skus.get(code) ?? missingId;
      const owner = products.get(variantOwner.get(variantId) ?? missingId);
      const sibling = owner?.variants.find(({ resourceId }) => resourceId !== variantId)?.resourceId;
      const swapped = mode === siblingSku && code.endsWith('p000007-XS') && sibling !== undefined;
      return {
        _tag: 'found',
        displayCode: code,
        revision: 1,
        state: 'CURRENT',
        target: { kind: 'VARIANT', tenantId: tenant, variantId: swapped ? sibling : variantId },
      };
    },
    'update-product': (call: BenchmarkOwnerRequest) => {
      const updated = decodeCall(UpdateProductPayloadSchema, call);
      const product = productOf(updated.productRef);
      if (
        updated.expectedRevision !== product.revision ||
        product.localized.size === 0 ||
        !product.variants.some(({ resourceId }) => variantLifecycle.get(resourceId) === activeLifecycle)
      ) {
        return ownerRefusal;
      }
      product.lifecycle = activeLifecycle;
      product.revision += 1;
      return { changed: true, product: productJson(product) };
    },
    'variant-history': (call: BenchmarkOwnerRequest) => {
      const { reference } = decodeCall(VariantHistoryRequestSchema, call);
      const id = reference.resourceRef.resourceId;
      const committed = variantRevision.get(id) ?? 0;
      const altered = mode === otherVariantRevision && variantOwner.get(id) === alteredProductId;
      return {
        actionInvocationId: invocationId,
        changeKind: 'CONFIRMED',
        combinationAxisRevision: 1,
        combinationKey: combinationKey(id),
        evidenceRefs: [],
        historical: true,
        lifecycle: variantLifecycle.get(id),
        productId: variantOwner.get(id),
        reason: recordedReason,
        recordedAt: instant,
        reference: { resourceRef: reference.resourceRef, revision: altered ? committed + 1 : committed },
      };
    },
  };
  const handlerFor = (path: string) => Object.entries(handlers).find(([slug]) => slug === slugOf(path))?.[1];
  const transport: BenchmarkOwnerTransport = (call) =>
    Effect.gen(function* recordOwnerCall() {
      calls.push(call);
      counter.outstanding += 1;
      counter.peak = Math.max(counter.peak, counter.outstanding);
      yield* Effect.sleep('1 millis');
      counter.outstanding -= 1;
      const handler = handlerFor(call.path);
      const body = handler === undefined ? ownerRefusal : handler(call);
      if (body === ownerRefusal) {
        return { body: null, status: handler === undefined ? 404 : 409 } satisfies BenchmarkOwnerReply;
      }
      return { body, status: 200 } satisfies BenchmarkOwnerReply;
    });
  return { calls, counter, replyOrders, transport };
};

const seedTarget = (value: number, tenant = tenantId) => ({ ...seller, seed: value, tenantId: tenant });
/** What an untyped caller (CLI argument, JSON config) may pass where a seed is expected. */
type UncheckedSeed = bigint | boolean | number | string | null;
/**
 * Carries an unchecked value past the static seed type (`number & UncheckedSeed` is `number`),
 * proving that only the runtime decoder decides.
 */
const typedSeedHolder = () => ({ seed: 0 });
const uncheckedSeed = (value: UncheckedSeed) => Object.assign(typedSeedHolder(), { seed: value }).seed;
const recordedImport = (mode: ReadMode, value = seed, tenant = tenantId) =>
  Effect.gen(function* runRecordedImport() {
    const owner = makeRecordingOwner(mode, tenant);
    const outcome = yield* Effect.result(runBenchmarkSeed(seedTarget(value, tenant), owner.transport, population));
    return { ...owner, outcome };
  });
const recordedProof = () =>
  Effect.gen(function* runFaithfulImport() {
    const owner = makeRecordingOwner(faithful);
    const proof = yield* runBenchmarkSeed(seedTarget(seed), owner.transport, population);
    return { ...owner, proof };
  });
type RecordedProof = Effect.Success<ReturnType<typeof recordedProof>>;
const writesOf = (calls: readonly BenchmarkOwnerRequest[]) =>
  calls
    .filter(({ path }) => path.includes('/actions/'))
    .map(({ idempotencyKey, path, payload }) => ({ key: Option.getOrElse(idempotencyKey, () => ''), path, payload }))
    .toSorted((left, right) => (left.key < right.key ? -1 : 1));
/** Every client-proposed global identity of one import: the unit, the created Variants and the packages. */
const proposedIds = (calls: readonly BenchmarkOwnerRequest[]) => [
  ...payloadsOf(calls, CreateProductUnitPayloadSchema).map(({ unitRef }) => unitRef.resourceId),
  ...payloadsOf(calls, CreateVariantPayloadSchema).map(({ variantRef: proposed }) => proposed.resourceId),
  ...payloadsOf(calls, CreatePackageDefinitionPayloadSchema).map(({ definitionRef }) => definitionRef.resourceId),
];
const productNames = (calls: readonly BenchmarkOwnerRequest[]) =>
  payloadsOf(calls, CreateProductPayloadSchema).map(({ name }) => name);
const boundProduct = (binding: BenchmarkBinding, ordinal: number) =>
  binding.products[benchmarkProduct(seed, ordinal, population).id];
const measuredScope = {
  channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: seller.marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: seller.legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  storefrontRef: {
    moduleId: 'commerce.storefront-registry',
    resourceId: seller.storefrontApplicationId,
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId,
  },
};

/** Real routes and scopes, schema-valid payloads and bounded in-flight work under delayed replies. */
const assertRoutes = ({ calls, counter }: RecordedProof) => {
  // Exactly the owner definitions with a required legal-entity scope receive the measured seller.
  const sellerScoped = new Set<unknown>([
    ConfigurationRequestSchema,
    CreateApplicabilityBindingPayloadSchema,
    GtinCurrentRequestSchema,
    SkuLookupRequestSchema,
  ]);
  for (const call of calls) {
    const schema = schemaOf(call);
    expect(schema).toBeDefined();
    expect(
      schema !== undefined &&
        Result.isSuccess<unknown, Schema.SchemaError>(
          Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(call.payload),
        ),
    ).toBe(true);
    expect(call.path.startsWith('/catalog-api/')).toBe(call.audience === 'catalog');
    expect(call.path.startsWith('/assortment-api/')).toBe(call.audience === 'assortment');
    expect(Option.isSome(call.idempotencyKey)).toBe(call.path.includes('/actions/'));
    expect(Option.getOrNull(call.legalEntityId)).toBe(sellerScoped.has(schema) ? seller.legalEntityId : null);
  }
  expect(calls.filter(({ audience }) => audience === cartAudience).map(({ path }) => path)).toEqual([
    '/commerce-cart-api/reads/open-selection-population',
  ]);
  const keys = calls.flatMap(({ idempotencyKey }) => Option.toArray(idempotencyKey));
  expect(new Set(keys).size).toBe(keys.length);
  expect(counter.peak).toBeGreaterThan(1);
  expect(counter.peak).toBeLessThanOrEqual(benchmarkImportBounds.inFlight);
  expect(counter.outstanding).toBe(0);
};

/** The write binding holds owner-issued identities, five confirmed members and their exact code targets. */
const assertMembers = ({ calls, proof: { binding } }: RecordedProof) => {
  const created = payloadsOf(calls, CreateVariantPayloadSchema);
  const confirmed = payloadsOf(calls, ConfirmVariantCombinationPayloadSchema);
  const skuWrites = payloadsOf(calls, AssignSkuPayloadSchema);
  const gtinWrites = payloadsOf(calls, ConfirmGtinPayloadSchema);
  const packageWrites = payloadsOf(calls, CreatePackageDefinitionPayloadSchema);
  expect(Object.keys(binding.products)).toHaveLength(population);
  for (const [ordinal, product] of fixtures(seed).entries()) {
    const bound = binding.products[product.id];
    const owned = bound?.productRef.resourceId;
    expect(owned).toBe(allocatedProductId(ordinal));
    expect(owned).not.toBe(product.id);
    expect(created.filter(({ productRef: owner }) => owner.resourceId === owned)).toHaveLength(4);
    const members = confirmed.filter(({ productRef: owner }) => owner.resourceId === owned);
    expect(new Set(members.map(({ variantRef: member }) => member.resourceId)).size).toBe(5);
    for (const member of product.variants) {
      const committed = bound?.members[member.id];
      expect(skuWrites.find(({ code }) => code === member.sku)?.target).toEqual({
        kind: 'VARIANT',
        tenantId,
        variantId: committed?.variantRef.resourceId,
      });
      expect(gtinWrites.find(({ code }) => code === member.package.gtin)?.target).toEqual({
        kind: packageLevel,
        packageDefinitionId: committed?.packageDefinitionRef.resourceId,
        tenantId,
      });
      const content = packageWrites.find(
        ({ definitionRef }) => definitionRef.resourceId === committed?.packageDefinitionRef.resourceId,
      )?.content;
      expect(content?.amount).toBe('2');
      expect(content?.form).toEqual({ productRef: bound?.productRef, variantRef: committed?.variantRef });
    }
  }
};

/** The Product each lifecycle or visibility write targets, or null for any other call. */
const dispositionTarget = (call: BenchmarkOwnerRequest) => {
  const schema = schemaOf(call);
  if (schema === UpdateProductPayloadSchema) {
    return decodeCall(UpdateProductPayloadSchema, call).productRef.resourceId;
  }
  if (schema === RetireProductPayloadSchema) {
    return decodeCall(RetireProductPayloadSchema, call).productRef.resourceId;
  }
  const selector = schema === CreateRulePayloadSchema ? decodeCall(CreateRulePayloadSchema, call).selector : null;
  return selector?.kind === 'PRODUCT' ? selector.productRef.resourceId : null;
};

/** Category, localized facts and visibility dispositions, in the order that leaves the final fixtures. */
const assertDispositions = ({ calls, proof: { binding } }: RecordedProof) => {
  const assignments = payloadsOf(calls, AddProductCategoryAssignmentPayloadSchema);
  const facts = payloadsOf(calls, SetProductLocalizedFactsPayloadSchema);
  for (const [ordinal, product] of fixtures(seed).entries()) {
    const owned = binding.products[product.id]?.productRef.resourceId;
    expect(assignments.find(({ productRef: owner }) => owner.resourceId === owned)?.categoryRef).toEqual(
      ordinal === population - 1 ? binding.categories.rare : binding.categories.common,
    );
    for (const locale of ['cs', 'en'] as const) {
      const written = facts.find((fact) => fact.locale === locale && fact.productRef.resourceId === owned);
      expect(written?.facts).toEqual(
        product.description === undefined
          ? { name: product.title[locale] }
          : { description: product.description[locale], name: product.title[locale] },
      );
    }
  }
  const rules = payloadsOf(calls, CreateRulePayloadSchema);
  const denied = rules.filter(({ effect }) => effect === 'DENY').map(({ selector }) => selector);
  expect(rules).toHaveLength(population);
  expect(rules.every(({ purpose }) => purpose === 'VISIBILITY')).toBe(true);
  expect(denied).toHaveLength(2);
  expect(denied).toEqual(
    expect.arrayContaining(
      [0, 1].map((ordinal) => ({ kind: 'PRODUCT', productRef: boundProduct(binding, ordinal)?.productRef })),
    ),
  );
  const withdrawn = allocatedProductId(1);
  expect(payloadsOf(calls, RetireProductPayloadSchema).map(({ productRef: owner }) => owner.resourceId)).toEqual([
    withdrawn,
  ]);
  expect(calls.filter((call) => dispositionTarget(call) === withdrawn).map(({ path }) => slugOf(path))).toEqual([
    'update-product',
    'create-rule',
    'retire-product',
  ]);
  const created = payloadsOf(calls, CreateApplicabilityBindingPayloadSchema);
  expect(new Set(created.map(({ ruleRevisionRef }) => ruleRevisionRef.sourceRef.resourceId)).size).toBe(population);
  for (const applicability of created) {
    expect(applicability.ruleRevisionRef.revision).toBe('1');
    expect(applicability.audience).toEqual({ kind: 'SHARED' });
    expect(applicability.commercialScope).toEqual(measuredScope);
  }
};

interface ExpectedGrant {
  readonly attributeDefinitionId?: string;
  readonly field: string;
  readonly language?: string;
  readonly memberVariantId?: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly use: string;
}

const grantKeyOf = (grant: ExpectedGrant) =>
  [
    grant.field,
    grant.use,
    grant.resourceType,
    grant.resourceId,
    grant.language ?? '',
    grant.memberVariantId ?? '',
    grant.attributeDefinitionId ?? '',
  ].join('|');
const labelKeyOf = (resourceType: string, resourceId: string, locale: string, label: string) =>
  [resourceType, resourceId, locale, label].join('|');
const bothLanguages = ['cs', 'en'] as const;
const typeOf = (kind: string) => `commerce.catalog.${kind}`;
const expectGrants = (
  uses: readonly string[],
  target: Omit<ExpectedGrant, 'use'>,
  languages: readonly (string | undefined)[] = [undefined],
) =>
  languages.flatMap((language) =>
    uses.map((use) => grantKeyOf(language === undefined ? { ...target, use } : { ...target, language, use })),
  );
const displayMatch = ['DISPLAY', 'MATCH'];

/** The complete grant and label set the workload needs, written out independently of the seeder. */
const expectedDiscovery = (binding: BenchmarkBinding) => {
  const categoryLabels = {
    common: { cs: commonTitle, en: 'Benchmark shirts' },
    rare: { cs: 'Vzácné košile', en: 'Rare benchmark shirts' },
  };
  const definition = binding.sizeDefinition.resourceId;
  const setup = {
    grants: [
      ...(['common', 'rare'] as const).flatMap((selectivity) => {
        const category = { resourceId: binding.categories[selectivity].resourceId, resourceType: typeOf(categoryKind) };
        return [
          ...expectGrants(['DISPLAY', 'FACET'], { ...category, field: 'CATEGORY_IDENTITY' }),
          ...expectGrants(displayMatch, { ...category, field: 'CATEGORY_LABEL' }, bothLanguages),
        ];
      }),
      ...expectGrants(
        ['DISPLAY'],
        { field: 'ATTRIBUTE_LABEL', resourceId: definition, resourceType: typeOf(definitionKind) },
        bothLanguages,
      ),
      ...Object.values(binding.sizeValues).flatMap(({ resourceId }) =>
        expectGrants(
          displayMatch,
          { field: 'CONTROLLED_VALUE_LABEL', resourceId, resourceType: typeOf(sizeKind) },
          bothLanguages,
        ),
      ),
    ],
    labels: [
      ...(['common', 'rare'] as const).flatMap((selectivity) =>
        bothLanguages.map((locale) =>
          labelKeyOf(
            typeOf(categoryKind),
            binding.categories[selectivity].resourceId,
            locale,
            categoryLabels[selectivity][locale],
          ),
        ),
      ),
      labelKeyOf(typeOf(definitionKind), definition, 'cs', 'Velikost'),
      labelKeyOf(typeOf(definitionKind), definition, 'en', 'Size'),
      ...Object.entries(binding.sizeValues).flatMap(([size, { resourceId }]) =>
        bothLanguages.map((locale) => labelKeyOf(typeOf(sizeKind), resourceId, locale, size)),
      ),
    ],
  };
  const products = fixtures(seed).flatMap((product) => {
    const bound = binding.products[product.id];
    const owned = { resourceId: bound?.productRef.resourceId ?? missingId, resourceType: typeOf('product') };
    return [
      ...expectGrants(displayMatch, { ...owned, field: 'PRODUCT_TITLE' }, bothLanguages),
      ...(product.description === undefined
        ? []
        : expectGrants(displayMatch, { ...owned, field: 'PRODUCT_DESCRIPTION' }, bothLanguages)),
      ...Object.values(bound?.members ?? {}).flatMap(({ packageDefinitionRef, variantRef: member }) => {
        const variant = {
          memberVariantId: member.resourceId,
          resourceId: member.resourceId,
          resourceType: typeOf('variant'),
        };
        const memberPackage = {
          memberVariantId: member.resourceId,
          resourceId: packageDefinitionRef.resourceId,
          resourceType: typeOf(packageKind),
        };
        return [
          ...expectGrants(['DISPLAY'], { ...variant, field: 'VARIANT_IDENTITY' }),
          ...expectGrants(['LOOKUP'], { ...variant, field: 'SKU' }),
          ...expectGrants(['DISPLAY', 'FACET'], {
            ...variant,
            attributeDefinitionId: definition,
            field: 'VARIANT_AXIS_VALUE',
          }),
          ...expectGrants(['LOOKUP'], { ...memberPackage, field: 'GTIN' }),
          ...expectGrants(['DISPLAY'], { ...memberPackage, field: 'PACKAGE_ROLE' }),
        ];
      }),
    ];
  });
  return { grants: [...setup.grants, ...products].toSorted(), labels: setup.labels.toSorted() };
};

/** The complete B2C Guest grant and label set, in chunks within the action's 50-change bound. */
const assertDiscovery = ({ calls, proof: { binding } }: RecordedProof) => {
  const governed = payloadsOf(calls, GovernDiscoveryAuthorityPayloadSchema);
  const changes = governed.flatMap(({ changes: batch }) => batch);
  expect(governed.every(({ changes: batch }) => batch.length <= benchmarkImportBounds.discoveryChanges)).toBe(true);
  expect(changes.length).toBeGreaterThan(benchmarkImportBounds.discoveryChanges * 2);
  const grants = changes.flatMap((change) => (change.kind === 'FIELD_GRANT' ? [change.decision] : []));
  const labels = changes.flatMap((change) => (change.kind === 'LOCALIZED_LABEL' ? [change.decision] : []));
  expect(grants.length + labels.length).toBe(changes.length);
  expect(
    grants.every(
      ({ state, target }) =>
        state === 'GRANTED' && target.scope === 'B2C_GUEST_DISCOVERY' && target.tenantId === tenantId,
    ),
  ).toBe(true);
  expect(labels.every(({ state, tenantId: owner }) => state === 'APPROVED' && owner === tenantId)).toBe(true);
  expect({
    grants: grants.map(({ target, use }) => grantKeyOf({ ...target, use })).toSorted(),
    labels: labels
      .map(({ label, locale, resourceId, resourceType }) => labelKeyOf(resourceType, resourceId, locale, label))
      .toSorted(),
  }).toEqual(expectedDiscovery(binding));
};

/** Detail and member replies come back in orders independent of each other and of the write order. */
const assertIndependentOrder = ({ proof: { binding }, replyOrders: { detail: details, recorded } }: RecordedProof) => {
  const ordered = fixtures(seed).map((product) =>
    product.variants.map(({ id }) => binding.products[product.id]?.members[id]?.variantRef.resourceId ?? missingId),
  );
  expect(details).toHaveLength(population);
  expect(recorded).toHaveLength(population);
  const written = new Set(ordered.map((ids) => ids.join(',')));
  const listedOrders = new Set(recorded.map((ids) => ids.join(',')));
  expect(details.filter((ids) => written.has(ids.join(',')) || listedOrders.has(ids.join(',')))).toEqual([]);
  expect(recorded.filter((ids) => written.has(ids.join(',')))).toEqual([]);
  // The same membership, joined only by identity.
  expect(details.map((ids) => ids.toSorted().join(',')).toSorted()).toEqual(
    ordered.map((ids) => ids.toSorted().join(',')).toSorted(),
  );
};

/** The readback walks a multi-page root-to-end chain after the writes and keeps the retired Product. */
const assertReadback = ({ calls, proof: { binding, lastProduct, snapshot } }: RecordedProof) => {
  const pages = payloadsOf(calls, CatalogProductInventoryRequestSchema);
  const ordered = fixtures(seed)
    .map((_, ordinal) => allocatedProductId(ordinal))
    .toSorted();
  expect(pages.map((page) => (page.kind === 'root' ? 'root' : page.cursor.afterProductId))).toEqual([
    'root',
    ordered[9],
    ordered[19],
    ordered[29],
  ]);
  expect(pages.every(({ limit }) => limit === benchmarkImportBounds.inventoryPage)).toBe(true);
  const order = calls.map((call) => schemaOf(call));
  expect(order.lastIndexOf(GovernDiscoveryAuthorityPayloadSchema)).toBeLessThan(
    order.indexOf(CatalogProductInventoryRequestSchema),
  );
  const withdrawn = snapshot.products.find(({ lifecycle }) => lifecycle === 'RETIRED');
  expect(withdrawn?.productRef.resourceId).toBe(allocatedProductId(1));
  expect(withdrawn?.variants).toHaveLength(5);
  expect(withdrawn?.decision).toBe('DENY');
  expect(lastProduct.productRef.resourceId).toBe(ordered.at(-1));
  expect(lastProduct.productRef).toEqual(boundProduct(binding, 13)?.productRef);
  expect(lastProduct.productRef).not.toEqual(boundProduct(binding, population - 1)?.productRef);
};

/** The verified write binding drives the fixed workload with the recorded owner refs. */
const assertHandoff = ({ proof: { binding } }: RecordedProof) => {
  const handed = Result.getOrThrow(benchmarkWorkload(seed, binding));
  expect(handed).toHaveLength(3000);
  expect(
    handed.every(({ operation, payload }) =>
      Result.isSuccess<unknown, Schema.SchemaError>(payloadSchemas[operation](payload)),
    ),
  ).toBe(true);
  const rareFixture = benchmarkProduct(seed, population - 1, population);
  const rare = binding.products[rareFixture.id];
  const rareMembers = rareFixture.variants.map(({ id }) => rare?.members[id]?.variantRef);
  expect(handed[2]).toMatchObject({
    expected: { memberWitnesses: rareMembers.slice(0, 1), productCount: 1, requiredProductRef: rare?.productRef },
    payload: {
      filters: {
        attributes: [
          {
            definitionRef: binding.sizeDefinition,
            values: [{ kind: 'controlled', valueRef: binding.sizeValues.XS }],
          },
        ],
        categories: [binding.categories.rare],
      },
    },
  });
  expect(handed[1]).toMatchObject({
    expected: {
      first: {
        productRef: rare?.productRef,
        reason: { codeKind: 'sku', target: { kind: 'variant', variantRef: rareMembers[0] } },
      },
    },
  });
  const chairFixture = benchmarkProduct(seed, 5, population);
  const chair = binding.products[chairFixture.id];
  const chairPackage = chair?.members[chairFixture.variants[0]?.id ?? missingId]?.packageDefinitionRef;
  expect(handed[16]).toMatchObject({
    expected: {
      first: {
        productRef: chair?.productRef,
        reason: { codeKind: 'gtin', target: { kind: 'package_level', packageDefinitionRef: chairPackage } },
      },
    },
  });
  expect(handed[43]).toMatchObject({
    expected: { first: { productRef: chair?.productRef, reason: { mechanism: 'exact_title' } } },
  });
};

describe('D26 capacity fixture and workload', () => {
  it('pins capacity and distinguishes explicitly configured Guest Products from mandatory blocked cohorts', () => {
    expect(benchmarkFixture).toMatchObject({ batchSize: 250, products: 100_000, variants: 500_000 });
    expect(benchmarkImportBounds).toEqual({ discoveryChanges: 50, inFlight: 8, inventoryPage: 100 });
    expect(benchmarkCohorts).toMatchObject({
      blocked: {
        b2b: 'B2B admission and disclosure',
        comparableListing: 'Comparable owner price and availability',
        content: 'D23 public Content',
        defaultGroups: 'Default all-group configuration with ready non-Product groups',
      },
      completeH5: false,
      missingStatus: 'BLOCKED',
      scope: 'Explicitly configured Guest Product subset',
    });
    expect(benchmarkEligibleCount(100_000, 'common')).toBe(99_997);
    expect(benchmarkEligibleCount(100_000, 'rare')).toBe(1);
    expect(request(3, 'autocomplete')?.expected).toEqual({ requiredProductRef: productRef(2) });
  });

  it('replays 3,000 scheduled strict POST requests in fixed triplets', () => {
    expect(workload).toEqual(buildWorkload());
    expect(workload[0]).not.toEqual(buildWorkload(43)[0]);
    expect(workload).toHaveLength(3000);
    expect(workload.map(({ operation }) => operation)).toEqual(
      Array.from({ length: 1000 }, () => ['autocomplete', 'full', 'filtered']).flat(),
    );
    expect(
      workload.every(
        ({ method, operation, payload }) =>
          method === 'POST' && Result.isSuccess<unknown, Schema.SchemaError>(payloadSchemas[operation](payload)),
      ),
    ).toBe(true);
    expect(workload.map(({ path }) => path)).toEqual(
      Array.from({ length: 1000 }, () => [
        '/oauth/storefront/search/suggestions',
        '/oauth/storefront/search/full',
        '/oauth/storefront/search',
      ]).flat(),
    );
  });

  it('requires the exact first Product and target for SKU and package-level GTIN', () => {
    expect(benchmarkWorkloadProfile.fullSearchSort).toBe('RELEVANCE');
    expect(request(0, 'full')).toMatchObject({
      expected: {
        first: {
          productRef: productRef(31),
          reason: { codeKind: 'sku', kind: 'current_code', target: { kind: 'variant', variantRef: variantRef(31, 0) } },
        },
      },
      payload: { languageTag: 'cs', query: 'd260000002ap000031-XS' },
    });
    expect(request(5, 'full')).toMatchObject({
      expected: {
        first: {
          productRef: productRef(5),
          reason: {
            codeKind: 'gtin',
            kind: 'current_code',
            target: { kind: 'package_level', packageDefinitionRef: packageRef(5, 0) },
          },
        },
      },
      payload: { languageTag: 'en', query: '2000000000268' },
    });
  });

  it('pins both localized ambiguous requests, direct prefix, attested morphology and no cross-language expansion', () => {
    expect(request(6, 'full')).toMatchObject({
      expected: { orderedProductRefs: [productRef(3), productRef(4)] },
      payload: { languageTag: 'cs', query: csPhrase },
    });
    expect(request(8, 'full')).toMatchObject({
      expected: { orderedProductRefs: [productRef(2), productRef(3)] },
      payload: { languageTag: 'en', query: enPhrase },
    });
    expect(request(6, 'full')?.expected).not.toMatchObject({ orderedProductRefs: [productRef(2), productRef(3)] });
    expect(request(14, 'full')).toMatchObject({
      expected: {
        first: {
          productRef: productRef(5),
          reason: { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' },
        },
      },
      payload: { languageTag: 'cs', query: 'Židle d260000002ap000005' },
    });
    expect(request(7, 'full')).toMatchObject({
      expected: { orderedProductRefs: [productRef(5)], textReason: { field: 'PRODUCT_TITLE', mechanism: 'prefix' } },
      payload: { languageTag: 'cs', query: 'zidl' },
    });
    expect(request(9, 'full')).toMatchObject({
      expected: {
        orderedProductRefs: [productRef(5)],
        textReason: { field: 'PRODUCT_TITLE', mechanism: 'morphology' },
      },
      payload: { languageTag: 'cs', query: 'zidlemi' },
    });
    expect(request(10, 'full')).toMatchObject({
      expected: { orderedProductRefs: [productRef(5)], textReason: { field: 'PRODUCT_TITLE', mechanism: 'direct' } },
      payload: { languageTag: 'cs', query: 'zidle' },
    });
    expect(request(11, 'full')).toMatchObject({
      expected: { orderedProductRefs: [] },
      payload: { languageTag: 'en', query: 'zidlemi' },
    });
    expect(request(13, 'full')).toMatchObject({
      expected: { orderedProductRefs: [productRef(6)], textReason: { field: 'PRODUCT_TITLE', mechanism: 'typo' } },
      payload: { languageTag: 'en', query: 'phnoe' },
    });
  });

  it('pins rare facet prospective Product counts and selected Variant witnesses', () => {
    const values = [sizeValues.XS, sizeValues.S, sizeValues.M, sizeValues.L, sizeValues.XL].map((valueRef) => ({
      kind: 'controlled',
      valueRef,
    }));
    for (const [index, triplet] of [0, 12].entries()) {
      const listing = request(triplet, 'filtered');
      expect(listing?.expected).toEqual({
        facet: { definitionRef: sizeDefinition, values: values.map((value) => ({ count: 1, value })) },
        memberWitnesses: Array.from({ length: index + 1 }, (_, position) => variantRef(31, position)),
        productCount: 1,
        requiredProductRef: productRef(31),
      });
      expect(listing).toMatchObject({
        payload: {
          filters: {
            attributes: [{ definitionRef: sizeDefinition, values: values.slice(0, index + 1) }],
            categories: [categories.rare],
          },
        },
      });
    }
  });

  it('puts the common TITLE_ASC terminal Product after the first page without a fabricated cursor', () => {
    expect(request(4, 'filtered')?.payload).toEqual({
      facets: 'include',
      filters: { categories: [categories.common] },
      languageTag: 'cs',
      pageSize: 24,
      sort: 'TITLE_ASC',
    });
    expect(request(4, 'filtered')?.expected).toEqual({ productCount: 29, terminalRef: productRef(30) });
    const sorted = makeSnapshot()
      .products.filter(({ categoryRefs, decision }) => decision === 'ALLOW' && categoryRefs.includes(categories.common))
      .toSorted((left, right) => left.title.cs.localeCompare(right.title.cs, 'cs'));
    expect(sorted.slice(0, 24).map((product) => product.productRef)).not.toContainEqual(productRef(30));
    expect(sorted.at(-1)?.productRef).toEqual(productRef(30));
  });

  it.effect('checks seed-specific owner readback and finds the true non-ordinal source witness', () =>
    Effect.gen(function* verifyReadback() {
      const snapshot = makeSnapshot();
      const binding = makeBinding(seed);
      const target = { seed, tenantId };
      const proof = yield* verifyBenchmarkPopulation(target, binding, {
        ...snapshot,
        products: snapshot.products.toReversed(),
      });
      expect(proof.lastProduct.productRef).toEqual(productRef(0));
      expect(Object.keys(proof).toSorted()).toEqual(['binding', 'lastProduct', 'snapshot']);
      const foreignDefinition = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          { ...binding, sizeDefinition: { ...sizeDefinition, tenantId: 'c3bc8ab5-ef6a-4a46-90a0-060a6ea29556' } },
          snapshot,
        ),
      );
      expect(foreignDefinition).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'size definition' },
      });
      const collapsedValues = { ...sizeValues, S: sizeValues.XS };
      const collapsed = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          { ...binding, sizeValues: collapsedValues },
          {
            ...snapshot,
            products: snapshot.products.map((product) => ({
              ...product,
              variants: product.variants.map((variant) => ({
                ...variant,
                sizeValueRef: variant.sizeValueRef === sizeValues.S ? sizeValues.XS : variant.sizeValueRef,
              })),
            })),
            sizeAxis: { ...snapshot.sizeAxis, values: collapsedValues },
          },
        ),
      );
      expect(collapsed).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'size definition values' },
      });
      const malformedValues = { ...sizeValues, XS: { ...sizeValues.XS, resourceId: 'not-a-uuid' } };
      const malformedBinding = { ...binding, sizeValues: malformedValues };
      const malformedSnapshot = {
        ...snapshot,
        products: snapshot.products.map((product) => ({
          ...product,
          variants: product.variants.map((variant) => ({
            ...variant,
            sizeValueRef: variant.sizeValueRef === sizeValues.XS ? malformedValues.XS : variant.sizeValueRef,
          })),
        })),
        sizeAxis: { ...snapshot.sizeAxis, values: malformedValues },
      };
      const malformed = yield* Effect.result(verifyBenchmarkPopulation(target, malformedBinding, malformedSnapshot));
      expect(malformed).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'size definition values' },
      });
      expect(Result.isFailure(benchmarkWorkload(seed, malformedBinding))).toBe(true);
      const wrongSeed = yield* Effect.result(
        verifyBenchmarkPopulation({ seed: 43, tenantId }, makeBinding(43), snapshot),
      );
      expect(wrongSeed).toMatchObject({ failure: { fact: 'localized title' } });
      const mutateFirst = (mutate: (product: BenchmarkOwnerProduct) => BenchmarkOwnerProduct) => ({
        ...snapshot,
        products: snapshot.products.map((product, index) => (index === 0 ? mutate(product) : product)),
      });
      yield* Effect.forEach([Number.NaN, Infinity, 1.5, 0], (revision) =>
        Effect.gen(function* checkInvalidRevisions() {
          const invalidProduct = yield* Effect.result(
            verifyBenchmarkPopulation(
              target,
              binding,
              mutateFirst((p) => ({ ...p, revision })),
            ),
          );
          const invalidVariant = yield* Effect.result(
            verifyBenchmarkPopulation(
              target,
              binding,
              mutateFirst((p) => replaceFirstVariantRevision(p, revision)),
            ),
          );
          expect(invalidProduct).toMatchObject({
            failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'Product identity/revision' },
          });
          expect(invalidVariant).toMatchObject({
            failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'Variant size relation' },
          });
        }),
      );
      const missingLast = yield* Effect.result(
        verifyBenchmarkPopulation(target, binding, { ...snapshot, products: snapshot.products.slice(1) }),
      );
      const missingRetiredMember = yield* Effect.result(
        verifyBenchmarkPopulation(target, binding, {
          ...snapshot,
          products: snapshot.products.map((product) =>
            product.lifecycle === 'RETIRED' ? { ...product, variants: product.variants.slice(1) } : product,
          ),
        }),
      );
      expect(missingLast).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'distinct Products' },
      });
      expect(missingRetiredMember).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'distinct Variants' },
      });
      const wrongCategory = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          binding,
          mutateFirst((p) => ({ ...p, categoryRefs: [] })),
        ),
      );
      expect(wrongCategory).toMatchObject({ failure: { fact: 'category assignment' } });
      const noDeny = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          binding,
          mutateFirst((p) => ({ ...p, decision: 'ALLOW' })),
        ),
      );
      expect(noDeny).toMatchObject({ failure: { fact: 'disclosure decision' } });
      const swappedSku = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          binding,
          mutateFirst((product) => ({
            ...product,
            variants: product.variants.map((variant, position, members) => ({
              ...variant,
              sku: members[position === 0 ? 1 : 0]?.sku ?? variant.sku,
            })),
          })),
        ),
      );
      expect(swappedSku).toMatchObject({ failure: { fact: 'Variant SKU relation' } });
      const firstFixture = benchmarkProduct(seed, 0, population);
      const firstBound = binding.products[firstFixture.id];
      const [, small] = firstFixture.variants;
      if (!firstBound || !small) {
        yield* Effect.die('Missing first fixture Product binding or S member');
        return;
      }
      const extraSmallPackage = packageRef(0, 0);
      const packageAlias = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          {
            ...binding,
            products: {
              ...binding.products,
              [firstFixture.id]: {
                ...firstBound,
                members: {
                  ...firstBound.members,
                  [small.id]: { packageDefinitionRef: extraSmallPackage, variantRef: variantRef(0, 1) },
                },
              },
            },
          },
          mutateFirst((product) => ({
            ...product,
            variants: product.variants.map((variant, position) =>
              position === 1
                ? {
                    ...variant,
                    package: { ...variant.package, definitionRef: extraSmallPackage, gtinTargetRef: extraSmallPackage },
                  }
                : variant,
            ),
          })),
        ),
      );
      expect(packageAlias).toMatchObject({
        failure: { _tag: 'BenchmarkPopulationMismatch', fact: 'distinct package definitions' },
      });
      const wrongPackage = yield* Effect.result(
        verifyBenchmarkPopulation(
          target,
          binding,
          mutateFirst((p) => ({
            ...p,
            variants: p.variants.map((v) => ({ ...v, package: { ...v.package, memberRef: variantRef(1, 0) } })),
          })),
        ),
      );
      expect(wrongPackage).toMatchObject({ failure: { fact: 'Variant package relation' } });
    }),
  );

  it.live(
    'imports through governed owner actions, reads back independently and hands the binding to the workload',
    () =>
      Effect.gen(function* governedImport() {
        const recorded = yield* recordedProof();
        assertRoutes(recorded);
        assertMembers(recorded);
        assertDispositions(recorded);
        assertDiscovery(recorded);
        assertReadback(recorded);
        assertIndependentOrder(recorded);
        assertHandoff(recorded);
      }),
  );

  it.live('refuses a proof when the independent reads disagree with identical successful writes', () =>
    Effect.gen(function* alteredReads() {
      const reference = yield* recordedImport(faithful);
      const modes = [
        [omitLastProduct, 'distinct Products'],
        [siblingSku, 'Variant SKU relation'],
        [omitRetiredMember, 'distinct Variants'],
        [extraDraftVariant, 'Variant population'],
        [emptyMorePage, 'inventory root-to-end chain'],
        [missingThrough, 'inventory root-to-end chain'],
        [futureBinding, 'disclosure decision'],
        [foreignUnit, 'Variant package relation'],
        [otherVariantRevision, 'Variant size relation'],
        [siblingClassification, 'category assignment'],
        [foreignAxisDefinition, 'size definition'],
      ] as const;
      const altered = yield* Effect.forEach(modes, ([mode]) => recordedImport(mode), { concurrency: 1 });
      expect(Result.isSuccess(reference.outcome)).toBe(true);
      expect(altered.map(({ calls }) => writesOf(calls))).toEqual(altered.map(() => writesOf(reference.calls)));
      expect(altered.map(({ outcome }) => outcome)).toMatchObject(
        modes.map(([, fact]) => ({ failure: { _tag: 'BenchmarkPopulationMismatch', fact } })),
      );
    }),
  );

  it.live('uses a client-proposed package only after the owner confirms both returned identities', () =>
    Effect.gen(function* siblingContent() {
      const substituted = yield* recordedImport(siblingContentRevision);
      expect(substituted.outcome).toMatchObject({
        failure: { _tag: 'BenchmarkOwnerFailure', path: '/catalog-api/catalog/actions/create-package-definition' },
      });
      const proposed = new Set(
        payloadsOf(substituted.calls, CreatePackageDefinitionPayloadSchema).map(
          ({ definitionRef }) => definitionRef.resourceId,
        ),
      );
      const activated = payloadsOf(substituted.calls, ActivatePackageDefinitionPayloadSchema);
      expect(activated.filter(({ expectedCurrent }) => !proposed.has(expectedCurrent.resourceRef.resourceId))).toEqual(
        [],
      );
    }),
  );

  it.live('proposes disjoint global identities for two measured tenants seeded with the same seed', () =>
    Effect.gen(function* twoTenants() {
      const [first, second] = yield* Effect.forEach(
        [tenantId, foreignTenantId],
        (tenant) => recordedImport(faithful, seed, tenant),
        { concurrency: 1 },
      );
      const left = proposedIds(first?.calls ?? []);
      const right = new Set(proposedIds(second?.calls ?? []));
      expect(
        [first?.outcome, second?.outcome].map((outcome) => outcome !== undefined && Result.isSuccess(outcome)),
      ).toEqual([true, true]);
      expect(left).toHaveLength(1 + population * 4 + population * 5);
      expect(right.size).toBe(left.length);
      expect(left.filter((id) => right.has(id))).toEqual([]);
    }),
  );

  it.live('routes every import call through the native setup gateway with its declared audience and scope', () =>
    Effect.gen(function* nativeRoutes() {
      const { calls } = yield* recordedImport(faithful);
      const issued: unknown[] = [];
      const origins = new Map([
        ['assortment', 'http://127.0.0.1:4101'],
        ['catalog', 'http://127.0.0.1:4102'],
        [cartAudience, 'http://127.0.0.1:4103'],
      ]);
      const ingress: BenchmarkNativeGateway = {
        compositionRevision: 'composition-1',
        ownerOrigins: origins,
        shell: {
          issueFixtureSetupGateway: (input) =>
            Effect.sync(() => {
              issued.push(input);
              return { token: 'setup-token' };
            }),
        },
      };
      const distinct = [...new Map(calls.map((call) => [call.path, call])).values()];
      const routed = yield* Effect.forEach(
        distinct,
        (call) => Effect.result(benchmarkNativeRoute(ingress, call)).pipe(Effect.map((outcome) => ({ call, outcome }))),
        { concurrency: 1 },
      );
      const sellerPaths = new Set([
        '/assortment-api/assortment/actions/create-applicability-binding',
        '/assortment-api/reads/configuration',
        '/catalog-api/reads/gtin-current',
        '/catalog-api/reads/sku-lookup',
      ]);
      const governed = routed.filter(({ call }) => call.audience !== cartAudience);
      expect(governed.map(({ outcome }) => Result.isSuccess(outcome))).toEqual(governed.map(() => true));
      for (const { call, outcome } of governed) {
        const route = Result.getOrThrow(outcome);
        expect(route.url).toBe(`${origins.get(call.audience)}${call.path}`);
        expect(route.headers.get('authorization')).toBe('Bearer setup-token');
        expect(route.headers.get('idempotency-key')).toBe(Option.getOrNull(call.idempotencyKey));
      }
      expect(issued).toEqual(
        governed.map(({ call }) =>
          sellerPaths.has(call.path)
            ? { audience: call.audience, legalEntityId: seller.legalEntityId }
            : { audience: call.audience },
        ),
      );
      // Provider gap: the setup gateway declares no Cart audience, so the Cart impact basis read fails closed.
      expect(routed.filter(({ call }) => call.audience === cartAudience).map(({ outcome }) => outcome)).toMatchObject([
        {
          failure: {
            _tag: 'BenchmarkOwnerFailure',
            path: '/commerce-cart-api/reads/open-selection-population',
            reason: 'the native setup gateway declares no commerce-cart owner audience (provider handoff)',
          },
        },
      ]);
    }),
  );

  it.live('passes both valid seed boundaries through the transport seam without coercion', () =>
    Effect.gen(function* validBoundarySeeds() {
      const [low, high] = yield* Effect.forEach([0, 4_294_967_295], (value) => recordedImport(faithful, value), {
        concurrency: 1,
      });
      expect(
        [low?.outcome, high?.outcome].map((outcome) => outcome !== undefined && Result.isSuccess(outcome)),
      ).toEqual([true, true]);
      expect(productNames(low?.calls ?? [])).toContain('Zkušební košile d2600000000p000002');
      expect(productNames(high?.calls ?? [])).toContain('Zkušební košile d26ffffffffp000002');
      expect(
        high?.calls
          .flatMap(({ idempotencyKey }) => Option.toArray(idempotencyKey))
          .every((key) => key.startsWith('d26-4294967295-')),
      ).toBe(true);
    }),
  );

  it.effect('validates at both entry points before any owner I/O', () =>
    Effect.gen(function* rejectsInvalidSeeds() {
      const binding = makeBinding(seed);
      const calls: BenchmarkOwnerRequest[] = [];
      const touchOwner = (call: BenchmarkOwnerRequest) =>
        Effect.sync(() => {
          calls.push(call);
          return { body: null, status: 500 };
        });
      // Coercible non-numbers ('42', 42n, true, null) must fail exactly like invalid numbers: no coercion.
      const invalidSeeds: readonly UncheckedSeed[] = [
        -1,
        1.25,
        Infinity,
        Number.NaN,
        4_294_967_296,
        '42',
        '0',
        42n,
        true,
        null,
      ];
      yield* Effect.forEach(
        invalidSeeds.map((value) => uncheckedSeed(value)),
        (invalid) =>
          Effect.gen(function* rejectsInvalidSeed() {
            expect(benchmarkWorkload(invalid, binding)).toEqual(Result.fail({ fact: 'unsigned 32-bit seed' }));
            const seeded = yield* Effect.result(runBenchmarkSeed(seedTarget(invalid), touchOwner, population));
            expect(Result.isFailure(seeded)).toBe(true);
          }),
        { concurrency: 1 },
      );
      expect(calls).toEqual([]);
      expect(buildWorkload(0)).toEqual(buildWorkload(0));
      expect(buildWorkload(4_294_967_295)).toEqual(buildWorkload(4_294_967_295));
      expect(buildWorkload(0)[0]).not.toEqual(buildWorkload(4_294_967_295)[0]);
    }),
  );
});
