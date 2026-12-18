import { createHash } from 'node:crypto';

import { DateTime, Effect, Predicate, Result, Schema } from 'effect';

import { OntosSearchRequestSchema, ResourceRefSchema } from '../../../apps/shell-super-app/shared/browser-api.ts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchCandidateSchema,
} from '../../../packages/catalog-selection-contracts/src/domain/catalog-search-facts.ts';
import type {
  CatalogSearchCandidate,
  CatalogSearchRecordedMember,
} from '../../../packages/catalog-selection-contracts/src/domain/catalog-search-facts.ts';
import { catalogSearchDocumentDigestInput } from '../../../packages/catalog-selection-contracts/src/domain/catalog-search-source-contract.ts';
import { ProductRefSchema } from '../../../packages/catalog-selection-contracts/src/resources/product.ts';
import { VariantRefSchema } from '../../../packages/catalog-selection-contracts/src/resources/variant.ts';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchSuggestionsRequestSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { SearchConfigurationCurrentRequestSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-current.ts';
import { SearchConfigurationRevisionsRequestSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-revisions.ts';

/*
 * The fixture manifest of the DEV capacity job (P-8, F-7 T4): which owner-seeded population the job measures, and
 * every question it asks with the typed answer it must get. Pin the private file by SHA-256, never commit it: it
 * contains staff emails, queries and visibility references. Passwords and the managed client key travel separately.
 */

const STOREFRONT_FULL = 'storefront.full';

/** The request classes the owner's budgets name, each with its own p99 bound. */
export const capacityClasses = [
  'staff.full',
  'staff.suggestions',
  'storefront.listing',
  STOREFRONT_FULL,
  'storefront.suggestions',
  'operator',
] as const;
const CapacityClassSchema = Schema.Literals(capacityClasses);
export type CapacityClass = typeof CapacityClassSchema.Type;

/**
 * The worst cases the owner named, plus the ordinary population: Products with 1,000 Variants (4,000 codes), deep
 * Category trees, long texts in several locales, and staff callers whose units are restricted.
 */
export const capacityCohorts = [
  'ordinary',
  'variants-1000',
  'deep-categories',
  'long-multilocale-texts',
  'restricted-staff-units',
] as const;
const CapacityCohortSchema = Schema.Literals(capacityCohorts);
export type CapacityCohort = typeof CapacityCohortSchema.Type;

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200), Schema.isTrimmed());
const questionId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,79}$/u));
const accountKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u));
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
/** The public identifiers of the Storefront API: a Product and a Category are never interchangeable here. */
const CapacityProductIdSchema = uuid.pipe(Schema.brand('CapacityProductId'));
const CapacityVariantIdSchema = uuid.pipe(Schema.brand('CapacityVariantId'));
const CapacityCategoryIdSchema = uuid.pipe(Schema.brand('CapacityCategoryId'));
const CapacityLegalEntityIdSchema = uuid.pipe(Schema.brand('CapacityLegalEntityId'));
const CapacityTenantIdSchema = uuid.pipe(Schema.brand('CapacityTenantId'));
/** The Storefront Registry application key a token states (`akros-storefront`, `ontos-demo-search`, or a run's own). */
const CapacityStorefrontAppIdSchema = Schema.String.check(Schema.isPattern(/^[\w.-]{1,120}$/u)).pipe(
  Schema.brand('CapacityStorefrontAppId'),
);
const CapacityRunAssignmentIdSchema = uuid.pipe(Schema.brand('CapacityRunAssignmentId'));
const CapacityFixtureIdSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,79}$/u)).pipe(
  Schema.brand('CapacityFixtureId'),
);
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const listedOnce = Schema.makeFilter((ids: readonly string[]) =>
  new Set(ids).size === ids.length ? undefined : 'identifiers are listed once',
);
const productIds = Schema.Array(CapacityProductIdSchema).check(listedOnce);
const categoryIds = Schema.Array(CapacityCategoryIdSchema).check(listedOnce);
/** Content units are named by the Content owner's identifier, which the storefront answers verbatim. */
const CapacityContentIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('CapacityContentId'),
);
const contentIds = Schema.Array(CapacityContentIdSchema).check(listedOnce);
/** The optional groups of Full Search and suggestions: a question that names one requires it served, never disabled. */
const OptionalGroupSchema = Schema.Literals(['categories', 'content']);

/** An exact count, or a lower bound where the population grows between seedings. */
const TotalExpectationSchema = Schema.Union([Schema.Struct({ exact: count }), Schema.Struct({ atLeast: count })]);
export type TotalExpectation = typeof TotalExpectationSchema.Type;

