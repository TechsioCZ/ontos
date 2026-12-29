import { createHash, randomUUID } from 'node:crypto';

import type {
  CatalogProductInventoryBasis,
  CatalogProductInventoryItem,
  CatalogProductInventoryRequest,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import {
  CatalogProductInventoryRequestSchema,
  CatalogProductInventoryResponseSchema,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import {
  ProductDetailRequestSchema,
  ProductDetailResponseSchema,
} from '@app/catalog-selection-contracts/product-detail';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { DateTime, Effect, Match, Option, Schema, Semaphore } from 'effect';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
  CreateRulePayloadSchema,
  CreateRuleResultSchema,
} from '../../../verticals/assortment/shared/actions/policy-administration.ts';
import {
  ConfigurationRequestSchema,
  ConfigurationResponseSchema,
} from '../../../verticals/assortment/shared/apis/configuration.ts';
import {
  ActivatePackageDefinitionPayloadSchema,
  ActivatePackageDefinitionResultSchema,
} from '../../../verticals/catalog/shared/actions/activate-package-definition.ts';
import {
  AddProductCategoryAssignmentPayloadSchema,
  AddProductCategoryAssignmentResultSchema,
} from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { AssignSkuPayloadSchema, AssignSkuResultSchema } from '../../../verticals/catalog/shared/actions/assign-sku.ts';
import {
  CreateAttributeDefinitionPayloadSchema,
  CreateAttributeDefinitionResultSchema,
  CreateControlledAttributeValuePayloadSchema,
  CreateControlledAttributeValueResultSchema,
} from '../../../verticals/catalog/shared/actions/attribute-governance.ts';
import {
  SetVariantAttributeOverridePayloadSchema,
  SetVariantAttributeOverrideResultSchema,
} from '../../../verticals/catalog/shared/actions/attribute-value-mutations.ts';
import {
  ConfirmGtinPayloadSchema,
  ConfirmGtinResultSchema,
} from '../../../verticals/catalog/shared/actions/confirm-gtin.ts';
import {
  ConfirmVariantCombinationPayloadSchema,
  ConfirmVariantCombinationResultSchema,
} from '../../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import {
  CreatePackageDefinitionPayloadSchema,
  CreatePackageDefinitionResultSchema,
} from '../../../verticals/catalog/shared/actions/create-package-definition.ts';
import {
  CreateProductCategoryPayloadSchema,
  CreateProductCategoryResultSchema,
} from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import {
  CreateProductTypePayloadSchema,
  CreateProductTypeResultSchema,
} from '../../../verticals/catalog/shared/actions/create-product-type.ts';
import {
  CreateProductUnitPayloadSchema,
  CreateProductUnitResultSchema,
} from '../../../verticals/catalog/shared/actions/create-product-unit.ts';
import {
  CreateProductPayloadSchema,
  CreateProductResultSchema,
} from '../../../verticals/catalog/shared/actions/create-product.ts';
import {
  CreateVariantPayloadSchema,
  CreateVariantResultSchema,
} from '../../../verticals/catalog/shared/actions/create-variant.ts';
import {
  GovernDiscoveryAuthorityPayloadSchema,
  GovernDiscoveryAuthorityResultSchema,
} from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import {
  GovernProductAttributeApplicabilityPayloadSchema,
  GovernProductAttributeApplicabilityResultSchema,
} from '../../../verticals/catalog/shared/actions/govern-product-attribute-applicability.ts';
import {
  GovernVariantAllowedValuesPayloadSchema,
  GovernVariantAllowedValuesResultSchema,
} from '../../../verticals/catalog/shared/actions/govern-variant-allowed-values.ts';
import {
  GovernVariantAxesPayloadSchema,
  GovernVariantAxesResultSchema,
} from '../../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import {
  RetireProductPayloadSchema,
  RetireProductResultSchema,
} from '../../../verticals/catalog/shared/actions/retire-product.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetProductLocalizedFactsResultSchema,
} from '../../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import {
  SetProductTypePayloadSchema,
  SetProductTypeResultSchema,
} from '../../../verticals/catalog/shared/actions/set-product-type.ts';
import {
  UpdateProductPayloadSchema,
  UpdateProductResultSchema,
} from '../../../verticals/catalog/shared/actions/update-product.ts';
import {
  GtinCurrentRequestSchema,
  GtinCurrentResponseSchema,
} from '../../../verticals/catalog/shared/apis/gtin-current.ts';
import {
  ListRecordedVariantsRequestSchema,
  ListRecordedVariantsResponseSchema,
} from '../../../verticals/catalog/shared/apis/list-recorded-variants.ts';
import {
  PackageDefinitionHistoryRequestSchema,
  PackageDefinitionHistoryResponseSchema,
} from '../../../verticals/catalog/shared/apis/package-definition-history.ts';
import {
  ProductCategoryClassificationRequestSchema,
  ProductCategoryClassificationResponseSchema,
} from '../../../verticals/catalog/shared/apis/product-category-classification.ts';
import {
  ProductHistoryRequestSchema,
  ProductHistoryResponseSchema,
} from '../../../verticals/catalog/shared/apis/product-history.ts';
import { SkuLookupRequestSchema, SkuLookupResponseSchema } from '../../../verticals/catalog/shared/apis/sku-lookup.ts';
import {
  VariantHistoryRequestSchema,
  VariantHistoryResponseSchema,
} from '../../../verticals/catalog/shared/apis/variant-history.ts';
import { VariantRefSchema } from '../../../packages/catalog-selection-contracts/src/resources/variant.ts';
import { AttributeDefinitionRefSchema } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import { ControlledAttributeValueRefSchema } from '../../../verticals/catalog/shared/resources/controlled-attribute-value.ts';
import { PackageDefinitionRefSchema } from '../../../verticals/catalog/shared/resources/package-definition.ts';

import { BenchmarkOwnerFailure } from './owner-failure.mts';

const BenchmarkSeedSchema = Schema.Int.check(Schema.isBetween({ maximum: 4_294_967_295, minimum: 0 }));
export const decodeBenchmarkSeed = Schema.decodeUnknownResult(BenchmarkSeedSchema);
const decodeBenchmarkSeedEffect = Schema.decodeUnknownEffect(BenchmarkSeedSchema);

const products = 100_000;
const variantsPerProduct = 5;
export const benchmarkFixture = {
  batchSize: 250,
  products,
  variants: products * variantsPerProduct,
  version: 'd26-capacity-v3',
} as const;

/** Fixed owner-call bounds of the governed import and of the independent staff readback. */
export const benchmarkImportBounds = {
  discoveryChanges: 50,
  inFlight: 8,
  inventoryPage: 100,
} as const;

// Only the synthetic fixture keys are assigned here. Owners must materialize the relations.
const fixtureId = (family: string, index: number) =>
  `d2600000-0000-4000-8000-${family}${index.toString(16).padStart(11, '0')}`;
const identityToken = (seed: number, ordinal: number) =>
  `d26${seed.toString(16).padStart(8, '0')}p${ordinal.toString().padStart(6, '0')}`;
const gtin = (index: number) => {
  const body = `200${index.toString().padStart(9, '0')}`;
  const sum = Array.from(body, (digit, position) => Number(digit) * (position % 2 === 0 ? 1 : 3)).reduce(
    (total, digit) => total + digit,
    0,
  );
  return `${body}${(10 - (sum % 10)) % 10}`;
};

export const benchmarkSku = (token: string, size: string) => `${token}-${size}`;

export const sizes = ['XS', 'S', 'M', 'L', 'XL'] as const;
type Size = (typeof sizes)[number];
const sizeRecord = <A,>(value: (size: Size) => A) => ({
  L: value('L'),
  M: value('M'),
  S: value('S'),
  XL: value('XL'),
  XS: value('XS'),
});
const benchmarkCategoryResource = (rare: boolean) => fixtureId('c', rare ? 2 : 1);

/**
 * The Assortment rule of one fixture Product, independent of its Catalog lifecycle: only the hidden active
 * Product is denied. The withdrawn Product is allowed and then retired, so its absence from public results
 * proves Catalog lifecycle filtering rather than a second Assortment denial; ordinary controls stay ACTIVE/ALLOW.
 */
export const benchmarkVisibilityEffect = (disposition: Product['disposition']): BenchmarkOwnerProduct['decision'] =>
  disposition === 'hidden' ? 'DENY' : 'ALLOW';
export const benchmarkProduct = (seed: number, ordinal: number, population = products) => {
  const token = identityToken(seed, ordinal);
  const disposition = (['hidden', 'withdrawn'] as const)[ordinal] ?? 'public';
  const description =
    ordinal >= 2 && ordinal <= 4
      ? { cs: ordinal === 2 ? 'Jemná tkanina' : 'Sdílený vzor', en: ordinal === 4 ? 'Soft fabric' : 'Shared pattern' }
      : undefined;
  const title = { cs: `Zkušební košile ${token}`, en: `Benchmark shirt ${token}` };
  if (ordinal === population - 2) {
    title.cs = `Žžž košile ${token}`;
    title.en = `Zzz shirt ${token}`;
  } else if (ordinal === 5) {
    title.cs = `Židle ${token}`;
    title.en = `Chair ${token}`;
  } else if (ordinal === 6) {
    title.en = `Phone ${token}`;
  }
  return {
    categoryId: benchmarkCategoryResource(ordinal === population - 1),
    description,
    disposition,
    id: fixtureId('a', ordinal + 1),
    title,
    token,
    variants: sizes.map((size, position) => {
      const index = ordinal * variantsPerProduct + position + 1;
      return {
        id: fixtureId('b', index),
        package: { gtin: gtin(index), units: 2 },
        size,
        sku: benchmarkSku(token, size),
      };
    }),
  };
};

type Product = ReturnType<typeof benchmarkProduct>;
type FixtureMember = Product['variants'][number];

/** The disposable tenant and its configured B2C Guest seller, storefront and market, supplied by the bench run. */
export interface BenchmarkSeedTarget {
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly seed: number;
  /** The Storefront Registry application UUID, the storefront identity Assortment scopes compare (not the app slug). */
  readonly storefrontApplicationId: string;
  readonly tenantId: string;
}

type FixtureScope = Pick<BenchmarkSeedTarget, 'seed' | 'tenantId'>;