/** What one page of Products must show: the oracle the seeding recorded, never derived from a response. */
const ProductPageExpectationFields = {
  excludedProductIds: Schema.optionalKey(productIds),
  firstCode: Schema.optionalKey(
    Schema.Struct({ code: Schema.Literals(['SKU', 'GTIN']), variantId: CapacityVariantIdSchema }),
  ),
  firstProductId: Schema.optionalKey(CapacityProductIdSchema),
  requiredProductIds: Schema.optionalKey(productIds),
  total: Schema.optionalKey(TotalExpectationSchema),
};
const ProductPageExpectationSchema = Schema.Struct(ProductPageExpectationFields);
export type ProductPageExpectation = typeof ProductPageExpectationSchema.Type;

const emptyQuery = Schema.Struct({ state: Schema.Literal('empty_query') });

const ListingExpectationSchema = Schema.Union([
  emptyQuery,
  Schema.Struct({
    ...ProductPageExpectationFields,
    facets: Schema.optionalKey(Schema.Literals(['present', 'absent'])),
    state: Schema.Literal('results'),
  }),
]);
export type ListingExpectation = typeof ListingExpectationSchema.Type;

const FullExpectationSchema = Schema.Union([
  emptyQuery,
  Schema.Struct({
    products: ProductPageExpectationSchema,
    requiredCategoryIds: Schema.optionalKey(categoryIds),
    requiredContentIds: Schema.optionalKey(contentIds),
    /** Groups that must be answered `ready`: a disabled group would make a fast answer that measured nothing. */
    servedGroups: Schema.optionalKey(Schema.Array(OptionalGroupSchema)),
    state: Schema.Literal('results'),
  }),
]);
export type FullExpectation = typeof FullExpectationSchema.Type;

const SuggestionsExpectationSchema = Schema.Union([
  emptyQuery,
  Schema.Struct({ state: Schema.Literal('disabled') }),
  Schema.Struct({
    requiredCategoryIds: Schema.optionalKey(categoryIds),
    requiredContentIds: Schema.optionalKey(contentIds),
    requiredProductIds: Schema.optionalKey(productIds),
    state: Schema.Literal('suggestions'),
  }),
]);
export type SuggestionsExpectation = typeof SuggestionsExpectationSchema.Type;

const StaffRefSchema = Schema.Struct({
  moduleId: ResourceRefSchema.fields.moduleId,
  resourceId: ResourceRefSchema.fields.resourceId,
  resourceType: ResourceRefSchema.fields.resourceType,
});
export type StaffRef = typeof StaffRefSchema.Type;

/**
 * What a staff discovery page must show. `forbiddenRefs` are records outside the caller's units: an answer that names
 * one is a wrong answer however fast it was, and so is a `partial` flag other than the one the seeding recorded.
 */
const StaffRefExpectationSchema = Schema.Struct({
  forbiddenRefs: Schema.optionalKey(Schema.Array(StaffRefSchema)),
  requiredRefs: Schema.optionalKey(Schema.Array(StaffRefSchema)),
});
export type StaffRefExpectation = typeof StaffRefExpectationSchema.Type;
const StaffExpectationSchema = Schema.Struct({
  ...StaffRefExpectationSchema.fields,
  partial: Schema.optionalKey(Schema.Boolean),
  total: Schema.optionalKey(TotalExpectationSchema),
});
export type StaffExpectation = typeof StaffExpectationSchema.Type;
/**
 * What a typeahead answer must show: its refs, and how many suggestions it returns. A typeahead answer has no total, so
 * `returned` is required: without it an empty answer would satisfy a question that names no required record.
 */
const StaffSuggestionsExpectationSchema = Schema.Struct({
  ...StaffRefExpectationSchema.fields,
  returned: TotalExpectationSchema,
});
export type StaffSuggestionsExpectation = typeof StaffSuggestionsExpectationSchema.Type;

const questionFields = { cohort: CapacityCohortSchema, id: questionId } as const;

const StorefrontListingQuestionSchema = Schema.Struct({
  ...questionFields,
  class: Schema.Literal('storefront.listing'),
  expect: ListingExpectationSchema,
  request: StorefrontProductSearchRequestSchema,
});
const StorefrontFullQuestionSchema = Schema.Struct({
  ...questionFields,
  class: Schema.Literal(STOREFRONT_FULL),
  expect: FullExpectationSchema,
  request: StorefrontSearchRequestSchema,
});
const StorefrontSuggestionsQuestionSchema = Schema.Struct({
  ...questionFields,
  class: Schema.Literal('storefront.suggestions'),
  expect: SuggestionsExpectationSchema,
  request: StorefrontSearchSuggestionsRequestSchema,
});

/** A staff question carries no composition revision: the job adds the one the caller's session currently has. */
const staffQuestionFields = { ...questionFields, account: accountKey } as const;
const StaffFullQuestionSchema = Schema.Struct({
  ...staffQuestionFields,
  class: Schema.Literal('staff.full'),
  expect: StaffExpectationSchema,
  request: OntosSearchRequestSchema,
});
/**
 * Staff suggestions are the typeahead answers of the Shell search bar (`POST /shell/search-suggestions` with the prefix
 * typed so far), the same governed search read without total or continuation; the 300 ms budget applies to them. Their
 * oracle checks the refs and the number of suggestions returned: a typeahead answer has no `partial` flag or total.
 */
const StaffSuggestionsQuestionSchema = Schema.Struct({
  ...staffQuestionFields,
  class: Schema.Literal('staff.suggestions'),
  expect: StaffSuggestionsExpectationSchema,
  request: Schema.Struct({ query: OntosSearchRequestSchema.fields.query }),
});

/**
 * The operator operations every one of which must answer in under one second: opening a staff hit (a governed owner
 * read), and the Commerce Search operator reads of projection status and configuration.
 */
const OperatorOperationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('open-hit'), ref: StaffRefSchema }),
  Schema.Struct({
    kind: Schema.Literal('projection-status'),
    languageTag: text,
    storefrontAppId: CapacityStorefrontAppIdSchema,
  }),
  Schema.Struct({ kind: Schema.Literal('configuration-current'), request: SearchConfigurationCurrentRequestSchema }),
  Schema.Struct({
    kind: Schema.Literal('configuration-revisions'),
    request: SearchConfigurationRevisionsRequestSchema,
  }),
]);
export type OperatorOperation = typeof OperatorOperationSchema.Type;

const OperatorQuestionSchema = Schema.Struct({
  ...questionFields,
  account: accountKey,
  class: Schema.Literal('operator'),
  operation: OperatorOperationSchema,
});

const CapacityQuestionSchema = Schema.Union([
  StorefrontListingQuestionSchema,
  StorefrontFullQuestionSchema,
  StorefrontSuggestionsQuestionSchema,
  StaffFullQuestionSchema,
  StaffSuggestionsQuestionSchema,
  OperatorQuestionSchema,
]);
export type CapacityQuestion = typeof CapacityQuestionSchema.Type;
/** One question as a manifest writes it. */
export type CapacityQuestionJson = typeof CapacityQuestionSchema.Encoded;
export const decodeCapacityQuestion = Schema.decodeUnknownEffect(CapacityQuestionSchema);

/** One staff caller: the account by email, and the company it selects when its units list per company. */
const StaffAccountSchema = Schema.Struct({
  email: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320), Schema.isLowercased()),
  key: accountKey,
  legalEntityId: Schema.optionalKey(CapacityLegalEntityIdSchema),
  /** What the account stands for in the report, for example `restricted: Sklad role, no Finance unit`. */
  purpose: text,
  /** The run role assignment the seeding gave the account; revoking it removes everything the seeding granted. */
  runAssignmentId: Schema.optionalKey(CapacityRunAssignmentIdSchema),
});
export type StaffAccount = typeof StaffAccountSchema.Type;

/** The worst case the seeder reports. Only the locale count is public. */
const PopulationSchema = Schema.Struct({
  categoryDepth: count,
  locales: Schema.Array(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64))).check(
    Schema.isMinLength(1),
  ),
  longestTextCharacters: count,
  maxCodesPerProduct: count.check(Schema.isLessThanOrEqualTo(4000)),
  maxVariantsPerProduct: count.check(Schema.isLessThanOrEqualTo(1000)),
  products: count,
  staffUnits: count,
  variants: count,
});

/**
 * A gate of the owner's worst case that the seeding could not populate on the measured deployment: the run measures
 * without it, and the report names it next to the verdict instead of claiming it.
 */
const UnmeasuredGateSchema = Schema.Struct({ gate: text, reason: text });
export type UnmeasuredGate = typeof UnmeasuredGateSchema.Type;

const everyAccountDeclared = (manifest: {
  readonly questions: readonly CapacityQuestion[];
  readonly staff: { readonly accounts: readonly StaffAccount[] };
}) => {
  const keys = new Set(manifest.staff.accounts.map(({ key }) => key));
  const missing = manifest.questions.find((question) => 'account' in question && !keys.has(question.account));
  return missing === undefined ? undefined : `question ${missing.id} names an undeclared account`;
};