export interface BenchmarkOwnerProduct {
  readonly categoryRefs: readonly Ref<'product-category'>[];
  readonly decision: 'ALLOW' | 'DENY';
  readonly description?: Product['description'];
  readonly lifecycle: 'ACTIVE' | 'RETIRED';
  readonly productRef: Ref<'product'>;
  readonly revision: number;
  readonly title: Product['title'];
  readonly variants: readonly {
    readonly package: {
      readonly confirmedGtin: string;
      readonly definitionRef: Ref<'package-definition'>;
      readonly gtinTargetRef: Ref<'package-definition'>;
      readonly memberRef: Ref<'variant'>;
      readonly units: number;
    };
    readonly revision: number;
    readonly sizeValueRef: Ref<'controlled-attribute-value'>;
    readonly sku: string;
    readonly variantRef: Ref<'variant'>;
  }[];
}

export interface BenchmarkOwnerSnapshot {
  readonly products: readonly BenchmarkOwnerProduct[];
  readonly sizeAxis: {
    readonly definitionRef: Ref<'attribute-definition'>;
    readonly values: BenchmarkBinding['sizeValues'];
  };
  readonly tenantId: string;
  readonly version: string;
}

const catalogModuleId = 'commerce.catalog';
export const benchmarkCatalogRef = <const Kind extends string>(tenantId: string, kind: Kind, resourceId: string) =>
  ({ moduleId: catalogModuleId, resourceId, resourceType: `commerce.catalog.${kind}`, tenantId }) as const;
type Ref<Kind extends string> = ReturnType<typeof benchmarkCatalogRef<Kind>>;
interface OwnerRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}

const sameRef = (a: OwnerRef | undefined, b: OwnerRef | undefined) =>
  a !== undefined &&
  b !== undefined &&
  a.moduleId === b.moduleId &&
  a.resourceId === b.resourceId &&
  a.resourceType === b.resourceType &&
  a.tenantId === b.tenantId;

const refKey = ({ moduleId, resourceId, resourceType, tenantId }: OwnerRef) =>
  [tenantId, moduleId, resourceType, resourceId].join('/');

const controlledValueKind = 'controlled-attribute-value';
const categoryKind = 'product-category';
const packageKind = 'package-definition';
const definitionKind = 'attribute-definition';

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Catalog publishes and the fixture compares its references in canonical lowercase form only. */
const canonicalCatalogRef = Schema.makeFilter(
  ({ resourceId, tenantId }: { readonly resourceId: string; readonly tenantId: string }) =>
    (lowercaseUuid.test(resourceId) && lowercaseUuid.test(tenantId)) || 'Catalog references require lowercase UUIDs',
);

/** Each fixture reference decoded by the Catalog-owned reference schema of its kind. */
const catalogRefDecoders = {
  [categoryKind]: Schema.decodeUnknownOption(ProductCategoryRefSchema.check(canonicalCatalogRef)),
  [controlledValueKind]: Schema.decodeUnknownOption(ControlledAttributeValueRefSchema.check(canonicalCatalogRef)),
  [definitionKind]: Schema.decodeUnknownOption(AttributeDefinitionRefSchema.check(canonicalCatalogRef)),
  [packageKind]: Schema.decodeUnknownOption(PackageDefinitionRefSchema.check(canonicalCatalogRef)),
  product: Schema.decodeUnknownOption(ProductRefSchema.check(canonicalCatalogRef)),
  variant: Schema.decodeUnknownOption(VariantRefSchema.check(canonicalCatalogRef)),
};

export const isBenchmarkCatalogRef = <const Kind extends keyof typeof catalogRefDecoders>(
  ref: Ref<Kind> | undefined,
  tenantId: string,
  kind: Kind,
) => ref?.tenantId === tenantId && Option.isSome<unknown>(catalogRefDecoders[kind](ref, { onExcessProperty: 'error' }));

const isCommittedRevision = (revision: number) => Number.isSafeInteger(revision) && revision > 0;

export class BenchmarkPopulationMismatch extends Schema.TaggedError<BenchmarkPopulationMismatch>()(
  'BenchmarkPopulationMismatch',
  { fact: Schema.String },
) {}

const ownerFailure = (path: string, reason: string) => new BenchmarkOwnerFailure({ path, reason });
const refused = (path: string, reason: string) => Effect.fail(ownerFailure(path, reason));

const mismatch = (fact: string) => new BenchmarkPopulationMismatch({ fact });

const checkLocalized = (actual: BenchmarkOwnerProduct, fixture: Product) => {
  if (actual.title.cs !== fixture.title.cs || actual.title.en !== fixture.title.en) {
    return 'localized title';
  }
  if (actual.description?.cs !== fixture.description?.cs || actual.description?.en !== fixture.description?.en) {
    return 'localized description';
  }
  return null;
};

const variantSizeRelation = 'Variant size relation';
const variantSkuRelation = 'Variant SKU relation';
const variantPackageRelation = 'Variant package relation';
const gtinRelation = 'confirmed package GTIN relation';
const productIdentity = 'Product identity/revision';
const disclosureDecision = 'disclosure decision';
const sizeValuesFact = 'size definition values';

const checkMember = (
  tenantId: string,
  binding: BenchmarkBinding,
  bound: BenchmarkBinding['products'][string],
  actual: BenchmarkOwnerProduct,
  expected: FixtureMember,
) => {
  const member = bound.members[expected.id];
  const variant = actual.variants.find(({ variantRef }) => sameRef(variantRef, member?.variantRef));
  if (
    !member ||
    !variant ||
    !isBenchmarkCatalogRef(member.variantRef, tenantId, 'variant') ||
    !isBenchmarkCatalogRef(variant.variantRef, tenantId, 'variant') ||
    !isCommittedRevision(variant.revision) ||
    !isBenchmarkCatalogRef(variant.sizeValueRef, tenantId, controlledValueKind) ||
    !sameRef(variant.sizeValueRef, binding.sizeValues[expected.size])
  ) {
    return variantSizeRelation;
  }
  if (variant.sku !== expected.sku) {
    return variantSkuRelation;
  }
  if (
    !isBenchmarkCatalogRef(member.packageDefinitionRef, tenantId, packageKind) ||
    !isBenchmarkCatalogRef(variant.package.definitionRef, tenantId, packageKind) ||
    !isBenchmarkCatalogRef(variant.package.memberRef, tenantId, 'variant') ||
    !sameRef(variant.package.definitionRef, member.packageDefinitionRef) ||
    !sameRef(variant.package.memberRef, variant.variantRef) ||
    variant.package.units !== expected.package.units
  ) {
    return variantPackageRelation;
  }
  if (
    !isBenchmarkCatalogRef(variant.package.gtinTargetRef, tenantId, packageKind) ||
    !sameRef(variant.package.gtinTargetRef, member.packageDefinitionRef) ||
    variant.package.confirmedGtin !== expected.package.gtin
  ) {
    return gtinRelation;
  }
  return null;
};

const checkProduct = (
  target: FixtureScope,
  binding: BenchmarkBinding,
  byId: ReadonlyMap<string, BenchmarkOwnerProduct>,
  ordinal: number,
) => {
  const { population } = binding;
  const fixture = benchmarkProduct(target.seed, ordinal, population);
  const bound = binding.products[fixture.id];
  const actual = bound && byId.get(bound.productRef.resourceId);
  if (
    !bound ||
    !actual ||
    !isBenchmarkCatalogRef(actual.productRef, target.tenantId, 'product') ||
    !sameRef(actual.productRef, bound.productRef) ||
    !isBenchmarkCatalogRef(bound.productRef, target.tenantId, 'product') ||
    !isCommittedRevision(actual.revision)
  ) {
    return productIdentity;
  }
  const localizedMismatch = checkLocalized(actual, fixture);
  if (localizedMismatch !== null) {
    return localizedMismatch;
  }
  const category = binding.categories[ordinal === population - 1 ? 'rare' : 'common'];
  if (
    !isBenchmarkCatalogRef(category, target.tenantId, categoryKind) ||
    actual.categoryRefs.length !== 1 ||
    !isBenchmarkCatalogRef(actual.categoryRefs[0], target.tenantId, categoryKind) ||
    !sameRef(actual.categoryRefs[0], category)
  ) {
    return 'category assignment';
  }
  if (actual.lifecycle !== (fixture.disposition === 'withdrawn' ? 'RETIRED' : 'ACTIVE')) {
    return 'withdrawal';
  }
  if (actual.decision !== benchmarkVisibilityEffect(fixture.disposition)) {
    return disclosureDecision;
  }
  if (actual.variants.length !== variantsPerProduct) {
    return 'Variant population';
  }
  return (
    fixture.variants
      .map((expected) => checkMember(target.tenantId, binding, bound, actual, expected))
      .find((failure) => failure !== null) ?? null
  );
};

const checkSetup = (tenantId: string, binding: BenchmarkBinding, sizeAxis: BenchmarkOwnerSnapshot['sizeAxis']) => {
  if (
    !isBenchmarkCatalogRef(binding.sizeDefinition, tenantId, definitionKind) ||
    !isBenchmarkCatalogRef(sizeAxis.definitionRef, tenantId, definitionKind) ||
    !sameRef(binding.sizeDefinition, sizeAxis.definitionRef)
  ) {
    return 'size definition';
  }
  if (
    sizes.some(
      (size) =>
        !isBenchmarkCatalogRef(binding.sizeValues[size], tenantId, controlledValueKind) ||
        !isBenchmarkCatalogRef(sizeAxis.values[size], tenantId, controlledValueKind) ||
        !sameRef(binding.sizeValues[size], sizeAxis.values[size]),
    ) ||
    new Set(sizes.map((size) => binding.sizeValues[size].resourceId)).size !== sizes.length
  ) {
    return sizeValuesFact;
  }
  if (
    !Object.values(binding.categories).every((ref) => isBenchmarkCatalogRef(ref, tenantId, categoryKind)) ||
    sameRef(binding.categories.common, binding.categories.rare)
  ) {
    return 'distinct categories';
  }
  return null;
};

const byUuid = (left: BenchmarkOwnerProduct, right: BenchmarkOwnerProduct) => {
  if (left.productRef.resourceId === right.productRef.resourceId) {
    return 0;
  }
  return left.productRef.resourceId < right.productRef.resourceId ? -1 : 1;
};

/** Compares the write-side binding and the independently read owner snapshot with the fixture intent. */
export const verifyBenchmarkPopulation = Effect.fn('CommerceSearchBenchmark.verifyPopulation')(function* verify(
  target: FixtureScope,
  binding: BenchmarkBinding,
  snapshot: BenchmarkOwnerSnapshot,
) {
  const { population } = binding;
  if (
    binding.seed !== target.seed ||
    binding.tenantId !== target.tenantId ||
    snapshot.tenantId !== target.tenantId ||
    snapshot.version !== benchmarkFixture.version
  ) {
    return yield* mismatch('fixture scope');
  }
  const setupMismatch = checkSetup(target.tenantId, binding, snapshot.sizeAxis);
  if (setupMismatch !== null) {
    return yield* mismatch(setupMismatch);
  }
  const byId = new Map(snapshot.products.map((product) => [product.productRef.resourceId, product]));
  const variantIds = new Set(
    snapshot.products.flatMap(({ variants }) => variants.map(({ variantRef }) => variantRef.resourceId)),
  );
  if (
    snapshot.products.length !== population ||
    byId.size !== population ||
    Object.keys(binding.products).length !== population
  ) {
    return yield* mismatch('distinct Products');
  }
  if (variantIds.size !== population * variantsPerProduct) {
    return yield* mismatch('distinct Variants');
  }
  const fact = Array.from({ length: population }, (_, ordinal) => ordinal).find(
    (ordinal) => checkProduct(target, binding, byId, ordinal) !== null,
  );
  if (fact !== undefined) {
    return yield* mismatch(checkProduct(target, binding, byId, fact) ?? 'owner fact');
  }
  const packageIds = new Set(
    snapshot.products.flatMap(({ variants }) =>
      variants.map(({ package: memberPackage }) => memberPackage.definitionRef.resourceId),
    ),
  );
  if (packageIds.size !== population * variantsPerProduct) {
    return yield* mismatch('distinct package definitions');
  }
  const lastProduct = snapshot.products.toSorted(byUuid).at(-1);
  if (!lastProduct) {
    return yield* mismatch('last owner Product');
  }
  return { binding, lastProduct, snapshot };
});

// ---------------------------------------------------------------------------------------------
// Governed owner calls. The transport is the only substitutable seam; every request is checked
// against the owner's declared request schema and every success body against its result schema.

/**
 * The owner audiences the native setup gateway admits. Cart is not one: Catalog is the only caller of Cart's
 * open-selection population, and the seed reads the impact basis through Catalog's governed read instead.
 */
export const BenchmarkOwnerAudienceSchema = Schema.Literals(['assortment', 'catalog']);
type OwnerAudience = typeof BenchmarkOwnerAudienceSchema.Type;

/** Commands carry an idempotency key; seller-scoped calls carry the measured seller. */
export interface BenchmarkOwnerRequest {
  readonly audience: OwnerAudience;
  readonly idempotencyKey: Option.Option<string>;
  readonly legalEntityId: Option.Option<string>;
  readonly path: string;
  readonly payload: unknown;
}

export interface BenchmarkOwnerReply {
  readonly body: unknown;
  readonly status: number;
}

export type BenchmarkOwnerTransport = (
  request: BenchmarkOwnerRequest,
) => Effect.Effect<BenchmarkOwnerReply, BenchmarkOwnerFailure>;

interface OwnerOperation<Payload, Result> {
  readonly audience: OwnerAudience;
  readonly command: boolean;
  readonly path: string;
  readonly request: Schema.Codec<unknown, Payload>;
  readonly response: Schema.Decoder<Result>;
  readonly sellerScoped: boolean;
}

const catalogAudience = 'catalog';
const assortmentAudience = 'assortment';

/**
 * Catalog's governed, staff-authorized, tenant-only read of the basis a Product type assignment is validated against
 * (contract decision 1): Catalog reads and verifies the complete Cart open-selection population of the tenant and
 * answers only its tenant, its verified Cart revision token and the selection count, never a selection record.
 * Missing, incomplete, foreign or unavailable evidence is a refusal, never an empty population.
 */
export const ProductTypeAssignmentImpactBasisRequestSchema = Schema.Struct({
  tenantId: ProductRefSchema.fields.tenantId,
});
const ProductTypeAssignmentImpactBasisResultSchema = Schema.Struct({
  revisionToken: SetProductTypePayloadSchema.fields.impactBasis,
  selectionCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tenantId: ProductRefSchema.fields.tenantId,
});
const catalogCommand = <Payload, Result>(
  slug: string,
  request: Schema.Codec<unknown, Payload>,
  response: Schema.Decoder<Result>,
): OwnerOperation<Payload, Result> => ({
  audience: catalogAudience,
  command: true,
  path: `/catalog-api/catalog/actions/${slug}`,
  request,
  response,
  sellerScoped: false,
});
const catalogRead = <Payload, Result>(
  slug: string,
  request: Schema.Codec<unknown, Payload>,
  response: Schema.Decoder<Result>,
): OwnerOperation<Payload, Result> => ({
  audience: catalogAudience,
  command: false,
  path: `/catalog-api/reads/${slug}`,
  request,
  response,
  sellerScoped: false,
});
/** Code lookups whose owner definitions require the measured seller's legal entity. */
const sellerCatalogRead = <Payload, Result>(
  slug: string,
  request: Schema.Codec<unknown, Payload>,
  response: Schema.Decoder<Result>,
): OwnerOperation<Payload, Result> => ({ ...catalogRead(slug, request, response), sellerScoped: true });

const operations = {
  activatePackage: catalogCommand(
    'activate-package-definition',
    ActivatePackageDefinitionPayloadSchema,
    ActivatePackageDefinitionResultSchema,
  ),
  addCategory: catalogCommand(
    'add-product-category-assignment',
    AddProductCategoryAssignmentPayloadSchema,
    AddProductCategoryAssignmentResultSchema,
  ),
  assignmentImpactBasis: catalogRead(
    'product-type-assignment-impact-basis',
    ProductTypeAssignmentImpactBasisRequestSchema,
    ProductTypeAssignmentImpactBasisResultSchema,
  ),
  assignSku: catalogCommand('assign-sku', AssignSkuPayloadSchema, AssignSkuResultSchema),
  categoryClassification: catalogRead(
    'product-category-classification',
    ProductCategoryClassificationRequestSchema,
    ProductCategoryClassificationResponseSchema,
  ),
  configuration: {
    audience: assortmentAudience,
    command: false,
    path: '/assortment-api/reads/configuration',
    request: ConfigurationRequestSchema,
    response: ConfigurationResponseSchema,
    sellerScoped: true,
  } satisfies OwnerOperation<typeof ConfigurationRequestSchema.Encoded, typeof ConfigurationResponseSchema.Type>,
  confirmCombination: catalogCommand(
    'confirm-variant-combination',
    ConfirmVariantCombinationPayloadSchema,
    ConfirmVariantCombinationResultSchema,
  ),
  confirmGtin: catalogCommand('confirm-gtin', ConfirmGtinPayloadSchema, ConfirmGtinResultSchema),
  createBinding: {
    audience: assortmentAudience,
    command: true,
    path: '/assortment-api/assortment/actions/create-applicability-binding',
    request: CreateApplicabilityBindingPayloadSchema,
    response: CreateApplicabilityBindingResultSchema,
    sellerScoped: true,
  } satisfies OwnerOperation<
    typeof CreateApplicabilityBindingPayloadSchema.Encoded,
    typeof CreateApplicabilityBindingResultSchema.Type
  >,
  createCategory: catalogCommand(
    'create-product-category',
    CreateProductCategoryPayloadSchema,
    CreateProductCategoryResultSchema,
  ),
  createDefinition: catalogCommand(
    'create-attribute-definition',
    CreateAttributeDefinitionPayloadSchema,
    CreateAttributeDefinitionResultSchema,
  ),
  createPackage: catalogCommand(
    'create-package-definition',
    CreatePackageDefinitionPayloadSchema,
    CreatePackageDefinitionResultSchema,
  ),
  createProduct: catalogCommand('create-product', CreateProductPayloadSchema, CreateProductResultSchema),
  createProductType: catalogCommand(
    'create-product-type',
    CreateProductTypePayloadSchema,
    CreateProductTypeResultSchema,
  ),
  createRule: {
    audience: assortmentAudience,
    command: true,
    path: '/assortment-api/assortment/actions/create-rule',
    request: CreateRulePayloadSchema,
    response: CreateRuleResultSchema,
    sellerScoped: false,
  } satisfies OwnerOperation<typeof CreateRulePayloadSchema.Encoded, typeof CreateRuleResultSchema.Type>,
  createUnit: catalogCommand('create-product-unit', CreateProductUnitPayloadSchema, CreateProductUnitResultSchema),
  createValue: catalogCommand(
    'create-controlled-attribute-value',
    CreateControlledAttributeValuePayloadSchema,
    CreateControlledAttributeValueResultSchema,
  ),
  createVariant: catalogCommand('create-variant', CreateVariantPayloadSchema, CreateVariantResultSchema),
  governAllowedValues: catalogCommand(
    'govern-variant-allowed-values',
    GovernVariantAllowedValuesPayloadSchema,
    GovernVariantAllowedValuesResultSchema,
  ),
  governApplicability: catalogCommand(
    'govern-product-attribute-applicability',
    GovernProductAttributeApplicabilityPayloadSchema,
    GovernProductAttributeApplicabilityResultSchema,
  ),
  governAxes: catalogCommand('govern-variant-axes', GovernVariantAxesPayloadSchema, GovernVariantAxesResultSchema),
  governDiscovery: catalogCommand(
    'govern-discovery-authority',
    GovernDiscoveryAuthorityPayloadSchema,
    GovernDiscoveryAuthorityResultSchema,
  ),
  gtinCurrent: sellerCatalogRead('gtin-current', GtinCurrentRequestSchema, GtinCurrentResponseSchema),
  inventory: catalogRead(
    'catalog-product-inventory',
    CatalogProductInventoryRequestSchema,
    CatalogProductInventoryResponseSchema,
  ),
  packageHistory: catalogRead(
    'package-definition-history',
    PackageDefinitionHistoryRequestSchema,
    PackageDefinitionHistoryResponseSchema,
  ),
  productDetail: catalogRead('product-detail', ProductDetailRequestSchema, ProductDetailResponseSchema),
  productHistory: catalogRead('product-history', ProductHistoryRequestSchema, ProductHistoryResponseSchema),
  recordedVariants: catalogRead(
    'list-recorded-variants',
    ListRecordedVariantsRequestSchema,
    ListRecordedVariantsResponseSchema,
  ),
  retireProduct: catalogCommand('retire-product', RetireProductPayloadSchema, RetireProductResultSchema),
  setLocalizedFacts: catalogCommand(
    'set-product-localized-facts',
    SetProductLocalizedFactsPayloadSchema,
    SetProductLocalizedFactsResultSchema,
  ),
  setProductType: catalogCommand('set-product-type', SetProductTypePayloadSchema, SetProductTypeResultSchema),
  setVariantValue: catalogCommand(
    'set-variant-attribute-override',
    SetVariantAttributeOverridePayloadSchema,
    SetVariantAttributeOverrideResultSchema,
  ),
  skuLookup: sellerCatalogRead('sku-lookup', SkuLookupRequestSchema, SkuLookupResponseSchema),
  updateProduct: catalogCommand('update-product', UpdateProductPayloadSchema, UpdateProductResultSchema),
  variantHistory: catalogRead('variant-history', VariantHistoryRequestSchema, VariantHistoryResponseSchema),
};