const distinctQuestionIds = (manifest: { readonly questions: readonly CapacityQuestion[] }) =>
  new Set(manifest.questions.map(({ id }) => id)).size === manifest.questions.length
    ? undefined
    : 'question identifiers are listed once';

const CapacityFixtureManifestSchema = Schema.Struct({
  fixtureId: CapacityFixtureIdSchema,
  kind: Schema.Literal('ontos.search-capacity.fixture'),
  population: PopulationSchema,
  questions: Schema.Array(CapacityQuestionSchema).check(Schema.isMinLength(1)),
  schemaVersion: Schema.Literal(1),
  /** The seeder and its seed: the same seed on the same SHA reproduces the same population. */
  seed: Schema.Struct({
    digest: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
    generator: text,
    seed: Schema.Int.check(Schema.isBetween({ maximum: 4_294_967_295, minimum: 0 })),
  }),
  staff: Schema.Struct({
    accounts: Schema.Array(StaffAccountSchema).check(
      Schema.makeFilter((accounts) =>
        new Set(accounts.map(({ key }) => key)).size === accounts.length ? undefined : 'account keys are listed once',
      ),
    ),
  }),
  storefront: Schema.Struct({
    /** The Selling Legal Entity the token is issued for when the client is bound to several. */
    legalEntityId: Schema.optionalKey(CapacityLegalEntityIdSchema),
    /** The storefront application the client is bound to: the edge keys the client's limits on it. */
    storefrontAppId: CapacityStorefrontAppIdSchema,
    tenantId: CapacityTenantIdSchema,
  }),
  unmeasured: Schema.Array(UnmeasuredGateSchema),
}).check(Schema.makeFilter(everyAccountDeclared), Schema.makeFilter(distinctQuestionIds));
export type CapacityFixtureManifest = typeof CapacityFixtureManifestSchema.Type;
/** The manifest as the seeder writes it. */
export type CapacityFixtureManifestJson = typeof CapacityFixtureManifestSchema.Encoded;

export const decodeCapacityFixtureManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CapacityFixtureManifestSchema),
);

// The staff readback proves population, not what is searchable. The latter requires one assembled
// Catalog Search Source candidate, from the same Product and Variant revisions as the readback.
const revisionSchema = Schema.Int.check(Schema.isGreaterThan(0));
const catalogReadback = Schema.Struct({
  products: Schema.NonEmptyArray(
    Schema.Struct({
      productRef: ProductRefSchema,
      revision: revisionSchema,
      variants: Schema.NonEmptyArray(Schema.Struct({ revision: revisionSchema, variantRef: VariantRefSchema })),
    }),
  ),
  searchCandidate: Schema.optionalKey(CatalogSearchCandidateSchema),
  tenantId: CapacityTenantIdSchema,
});

export const variantCodeProbes = (questions: readonly CapacityQuestion[]) =>
  questions.flatMap((question) => {
    if (
      question.class !== STOREFRONT_FULL ||
      question.cohort !== 'variants-1000' ||
      question.expect.state !== 'results'
    ) {
      return [];
    }
    const { firstCode, firstProductId } = question.expect.products;
    return firstCode === undefined ? [] : [{ ...question.request, ...firstCode, firstProductId, id: question.id }];
  });

const candidateMatchesReadback = (
  candidate: CatalogSearchCandidate,
  products: typeof catalogReadback.Type.products,
  questions: readonly CapacityQuestion[],
) => {
  const input = catalogSearchDocumentDigestInput(candidate);
  if (Result.isFailure(input) || createHash('sha256').update(input.success).digest('hex') !== candidate.docDigest) {
    return false;
  }
  const productId = candidate.productRef.resourceId;
  const product = products.find(({ productRef }) => productRef.resourceId.toLowerCase() === productId);
  if (
    product === undefined ||
    candidate.productRef.tenantId !== product.productRef.tenantId ||
    candidate.vector.product !== product.revision
  ) {
    return false;
  }
  const revisions = new Map(
    product.variants.map(({ revision, variantRef }) => [variantRef.resourceId.toLowerCase(), revision]),
  );
  if (candidate.variants.some(({ revision, variantRef }) => revisions.get(variantRef.resourceId) !== revision)) {
    return false;
  }
  const probes = variantCodeProbes(questions);
  return (
    probes.length > 0 &&
    probes.every((probe) => {
      const member = candidate.variants.find(({ variantRef }) => variantRef.resourceId === probe.variantId);
      return (
        probe.firstProductId === productId &&
        probe.locale === candidate.locale &&
        member !== undefined &&
        member.identityUses.includes('DISPLAY') &&
        member.codes.some(
          (code) =>
            code.target.kind === 'VARIANT' &&
            code.uses.includes('LOOKUP') &&
            code.uses.includes('MATCH') &&
            (probe.code === 'SKU'
              ? Predicate.isTagged(code, 'CURRENT_SKU') && code.comparisonKey === probe.query.trim().toUpperCase()
              : Predicate.isTagged(code, 'CONFIRMED_GTIN') && code.digits === probe.query),
        )
      );
    })
  );
};