interface Owner {
  readonly permits: Semaphore.Semaphore;
  readonly population: number;
  readonly target: BenchmarkSeedTarget;
  readonly transport: BenchmarkOwnerTransport;
}

const strict = { onExcessProperty: 'error' } as const;

const call = <Payload, Result>(
  owner: Owner,
  operation: OwnerOperation<Payload, Result>,
  payload: Payload,
  idempotencyKey: Option.Option<string>,
) =>
  Effect.gen(function* callOwner() {
    const { path } = operation;
    yield* Schema.decodeUnknownEffect(
      operation.request,
      strict,
    )(payload).pipe(Effect.mapError(() => ownerFailure(path, 'request violates the declared owner schema')));
    const reply = yield* Semaphore.withPermit(owner.permits)(
      owner.transport({
        audience: operation.audience,
        idempotencyKey,
        legalEntityId: operation.sellerScoped ? Option.some(owner.target.legalEntityId) : Option.none(),
        path,
        payload,
      }),
    );
    if (reply.status < 200 || reply.status > 299) {
      return yield* refused(path, `owner rejected the call with HTTP ${reply.status}`);
    }
    return yield* Schema.decodeUnknownEffect(
      operation.response,
      strict,
    )(reply.body).pipe(Effect.mapError(() => ownerFailure(path, 'owner success body violates the declared schema')));
  });

/** A command carries a deterministic idempotency key of the fixture fact it establishes. */
const act = <Payload, Result>(
  owner: Owner,
  operation: OwnerOperation<Payload, Result>,
  payload: Payload,
  subject: string,
) =>
  call(
    owner,
    operation,
    payload,
    Option.some(`d26-${owner.target.seed}-${operation.path.slice(operation.path.lastIndexOf('/') + 1)}-${subject}`),
  );
const read = <Payload, Result>(owner: Owner, operation: OwnerOperation<Payload, Result>, payload: Payload) =>
  call(owner, operation, payload, Option.none());

// ---------------------------------------------------------------------------------------------
// Governed import.

const reason = 'D26 capacity benchmark owner fixture';
const evidenceRef = 'fixture:d26-capacity-benchmark';
const evidenceRefs = [evidenceRef] as const;
const effectiveFrom = '2020-01-01T00:00:00.000Z';
const locales = ['cs', 'en'] as const;
const discoveryScope = 'B2C_GUEST_DISCOVERY';
const categoryNames = {
  common: { cs: 'Zkušební košile', en: 'Benchmark shirts' },
  rare: { cs: 'Vzácné košile', en: 'Rare benchmark shirts' },
} as const;
const sizeLabels = { cs: 'Velikost', en: 'Size' } as const;
const resourceTypes = {
  category: 'commerce.catalog.product-category',
  controlledValue: 'commerce.catalog.controlled-attribute-value',
  definition: 'commerce.catalog.attribute-definition',
  packageDefinition: 'commerce.catalog.package-definition',
  product: 'commerce.catalog.product',
  variant: 'commerce.catalog.variant',
} as const;

/**
 * Client-proposed identities are global owner keys: they stay deterministic per tenant and seed,
 * so two measured tenants seeded with one seed in one database propose disjoint identities.
 */
export const benchmarkProposedId = (
  { seed, tenantId }: Pick<BenchmarkSeedTarget, 'seed' | 'tenantId'>,
  family: string,
  index: number,
) => {
  const digest = createHash('sha256').update(`d26-capacity/${tenantId}/${seed}/${family}/${index}`).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};
const proposedFamilies = { packageDefinition: 'package-definition', unit: 'product-unit', variant: 'variant' } as const;

type DiscoveryChange = (typeof GovernDiscoveryAuthorityPayloadSchema.Encoded)['changes'][number];
type DiscoveryField = Extract<DiscoveryChange, { readonly kind: 'FIELD_GRANT' }>['decision']['target']['field'];
type DiscoveryUse = Extract<DiscoveryChange, { readonly kind: 'FIELD_GRANT' }>['decision']['use'];
type DiscoveryResourceType = Extract<DiscoveryChange, { readonly kind: 'LOCALIZED_LABEL' }>['decision']['resourceType'];

const grants = (
  tenantId: string,
  uses: readonly DiscoveryUse[],
  target: {
    readonly attributeDefinitionId?: string;
    readonly field: DiscoveryField;
    readonly language?: string;
    readonly memberVariantId?: string;
    readonly resourceId: string;
    readonly resourceType: DiscoveryResourceType;
  },
): DiscoveryChange[] =>
  uses.map((use) => ({
    decision: {
      effectiveFrom,
      revision: 1,
      state: 'GRANTED',
      target: { ...target, scope: discoveryScope, tenantId },
      use,
    },
    evidenceRefs,
    expectedRevision: 0,
    kind: 'FIELD_GRANT',
  }));
const localizedGrants = (
  tenantId: string,
  uses: readonly DiscoveryUse[],
  target: { readonly field: DiscoveryField; readonly resourceId: string; readonly resourceType: DiscoveryResourceType },
) => locales.flatMap((language) => grants(tenantId, uses, { ...target, language }));
const labels = (
  tenantId: string,
  resourceType: DiscoveryResourceType,
  resourceId: string,
  text: Readonly<Record<(typeof locales)[number], string>>,
): DiscoveryChange[] =>
  locales.map((locale) => ({
    decision: { label: text[locale], locale, resourceId, resourceType, revision: 1, state: 'APPROVED', tenantId },
    expectedRevision: 0,
    kind: 'LOCALIZED_LABEL',
  }));

const displayAndMatch = ['DISPLAY', 'MATCH'] as const;

/** Governs the exact grants and labels in batches within the action's own change bound. */
const governDiscovery = (owner: Owner, changes: readonly DiscoveryChange[], subject: string) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(changes.length / benchmarkImportBounds.discoveryChanges) }, (_, index) =>
      changes.slice(
        index * benchmarkImportBounds.discoveryChanges,
        (index + 1) * benchmarkImportBounds.discoveryChanges,
      ),
    ),
    ([first, ...rest], index) =>
      first === undefined
        ? Effect.void
        : act(owner, operations.governDiscovery, { changes: [first, ...rest], reason }, `${subject}-${index}`).pipe(
            Effect.flatMap(({ changes: committed }) =>
              committed.length === rest.length + 1
                ? Effect.void
                : refused(operations.governDiscovery.path, 'owner committed a different change set'),
            ),
          ),
    { concurrency: benchmarkImportBounds.inFlight, discard: true },
  );

const seedSetup = (owner: Owner) =>
  Effect.gen(function* setupOwnerVocabulary() {
    const { tenantId } = owner.target;
    // Before the first write: the requested tenant's complete open-selection population must be empty.
    const basis = yield* read(owner, operations.assignmentImpactBasis, { tenantId });
    if (basis.tenantId !== tenantId) {
      return yield* refused(operations.assignmentImpactBasis.path, 'Catalog answered the basis of another tenant');
    }
    if (basis.selectionCount !== 0) {
      return yield* refused(operations.assignmentImpactBasis.path, 'the disposable tenant has open Cart selections');
    }
    const category = (selectivity: 'common' | 'rare') =>
      act(
        owner,
        operations.createCategory,
        { name: categoryNames[selectivity].en, reason },
        benchmarkCategoryResource(selectivity === 'rare'),
      ).pipe(Effect.map(({ category: created }) => created.categoryRef));
    const common = yield* category('common');
    const rare = yield* category('rare');
    const definition = yield* act(
      owner,
      operations.createDefinition,
      {
        controlledValueKind: 'SIZE',
        label: sizeLabels.en,
        levels: ['VARIANT'],
        meaning: 'Garment size of one benchmark shirt realization',
        multiplicity: 'SINGLE',
        reason,
        specialStates: [],
        valueKind: 'CONTROLLED',
      },
      'size',
    );
    const sizeValues = yield* Effect.all(
      sizeRecord((size) =>
        act(
          owner,
          operations.createValue,
          {
            attributeDefinitionRef: definition.attributeDefinitionRef,
            label: size,
            meaning: `Garment size ${size}`,
            reason,
            specialization: 'SIZE',
          },
          `size-${size}`,
        ).pipe(Effect.map(({ controlledValueRef }) => controlledValueRef)),
      ),
    );
    const productType = yield* act(
      owner,
      operations.createProductType,
      {
        name: 'D26 benchmark shirt',
        reason,
        rules: [{ attributeDefinitionRef: definition.attributeDefinitionRef, level: 'VARIANT', required: true }],
      },
      'product-type',
    );
    const proposedUnit = benchmarkCatalogRef(
      tenantId,
      'product-unit',
      benchmarkProposedId(owner.target, proposedFamilies.unit, 1),
    );
    const unit = yield* act(
      owner,
      operations.createUnit,
      {
        code: 'pcs',
        evidenceRefs: [evidenceRef],
        label: 'Piece',
        reason,
        rule: { rounding: 'UP', step: '1' },
        unitRef: proposedUnit,
      },
      'unit',
    );
    if (!sameRef(unit.unit, proposedUnit)) {
      return yield* refused(operations.createUnit.path, 'owner did not confirm the proposed unit identity');
    }
    yield* governDiscovery(
      owner,
      [
        ...([common, rare] as const).flatMap((ref, index) => [
          ...grants(tenantId, ['DISPLAY', 'FACET'], {
            field: 'CATEGORY_IDENTITY',
            resourceId: ref.resourceId,
            resourceType: resourceTypes.category,
          }),
          ...localizedGrants(tenantId, displayAndMatch, {
            field: 'CATEGORY_LABEL',
            resourceId: ref.resourceId,
            resourceType: resourceTypes.category,
          }),
          ...labels(tenantId, resourceTypes.category, ref.resourceId, categoryNames[index === 0 ? 'common' : 'rare']),
        ]),
        ...localizedGrants(tenantId, ['DISPLAY'], {
          field: 'ATTRIBUTE_LABEL',
          resourceId: definition.attributeDefinitionRef.resourceId,
          resourceType: resourceTypes.definition,
        }),
        ...labels(tenantId, resourceTypes.definition, definition.attributeDefinitionRef.resourceId, sizeLabels),
        ...sizes.flatMap((size) => [
          ...localizedGrants(tenantId, displayAndMatch, {
            field: 'CONTROLLED_VALUE_LABEL',
            resourceId: sizeValues[size].resourceId,
            resourceType: resourceTypes.controlledValue,
          }),
          ...labels(tenantId, resourceTypes.controlledValue, sizeValues[size].resourceId, { cs: size, en: size }),
        ]),
      ],
      'setup',
    );
    return {
      categories: { common, rare },
      definition,
      // Passed unchanged to set-product-type; Catalog revalidates it at assignment.
      impactBasis: basis.revisionToken,
      productTypeRef: productType.productTypeRef,
      sizeValues,
      unitRef: unit.unit,
    };
  });

type Setup = Effect.Success<ReturnType<typeof seedSetup>>;

interface MemberLedger {
  readonly fixture: FixtureMember;
  readonly packageRef: Ref<typeof packageKind>;
  readonly packageRevision: number;
  readonly unitRef: Setup['unitRef'];
  readonly variantRef: Ref<'variant'>;
  readonly variantRevision: number;
}

interface ProductLedger {
  readonly bindingRef: typeof CreateApplicabilityBindingResultSchema.Type.applicabilityBindingRef;
  readonly fixture: Product;
  readonly members: readonly MemberLedger[];
  readonly productRef: Ref<'product'>;
  readonly ruleRevisionRef: typeof CreateRuleResultSchema.Type.initialRuleRevisionRef;
}

const commercialScopeOf = ({ legalEntityId, marketId, storefrontApplicationId, tenantId }: BenchmarkSeedTarget) => ({
  channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: marketId,
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  storefrontRef: {
    moduleId: 'commerce.storefront-registry',
    resourceId: storefrontApplicationId,
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId,
  },
});

const createMembers = (
  owner: Owner,
  fixture: Product,
  productRef: Ref<'product'>,
  productRevision: number,
  ordinal: number,
) =>
  Effect.forEach(
    fixture.variants.slice(1),
    (member, index) =>
      Effect.gen(function* createRealization() {
        const proposed = benchmarkCatalogRef(
          owner.target.tenantId,
          'variant',
          benchmarkProposedId(owner.target, proposedFamilies.variant, ordinal * variantsPerProduct + index + 1),
        );
        const created = yield* act(
          owner,
          operations.createVariant,
          {
            classification: {
              affectsOpenSelection: true,
              evidenceRefs,
              kind: 'NEW_REALIZATION',
              newVariantRef: proposed,
              productRef,
              reason,
            },
            evidenceRefs,
            expectedProductRevision: productRevision,
            productRef,
            reason,
            variantRef: proposed,
          },
          member.id,
        );
        if (!sameRef(created.variant.variantRef, proposed) || !sameRef(created.variant.productRef, productRef)) {
          return yield* refused(operations.createVariant.path, 'owner did not confirm the proposed Variant identity');
        }
        return { fixture: member, variantRef: proposed };
      }),
    { concurrency: 1 },
  );

const governAxis = (
  owner: Owner,
  setup: Setup,
  productRef: Ref<'product'>,
  members: readonly { readonly fixture: FixtureMember; readonly variantRef: Ref<'variant'> }[],
) =>
  Effect.gen(function* governSizeAxis() {
    const { attributeDefinitionRef, revision: definitionRevision } = setup.definition;
    const subject = productRef.resourceId;
    const applicability = yield* act(
      owner,
      operations.governApplicability,
      { attributeDefinitionRef, expectedRevision: null, productLevel: false, productRef, reason, variantLevel: true },
      subject,
    );
    if (
      !sameRef(applicability.productRef, productRef) ||
      !sameRef(applicability.attributeDefinitionRef, attributeDefinitionRef) ||
      applicability.productLevel ||
      !applicability.variantLevel
    ) {
      return yield* refused(operations.governApplicability.path, 'owner governed another size applicability');
    }
    yield* Effect.forEach(
      members,
      ({ fixture, variantRef }) =>
        act(
          owner,
          operations.setVariantValue,
          {
            attributeDefinitionRef,
            classification: { evidenceRefs, kind: 'NON_MATERIAL', reason },
            evidenceRefs: [evidenceRef],
            expectedRevision: null,
            productRef,
            reason,
            values: [{ kind: 'CONTROLLED', valueRef: setup.sizeValues[fixture.size] }],
            variantRef,
          },
          fixture.id,
        ),
      { discard: true },
    );
    const axes = yield* act(
      owner,
      operations.governAxes,
      {
        axes: [{ attributeDefinitionRef, definitionRevision, expectedAllowanceRevision: 0 }],
        classification: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      subject,
    );
    if (!sameRef(axes.productRef, productRef) || !isCommittedRevision(axes.axisRevision)) {
      return yield* refused(operations.governAxes.path, 'owner governed another size axis');
    }
    const allowance = yield* act(
      owner,
      operations.governAllowedValues,
      {
        attributeDefinitionRef,
        definitionRevision,
        evidenceRefs: [evidenceRef],
        expectedAllowanceRevision: 0,
        expectedAxisRevision: axes.axisRevision,
        productRef,
        reason,
        values: sizes.map((size) => ({ kind: 'CONTROLLED', valueRef: setup.sizeValues[size] }) as const),
      },
      subject,
    );
    if (!sameRef(allowance.productRef, productRef) || !isCommittedRevision(allowance.allowanceRevision)) {
      return yield* refused(operations.governAllowedValues.path, 'owner governed other allowed size values');
    }
    return axes.axisRevision;
  });

/** One member's two-unit package of its exact Product/Variant form, its package-level GTIN and its SKU. */
const establishPackage = (
  owner: Owner,
  setup: Setup,
  productRef: Ref<'product'>,
  { fixture: member, variantRef }: { readonly fixture: FixtureMember; readonly variantRef: Ref<'variant'> },
  index: number,
) =>
  Effect.gen(function* establishMemberPackage() {
    const { tenantId } = owner.target;
    const subject = `${member.id}-package`;
    const proposed = benchmarkCatalogRef(
      tenantId,
      packageKind,
      benchmarkProposedId(owner.target, proposedFamilies.packageDefinition, index),
    );
    const created = yield* act(
      owner,
      operations.createPackage,
      {
        content: {
          amount: String(member.package.units),
          effectiveAt: effectiveFrom,
          form: { productRef, variantRef },
          unitRef: setup.unitRef,
        },
        definitionRef: proposed,
        evidenceRefs: [evidenceRef],
        reason,
      },
      subject,
    );
    if (!sameRef(created.definitionRef, proposed) || !sameRef(created.contentRevision.resourceRef, proposed)) {
      return yield* refused(operations.createPackage.path, 'owner did not confirm the proposed package identity');
    }
    const activated = yield* act(
      owner,
      operations.activatePackage,
      { evidenceRefs: [evidenceRef], expectedCurrent: created.contentRevision, reason },
      subject,
    );
    if (
      !sameRef(activated.definitionRef, proposed) ||
      !sameRef(activated.contentRevision.resourceRef, proposed) ||
      !isCommittedRevision(activated.contentRevision.revision)
    ) {
      return yield* refused(operations.activatePackage.path, 'owner activated another package definition');
    }
    yield* act(
      owner,
      operations.confirmGtin,
      {
        attributionEvidenceRef: evidenceRef,
        code: member.package.gtin,
        effectiveAt: effectiveFrom,
        expectedRevision: 0,
        reason,
        target: { kind: 'PACKAGE_LEVEL', packageDefinitionId: proposed.resourceId, tenantId },
      },
      member.id,
    );
    yield* act(
      owner,
      operations.assignSku,
      {
        code: member.sku,
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: variantRef.resourceId },
      },
      member.id,
    );
    return { packageRef: proposed, packageRevision: activated.contentRevision.revision, unitRef: setup.unitRef };
  });