/** LOOKUP is the indexing grant. A retained SKU additionally needs its original target visible. */
const searchableCodeCount = (member: CatalogSearchRecordedMember) => {
  const display = member.identityUses.includes('DISPLAY');
  return member.codes.filter((code) => {
    if (!code.uses.includes('LOOKUP')) {
      return false;
    }
    if (!Predicate.isTagged(code, 'HISTORICAL_SKU')) {
      return true;
    }
    const { target } = code;
    return (
      display &&
      (target.kind === 'VARIANT' ||
        member.packages.some(
          ({ definitionRef, uses }) =>
            definitionRef.resourceId === target.definitionRef.resourceId && uses.includes('DISPLAY'),
        ))
    );
  }).length;
};

/** Pin only counts, the validity deadline and a digest. The owner readback is private and never enters a capacity report. */
export const catalogEvidence = (json: string, manifest: Pick<CapacityFixtureManifest, 'questions' | 'storefront'>) => {
  const check = Schema.makeFilter(({ products, searchCandidate, tenantId }: typeof catalogReadback.Type) => {
    if (tenantId !== manifest.storefront.tenantId) {
      return 'wrong capacity tenant';
    }
    const parents = new Set<string>();
    const members = new Map<string, string>();
    for (const { productRef, variants } of products) {
      if (productRef.tenantId !== tenantId || parents.has(productRef.resourceId.toLowerCase())) {
        return 'foreign or duplicate Product';
      }
      parents.add(productRef.resourceId.toLowerCase());
      for (const { variantRef } of variants) {
        if (variantRef.tenantId !== tenantId || members.has(variantRef.resourceId.toLowerCase())) {
          return 'foreign or duplicate Variant';
        }
        members.set(variantRef.resourceId.toLowerCase(), productRef.resourceId.toLowerCase());
      }
    }
    for (const question of manifest.questions) {
      if ('account' in question) {
        continue;
      }
      const expected = 'products' in question.expect ? question.expect.products : question.expect;
      if (
        ('firstCode' in expected &&
          (expected.firstProductId === undefined ||
            members.get(expected.firstCode.variantId) !== expected.firstProductId)) ||
        ('firstProductId' in expected && !parents.has(expected.firstProductId)) ||
        ('requiredProductIds' in expected && expected.requiredProductIds.some((id) => !parents.has(id)))
      ) {
        return 'fixture Product or Variant absent from owner readback';
      }
    }
    if (searchCandidate !== undefined && !candidateMatchesReadback(searchCandidate, products, manifest.questions)) {
      return 'Catalog candidate does not match its document digest, owner revisions or measured code probes';
    }
    return true;
  });
  return Schema.decodeUnknownEffect(
    Schema.fromJsonString(catalogReadback.check(check)),
    CATALOG_SEARCH_PARSE_OPTIONS,
  )(json).pipe(
    Effect.map(({ products, searchCandidate }) => {
      let maxVariantsPerProduct = 0;
      let variants = 0;
      for (const product of products) {
        maxVariantsPerProduct = Math.max(maxVariantsPerProduct, product.variants.length);
        variants += product.variants.length;
      }
      return {
        digest: createHash('sha256').update(json).digest('hex'),
        maxVariantsPerProduct,
        products: products.length,
        searchableCodes:
          searchCandidate?.variants.reduce((total, member) => total + searchableCodeCount(member), 0) ?? 0,
        searchableVariants: searchCandidate?.variants.length ?? 0,
        validUntilEpochMs:
          searchCandidate?.validUntil.kind === 'BOUNDED'
            ? DateTime.toEpochMillis(DateTime.makeUnsafe(searchCandidate.validUntil.at))
            : null,
        variants,
      };
    }),
  );
};
export type CatalogEvidence = Effect.Success<ReturnType<typeof catalogEvidence>>;