const establishVisibility = (owner: Owner, productRef: Ref<'product'>, fixture: Product, ordinal: number) =>
  Effect.gen(function* establishScopedVisibility() {
    const effect = benchmarkVisibilityEffect(fixture.disposition);
    const rule = yield* act(
      owner,
      operations.createRule,
      {
        effect,
        provenanceRef: evidenceRef,
        purpose: 'VISIBILITY',
        reason,
        selector: { kind: 'PRODUCT', productRef },
        stableCode: `d26-${owner.target.seed}-${ordinal}`,
      },
      fixture.id,
    );
    const binding = yield* act(
      owner,
      operations.createBinding,
      {
        audience: { kind: 'SHARED' },
        commercialScope: commercialScopeOf(owner.target),
        effectiveFrom,
        provenanceRef: evidenceRef,
        reason,
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      fixture.id,
    );
    return { bindingRef: binding.applicabilityBindingRef, ruleRevisionRef: rule.initialRuleRevisionRef };
  });

const importProduct = (owner: Owner, setup: Setup, ordinal: number) =>
  Effect.gen(function* importOwnerProduct() {
    const fixture = benchmarkProduct(owner.target.seed, ordinal, owner.population);
    const created = yield* act(owner, operations.createProduct, { name: fixture.title.cs, reason }, fixture.id);
    const { product } = created;
    const [initial] = product.variants;
    const [first] = fixture.variants;
    if (
      initial === undefined ||
      first === undefined ||
      product.variants.length !== 1 ||
      initial.variantRef.resourceId !== created.variantId ||
      product.lifecycle !== 'DRAFT'
    ) {
      return yield* refused(operations.createProduct.path, 'owner did not create one DRAFT Product with its Variant');
    }
    const { productRef } = product;
    const typed = yield* act(
      owner,
      operations.setProductType,
      {
        expectedProductRevision: product.revision,
        impactBasis: setup.impactBasis,
        nextProductTypeRef: setup.productTypeRef,
        productRef,
        reason,
      },
      fixture.id,
    );
    const realized = [
      { fixture: first, variantRef: initial.variantRef },
      ...(yield* createMembers(owner, fixture, productRef, typed.revision, ordinal)),
    ];
    const axisRevision = yield* governAxis(owner, setup, productRef, realized);
    const confirmed = yield* Effect.forEach(
      realized,
      (member, position) =>
        act(
          owner,
          operations.confirmCombination,
          {
            evidenceRefs,
            expectedAxisRevision: axisRevision,
            expectedVariantRevision: position === 0 ? (created.initialVariantRevision ?? 1) : 1,
            productRef,
            reason,
            variantRef: member.variantRef,
          },
          member.fixture.id,
        ).pipe(
          Effect.flatMap(({ combinationAxisRevision, variant, variantRevision }) =>
            sameRef(variant.variantRef, member.variantRef) &&
            sameRef(variant.productRef, productRef) &&
            variant.lifecycle === 'ACTIVE' &&
            combinationAxisRevision === axisRevision &&
            variantRevision !== undefined &&
            isCommittedRevision(variantRevision)
              ? Effect.succeed({ ...member, variantRevision })
              : refused(operations.confirmCombination.path, 'owner did not confirm this ACTIVE Variant combination'),
          ),
        ),
      { concurrency: 1 },
    );
    const categoryRef = setup.categories[ordinal === owner.population - 1 ? 'rare' : 'common'];
    const assigned = yield* act(owner, operations.addCategory, { categoryRef, productRef, reason }, fixture.id);
    if (!sameRef(assigned.productRef, productRef) || !sameRef(assigned.categoryRef, categoryRef)) {
      return yield* refused(operations.addCategory.path, 'owner assigned another Product Category');
    }
    yield* Effect.forEach(
      locales,
      (locale) =>
        act(
          owner,
          operations.setLocalizedFacts,
          {
            evidenceRefs: [evidenceRef],
            expectedRevision: 0,
            facts:
              fixture.description === undefined
                ? { name: fixture.title[locale] }
                : { description: fixture.description[locale], name: fixture.title[locale] },
            locale,
            productRef,
            reason,
          },
          `${fixture.id}-${locale}`,
        ),
      { discard: true },
    );
    // Package activation, GTIN confirmation and SKU assignment require an ACTIVE Product and Variant.
    const active = yield* act(
      owner,
      operations.updateProduct,
      { expectedRevision: typed.revision, productRef, reason, targetLifecycle: 'ACTIVE' },
      fixture.id,
    );
    if (!sameRef(active.product.productRef, productRef) || active.product.lifecycle !== 'ACTIVE') {
      return yield* refused(operations.updateProduct.path, 'owner did not activate the Product');
    }
    const members = yield* Effect.forEach(
      confirmed,
      (member, position) =>
        establishPackage(owner, setup, productRef, member, ordinal * variantsPerProduct + position).pipe(
          Effect.map((established): MemberLedger => ({ ...member, ...established })),
        ),
      { concurrency: 1 },
    );
    const visibility = yield* establishVisibility(owner, productRef, fixture, ordinal);
    if (fixture.disposition === 'withdrawn') {
      const retired = yield* act(
        owner,
        operations.retireProduct,
        { expectedRevision: active.product.revision, productRef, reason },
        fixture.id,
      );
      if (!sameRef(retired.product.productRef, productRef) || retired.product.lifecycle !== 'RETIRED') {
        return yield* refused(operations.retireProduct.path, 'owner did not retire the withdrawn Product');
      }
    }
    return { ...visibility, fixture, members, productRef } satisfies ProductLedger;
  });

const productGrants = (tenantId: string, setup: Setup, { fixture, members, productRef }: ProductLedger) => [
  ...localizedGrants(tenantId, displayAndMatch, {
    field: 'PRODUCT_TITLE',
    resourceId: productRef.resourceId,
    resourceType: resourceTypes.product,
  }),
  ...(fixture.description === undefined
    ? []
    : localizedGrants(tenantId, displayAndMatch, {
        field: 'PRODUCT_DESCRIPTION',
        resourceId: productRef.resourceId,
        resourceType: resourceTypes.product,
      })),
  ...members.flatMap(({ packageRef, variantRef }) => {
    const variant = {
      memberVariantId: variantRef.resourceId,
      resourceId: variantRef.resourceId,
      resourceType: resourceTypes.variant,
    };
    const memberPackage = {
      memberVariantId: variantRef.resourceId,
      resourceId: packageRef.resourceId,
      resourceType: resourceTypes.packageDefinition,
    };
    return [
      ...grants(tenantId, ['DISPLAY'], { ...variant, field: 'VARIANT_IDENTITY' }),
      ...grants(tenantId, ['LOOKUP'], { ...variant, field: 'SKU' }),
      ...grants(tenantId, ['DISPLAY', 'FACET'], {
        ...variant,
        attributeDefinitionId: setup.definition.attributeDefinitionRef.resourceId,
        field: 'VARIANT_AXIS_VALUE',
      }),
      ...grants(tenantId, ['LOOKUP'], { ...memberPackage, field: 'GTIN' }),
      ...grants(tenantId, ['DISPLAY'], { ...memberPackage, field: 'PACKAGE_ROLE' }),
    ];
  }),
];

/** Fixture batches of at most 250 Products; inside a batch a fixed number of Products is in flight. */
const importPopulation = (owner: Owner, setup: Setup) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(owner.population / benchmarkFixture.batchSize) }, (_, batch) => batch),
    (batch) =>
      Effect.forEach(
        Array.from(
          { length: Math.min(benchmarkFixture.batchSize, owner.population - batch * benchmarkFixture.batchSize) },
          (_, index) => batch * benchmarkFixture.batchSize + index,
        ),
        (ordinal) => importProduct(owner, setup, ordinal),
        { concurrency: benchmarkImportBounds.inFlight },
      ).pipe(
        Effect.tap((imported) =>
          governDiscovery(
            owner,
            imported.flatMap((ledger) => productGrants(owner.target.tenantId, setup, ledger)),
            `batch-${batch}`,
          ),
        ),
      ),
  ).pipe(Effect.map((batches) => batches.flat()));

const bindingOf = (owner: Owner, setup: Setup, ledgers: readonly ProductLedger[]): BenchmarkBinding => ({
  categories: setup.categories,
  population: owner.population,
  products: Object.fromEntries(
    ledgers.map(({ fixture, members, productRef }) => [
      fixture.id,
      {
        members: Object.fromEntries(
          members.map(({ fixture: member, packageRef, variantRef }) => [
            member.id,
            { packageDefinitionRef: packageRef, variantRef },
          ]),
        ),
        productRef,
      },
    ]),
  ),
  seed: owner.target.seed,
  sizeDefinition: setup.definition.attributeDefinitionRef,
  sizeValues: setup.sizeValues,
  tenantId: owner.target.tenantId,
});

// ---------------------------------------------------------------------------------------------
// Independent staff readback, after every write settled.

const sameBasis = (left: CatalogProductInventoryBasis, right: CatalogProductInventoryBasis) =>
  left.contractVersion === right.contractVersion &&
  left.epoch === right.epoch &&
  left.epochScope === right.epochScope &&
  left.ownerModuleId === right.ownerModuleId &&
  left.population === right.population &&
  left.revisionSemantics === right.revisionSemantics &&
  left.sort === right.sort &&
  left.tenantId === right.tenantId;

const inventoryChain = 'inventory root-to-end chain';

/** A contiguous, advancing root-to-end chain with one unchanged basis; a restart cannot certify a partial set. */
const readInventory = (
  owner: Owner,
  request: CatalogProductInventoryRequest,
  basis: CatalogProductInventoryBasis | undefined,
  collected: readonly CatalogProductInventoryItem[],
): Effect.Effect<readonly CatalogProductInventoryItem[], BenchmarkOwnerFailure | BenchmarkPopulationMismatch> =>
  read(owner, operations.inventory, request).pipe(
    Effect.flatMap((page) => {
      if (page.kind !== 'page') {
        return Effect.fail(mismatch(inventoryChain));
      }
      const after = request.kind === 'after' ? request.cursor.afterProductId : undefined;
      const ids = page.items.map(({ productRef }) => productRef.resourceId);
      // The owner states the interval endpoint itself; it is verified against the items, never supplied from them.
      const through = page.interval.throughProductId;
      const intervalAfter = page.interval.kind === 'after' ? page.interval.afterProductId : undefined;
      if (
        page.basis.tenantId !== owner.target.tenantId ||
        (basis !== undefined && !sameBasis(basis, page.basis)) ||
        intervalAfter !== after ||
        page.interval.kind !== request.kind ||
        ids.some((id, index) => id <= (index === 0 ? (after ?? '') : (ids[index - 1] ?? ''))) ||
        through !== ids.at(-1) ||
        page.items.some(({ productRef }) => productRef.tenantId !== owner.target.tenantId)
      ) {
        return Effect.fail(mismatch(inventoryChain));
      }
      const items = [...collected, ...page.items];
      if (page.position.kind === 'suffix_exhausted') {
        return Effect.succeed(items);
      }
      const { cursor } = page.position;
      // A continuation must advance past every identity it certified; an empty `more` page cannot.
      if (
        through === undefined ||
        cursor.afterProductId !== through ||
        (after !== undefined && cursor.afterProductId <= after) ||
        !sameBasis(cursor.basis, page.basis)
      ) {
        return Effect.fail(mismatch(inventoryChain));
      }
      return readInventory(
        owner,
        { cursor, kind: 'after', limit: benchmarkImportBounds.inventoryPage },
        page.basis,
        items,
      );
    }),
  );

const latestBy = <A extends { readonly revision: number }>(entries: readonly A[]) =>
  entries.toSorted((left, right) => right.revision - left.revision).at(0);

const readLocalized = (owner: Owner, item: CatalogProductInventoryItem) =>
  Effect.forEach(
    locales,
    (locale) =>
      read(owner, operations.productHistory, { locale, productRef: item.productRef }).pipe(
        Effect.flatMap(({ history, localizedRevisions }) => {
          const head = latestBy(history.revisions);
          const facts = latestBy((localizedRevisions ?? []).filter((entry) => entry.locale === locale));
          if (
            head === undefined ||
            !sameRef(history.productRef, item.productRef) ||
            head.revision !== item.currentRevision ||
            head.lifecycle !== item.lifecycle
          ) {
            return Effect.fail(mismatch(productIdentity));
          }
          return facts?.kind === 'SET' && facts.name !== undefined
            ? Effect.succeed({ description: facts.description, head, name: facts.name })
            : Effect.fail(mismatch('localized title'));
        }),
      ),
    { concurrency: 1 },
  );

const visibilityScopeKeys = ['channelRef', 'commerceMarketRef', 'sellingLegalEntityRef', 'storefrontRef'] as const;

/** Committed binding and rule revision read back as configured; a missing rule is not a DENY. */
const readVisibility = (owner: Owner, ledger: ProductLedger) =>
  Effect.gen(function* readCommittedVisibility() {
    const bindingRead = yield* read(owner, operations.configuration, { resource: ledger.bindingRef });
    const ruleRead = yield* read(owner, operations.configuration, { resource: ledger.ruleRevisionRef.sourceRef });
    const binding = bindingRead.configuration.kind === 'BINDING' ? bindingRead.configuration.value : null;
    const revision = ruleRead.configuration.kind === 'REVISION' ? ruleRead.configuration.value : null;
    const scope = commercialScopeOf(owner.target);
    if (
      binding === null ||
      revision === null ||
      !sameRef(binding.bindingRef, ledger.bindingRef) ||
      binding.audience.kind !== 'SHARED' ||
      DateTime.formatIso(binding.effectiveFrom) !== effectiveFrom ||
      binding.effectiveTo !== undefined ||
      !sameRef(binding.ruleRevision.sourceRef, ledger.ruleRevisionRef.sourceRef) ||
      binding.ruleRevision.revision !== ledger.ruleRevisionRef.revision ||
      !sameRef(revision.revision.sourceRef, ledger.ruleRevisionRef.sourceRef) ||
      revision.revision.revision !== ledger.ruleRevisionRef.revision ||
      !visibilityScopeKeys.every((key) => sameRef(binding.commercialScope[key], scope[key])) ||
      revision.decisionPurpose !== 'VISIBILITY' ||
      revision.selector.kind !== 'PRODUCT' ||
      !sameRef(revision.selector.productRef, ledger.productRef)
    ) {
      return yield* mismatch(disclosureDecision);
    }
    return revision.effect;
  });

interface ObservedMember {
  readonly revision: number;
  readonly sizeDefinitionRef: Ref<typeof definitionKind>;
  readonly sizeValueRef: Ref<typeof controlledValueKind>;
  readonly variantRef: Ref<'variant'>;
}

type RecordedVariants = typeof ListRecordedVariantsResponseSchema.Type;

/** One recorded member: its single size value and its committed Variant history row. */
const readMember = (owner: Owner, ledger: ProductLedger, variant: RecordedVariants['variants'][number]) =>
  Effect.gen(function* readMemberHistory() {
    const committed = ledger.members.find(({ variantRef }) => sameRef(variantRef, variant.variantRef));
    const [axis] = variant.values;
    const [value] = axis?.values ?? [];
    if (
      committed === undefined ||
      axis === undefined ||
      variant.values.length !== 1 ||
      axis.values.length !== 1 ||
      value?.kind !== 'CONTROLLED' ||
      value.valueRef.moduleId !== catalogModuleId ||
      value.valueRef.resourceType !== resourceTypes.controlledValue
    ) {
      return yield* mismatch(variantSizeRelation);
    }
    const history = yield* read(owner, operations.variantHistory, {
      reference: { resourceRef: variant.variantRef, revision: committed.variantRevision },
    });
    if (
      !sameRef(history.reference.resourceRef, variant.variantRef) ||
      history.reference.revision !== committed.variantRevision ||
      history.productId !== ledger.productRef.resourceId ||
      history.lifecycle !== 'ACTIVE' ||
      Option.getOrNull(history.combinationKey) !== variant.combinationKey
    ) {
      return yield* mismatch(variantSizeRelation);
    }
    return {
      revision: history.reference.revision,
      sizeDefinitionRef: axis.attributeDefinitionRef,
      sizeValueRef: benchmarkCatalogRef(value.valueRef.tenantId, controlledValueKind, value.valueRef.resourceId),
      variantRef: variant.variantRef,
    } satisfies ObservedMember;
  });

const variantPopulation = 'Variant population';

/**
 * The complete Variant membership of every lifecycle comes from the Product detail; the recorded
 * combinations list only ACTIVE ones. Each member must be a recorded combination, joined by identity.
 */
const readMembers = (owner: Owner, ledger: ProductLedger, item: CatalogProductInventoryItem) =>
  Effect.gen(function* readRecordedMembers() {
    const { product } = yield* read(owner, operations.productDetail, { locale: 'cs', productRef: item.productRef });
    const recorded = yield* read(owner, operations.recordedVariants, { productRef: ledger.productRef });
    if (
      !sameRef(product.productRef, item.productRef) ||
      product.lifecycle !== item.lifecycle ||
      product.revision !== item.currentRevision
    ) {
      return yield* mismatch(productIdentity);
    }
    if (
      !sameRef(recorded.productRef, ledger.productRef) ||
      recorded.variants.length !== product.variants.length ||
      product.variants.some(({ lifecycle }) => lifecycle !== 'ACTIVE')
    ) {
      return yield* mismatch(variantPopulation);
    }
    return yield* Effect.forEach(
      product.variants,
      ({ variantRef }) => {
        const combination = recorded.variants.find((candidate) => sameRef(candidate.variantRef, variantRef));
        return combination === undefined
          ? Effect.fail(mismatch(variantPopulation))
          : readMember(owner, ledger, combination);
      },
      { concurrency: 1 },
    );
  });

const foundSku = (lookup: typeof SkuLookupResponseSchema.Type) =>
  Match.value(lookup).pipe(
    Match.tag('found', (found) => Option.some(found)),
    Match.tag('not_found', () => Option.none()),
    Match.exhaustive,
  );

/** The member's SKU, package and package-level GTIN as the owner retained them, addressed by code or identity. */
const readMemberCodes = (owner: Owner, ledger: ProductLedger, member: MemberLedger) =>
  Effect.gen(function* readCodeFacts() {
    const { tenantId } = owner.target;
    const sku = foundSku(yield* read(owner, operations.skuLookup, { code: member.fixture.sku }));
    const history = yield* read(owner, operations.packageHistory, {
      reference: { resourceRef: member.packageRef, revision: member.packageRevision },
    });
    const current = yield* read(owner, operations.gtinCurrent, { code: member.fixture.package.gtin });
    if (
      Option.isNone(sku) ||
      sku.value.state !== 'CURRENT' ||
      sku.value.target.kind !== 'VARIANT' ||
      sku.value.target.tenantId !== tenantId
    ) {
      return yield* mismatch(variantSkuRelation);
    }
    if (
      !sameRef(history.reference.resourceRef, member.packageRef) ||
      history.reference.revision !== member.packageRevision ||
      history.productId !== ledger.productRef.resourceId ||
      history.lifecycle !== 'ACTIVE' ||
      history.unitResourceId !== member.unitRef.resourceId ||
      history.unitResourceType !== member.unitRef.resourceType
    ) {
      return yield* mismatch(variantPackageRelation);
    }
    if (
      current.state !== 'CONFIRMED' ||
      current.target.kind !== 'PACKAGE_LEVEL' ||
      current.target.tenantId !== tenantId ||
      current.code !== member.fixture.package.gtin
    ) {
      return yield* mismatch(gtinRelation);
    }
    return {
      gtin: { code: current.code, packageId: current.target.packageDefinitionId },
      package: {
        definitionRef: benchmarkCatalogRef(tenantId, packageKind, history.reference.resourceRef.resourceId),
        memberId: history.variantId,
        units: /^[1-9]\d*$/u.test(history.amount) ? Number(history.amount) : Number.NaN,
      },
      sku: { code: sku.value.displayCode, variantId: sku.value.target.variantId },
    };
  });

const readCodes = (owner: Owner, ledger: ProductLedger) =>
  Effect.forEach(ledger.members, (member) => readMemberCodes(owner, ledger, member), { concurrency: 1 });

type Codes = Effect.Success<ReturnType<typeof readCodes>>;

/** Joins retained details by typed owner identity; a member without exactly one fact of a kind is unproven. */
const assembleVariant = (tenantId: string, { revision, sizeValueRef, variantRef }: ObservedMember, codes: Codes) => {
  const skus = codes.filter(({ sku }) => sku.variantId === variantRef.resourceId);
  const packages = codes.filter(({ package: memberPackage }) => memberPackage.memberId === variantRef.resourceId);
  const [skuFact] = skus;
  const [packageFact] = packages;
  if (skus.length !== 1 || skuFact === undefined) {
    return Effect.fail(mismatch(variantSkuRelation));
  }
  if (packages.length !== 1 || packageFact === undefined) {
    return Effect.fail(mismatch(variantPackageRelation));
  }
  const gtins = codes.filter(({ gtin: code }) => code.packageId === packageFact.package.definitionRef.resourceId);
  const [gtinFact] = gtins;
  if (gtins.length !== 1 || gtinFact === undefined) {
    return Effect.fail(mismatch(gtinRelation));
  }
  return Effect.succeed({
    package: {
      confirmedGtin: gtinFact.gtin.code,
      definitionRef: packageFact.package.definitionRef,
      gtinTargetRef: benchmarkCatalogRef(tenantId, packageKind, gtinFact.gtin.packageId),
      memberRef: benchmarkCatalogRef(tenantId, 'variant', packageFact.package.memberId),
      units: packageFact.package.units,
    },
    revision,
    sizeValueRef,
    sku: skuFact.sku.code,
    variantRef,
  });
};

const readProduct = (owner: Owner, ledgers: ReadonlyMap<string, ProductLedger>, item: CatalogProductInventoryItem) =>
  Effect.gen(function* readOwnerProduct() {
    const ledger = ledgers.get(item.productRef.resourceId);
    const { lifecycle } = item;
    if (ledger === undefined || !sameRef(ledger.productRef, item.productRef)) {
      return yield* mismatch('distinct Products');
    }
    const [cs, en] = yield* readLocalized(owner, item);
    if (cs === undefined || en === undefined || cs.head.revision !== en.head.revision || lifecycle === 'DRAFT') {
      return yield* mismatch(productIdentity);
    }
    const classification = yield* read(owner, operations.categoryClassification, { productRef: item.productRef });
    if (!sameRef(classification.productRef, item.productRef)) {
      return yield* mismatch('category assignment');
    }
    const decision = yield* readVisibility(owner, ledger);
    const observed = yield* readMembers(owner, ledger, item);
    const codes = yield* readCodes(owner, ledger);
    const variants = yield* Effect.forEach(
      observed,
      (member) => assembleVariant(owner.target.tenantId, member, codes),
      { concurrency: 1 },
    );
    const facts = {
      categoryRefs: classification.directCategories,
      decision,
      lifecycle,
      productRef: item.productRef,
      revision: cs.head.revision,
      title: { cs: cs.name, en: en.name },
      variants,
    };
    if (cs.description === undefined && en.description === undefined) {
      return { observed, product: facts satisfies BenchmarkOwnerProduct };
    }
    if (cs.description === undefined || en.description === undefined) {
      return yield* mismatch('localized description');
    }
    const described: BenchmarkOwnerProduct = { ...facts, description: { cs: cs.description, en: en.description } };
    return { observed, product: described };
  });

/** The size axis as the owner recorded it on the members, keyed by the fixture size of each member. */
const observedSizeAxis = (
  ledgers: readonly ProductLedger[],
  observed: readonly ObservedMember[],
): Effect.Effect<BenchmarkOwnerSnapshot['sizeAxis'], BenchmarkPopulationMismatch> => {
  const byVariant = new Map(observed.map((member) => [refKey(member.variantRef), member]));
  // Distinct owner identities are whole refs: a same-UUID ref of another tenant or kind stays distinct.
  const definitions = new Map(observed.map(({ sizeDefinitionRef }) => [refKey(sizeDefinitionRef), sizeDefinitionRef]));
  const [definitionRef] = definitions.values();
  const members = ledgers.flatMap((ledger) => ledger.members);
  const valueFor = (size: Size) => {
    const refs = new Map(
      members.flatMap(({ fixture, variantRef }) => {
        const recorded = fixture.size === size ? byVariant.get(refKey(variantRef)) : undefined;
        return recorded === undefined ? [] : [[refKey(recorded.sizeValueRef), recorded.sizeValueRef] as const];
      }),
    );
    const [value] = refs.values();
    return refs.size === 1 && value !== undefined ? Effect.succeed(value) : Effect.fail(mismatch(sizeValuesFact));
  };
  if (definitions.size !== 1 || definitionRef === undefined) {
    return Effect.fail(mismatch('size definition'));
  }
  return Effect.all(sizeRecord(valueFor)).pipe(Effect.map((values) => ({ definitionRef, values })));
};

const collectSnapshot = (owner: Owner, ledgers: readonly ProductLedger[]) =>
  Effect.gen(function* collectOwnerSnapshot() {
    const inventory = yield* readInventory(
      owner,
      { kind: 'root', limit: benchmarkImportBounds.inventoryPage },
      undefined,
      [],
    );
    const byProduct = new Map(ledgers.map((ledger) => [ledger.productRef.resourceId, ledger]));
    const collected = yield* Effect.forEach(inventory, (item) => readProduct(owner, byProduct, item), {
      concurrency: benchmarkImportBounds.inFlight,
    });
    const sizeAxis = yield* observedSizeAxis(
      ledgers,
      collected.flatMap(({ observed }) => observed),
    );
    return {
      products: collected.map(({ product }) => product),
      sizeAxis,
      tenantId: owner.target.tenantId,
      version: benchmarkFixture.version,
    } satisfies BenchmarkOwnerSnapshot;
  });

// ---------------------------------------------------------------------------------------------
// Entry points.

/**
 * The governed import core: decode the seed before any I/O, seed through real owner actions,
 * read the population back as staff, and release the write binding only after verification.
 * `seedBenchmarkTenant` fixes the capacity dimensions; only the recording proof calls this core.
 */
export const runBenchmarkSeed = Effect.fn('CommerceSearchBenchmark.runSeed')(function* runBenchmarkSeed(
  target: BenchmarkSeedTarget,
  transport: BenchmarkOwnerTransport,
  population: number,
) {
  const seed = yield* decodeBenchmarkSeedEffect(target.seed);
  const owner: Owner = {
    permits: yield* Semaphore.make(benchmarkImportBounds.inFlight),
    population,
    target: { ...target, seed },
    transport,
  };
  const setup = yield* seedSetup(owner);
  const ledgers = yield* importPopulation(owner, setup);
  const binding = bindingOf(owner, setup, ledgers);
  const snapshot = yield* collectSnapshot(owner, ledgers);
  return yield* verifyBenchmarkPopulation({ seed, tenantId: target.tenantId }, binding, snapshot);
});

/** One setup gateway request: the owner audience, with the seller exactly for seller-scoped owner definitions. */
type SetupGatewayRequest =
  | { readonly audience: OwnerAudience }
  | { readonly audience: OwnerAudience; readonly legalEntityId: string };

/** The part of the native ingress the setup transport addresses. */
export interface BenchmarkNativeGateway<E = never> {
  readonly compositionRevision: string;
  readonly ownerOrigins: ReadonlyMap<string, string>;
  readonly shell: {
    readonly issueFixtureSetupGateway: (input: SetupGatewayRequest) => Effect.Effect<{ readonly token: string }, E>;
  };
}

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/**
 * Resolves one owner call to its native origin, real route and gateway authority: the declared
 * owner audience, and the measured seller exactly for seller-scoped owner definitions.
 */
export const benchmarkNativeRoute = <E,>(ingress: BenchmarkNativeGateway<E>, request: BenchmarkOwnerRequest) =>
  Effect.gen(function* routeNative() {
    const failure = (cause: string) => ownerFailure(request.path, cause);
    const { audience } = request;
    const origin = ingress.ownerOrigins.get(request.audience);
    if (origin === undefined) {
      return yield* refused(request.path, `the native ingress hosts no ${request.audience} owner`);
    }
    const body = yield* encodeJson(request.payload).pipe(Effect.mapError(() => failure('request is not JSON')));
    const authority = yield* ingress.shell
      .issueFixtureSetupGateway(
        Option.match(request.legalEntityId, {
          onNone: () => ({ audience }),
          onSome: (legalEntityId) => ({ audience, legalEntityId }),
        }),
      )
      .pipe(Effect.mapError(() => failure('the native setup gateway refused the owner audience')));
    const headers = new Headers({
      authorization: `Bearer ${authority.token}`,
      'content-type': 'application/json',
      'x-correlation-id': randomUUID(),
      'x-ontos-composition-revision': ingress.compositionRevision,
    });
    if (Option.isSome(request.idempotencyKey)) {
      headers.set('idempotency-key', request.idempotencyKey.value);
    }
    return { body, headers, url: `${origin}${request.path}` };
  });

/** The authorized native setup gateway of A-04: owner audience, optional seller scope, real routes. */
const nativeTransport =
  <E,>(ingress: BenchmarkNativeGateway<E>): BenchmarkOwnerTransport =>
  (request) =>
    Effect.gen(function* sendNative() {
      const failure = (cause: string) => ownerFailure(request.path, cause);
      const { body, headers, url } = yield* benchmarkNativeRoute(ingress, request);
      const response = yield* Effect.tryPromise(async () => await fetch(url, { body, headers, method: 'POST' })).pipe(
        Effect.mapError(() => failure('owner transport failed')),
      );
      const text = yield* Effect.tryPromise(async () => await response.text()).pipe(
        Effect.mapError(() => failure('owner reply was unreadable')),
      );
      return { body: Option.getOrNull(decodeJson(text)), status: response.status };
    });

/**
 * Seeds one measured tenant: 100,000 Products × five real Variants through the native ingress.
 * The bench run supplies the configured tenant, seller, storefront, B2C market and authorized ingress.
 */
export const seedBenchmarkTenant = <E,>(target: BenchmarkSeedTarget, ingress: BenchmarkNativeGateway<E>) =>
  runBenchmarkSeed(target, nativeTransport(ingress), benchmarkFixture.products);

export const benchmarkCohorts = {
  blocked: {
    b2b: 'B2B admission and disclosure',
    comparableListing: 'Comparable owner price and availability',
    content: 'D23 public Content',
    defaultGroups: 'Default all-group configuration with ready non-Product groups',
    synonyms: 'Activated locale-specific approved synonym rule',
  },
  completeH5: false,
  missingStatus: 'BLOCKED',
  scope: 'Explicitly configured Guest Product subset',
  version: benchmarkFixture.version,
} as const;

export const benchmarkEligibleCount = (population: number, selectivity: 'common' | 'rare') =>
  selectivity === 'rare' ? 1 : population - 3;

export interface BenchmarkBinding {
  readonly categories: Readonly<Record<'common' | 'rare', Ref<typeof categoryKind>>>;
  readonly population: number;
  readonly products: Readonly<
    Record<
      string,
      {
        readonly members: Readonly<
          Record<
            string,
            {
              readonly packageDefinitionRef: Ref<typeof packageKind>;
              readonly variantRef: Ref<'variant'>;
            }
          >
        >;
        readonly productRef: Ref<'product'>;
      }
    >
  >;
  readonly seed: number;
  readonly sizeDefinition: Ref<'attribute-definition'>;
  readonly sizeValues: Readonly<Record<Size, Ref<typeof controlledValueKind>>>;
  readonly tenantId: string;
}
