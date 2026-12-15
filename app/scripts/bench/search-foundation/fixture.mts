import { createHash } from 'node:crypto';

import { Effect, Schema } from 'effect';

import { SEED_LOCALES, tokenSeed } from '../../search-local/seed-data.mts';
import type { WorstCaseMemberCodes } from '../../search-local/seed-data.mts';
import { CAPACITY_IN_FLIGHT } from './schedule.mts';
import type { CapacityFixtureManifestJson } from './manifest.mts';

/*
 * The fixture manifest of one capacity seeding (P-8, F-7 T4), built from what the owners answered while seeding: every
 * question names a record the seeding created, and every oracle states only what that seeding guarantees (a required
 * hit, a hidden record that must never appear, an exact total over a run-unique population). Pure, so the seeding and
 * its dry run produce the manifest the same way.
 */

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Modules whose reads the restricted staff caller does not hold: their records must never reach it. */
export const RESTRICTED_HIDDEN_MODULES = ['party.registry', 'projects'] as const;
/** A capability the restricted caller's role keeps: every read outside the hidden modules. */
export const restrictedRoleAdmits = (capabilityKey: string) =>
  !RESTRICTED_HIDDEN_MODULES.some((moduleId) => capabilityKey.startsWith(`${moduleId}.`));

/**
 * The edge limits of the dedicated capacity Storefront Client: 50 in flight and a rate no window of the schedule
 * reaches, so a 429 in the report is a real refusal, never the deployment's defaults (32 in flight, 300 per 5 s), which
 * stay unchanged for every other client.
 */
export const CAPACITY_CLIENT_LIMITS = {
  inFlight: CAPACITY_IN_FLIGHT,
  requestRate: { requests: 10_000, windowSeconds: 10 },
} as const;

/** The `ONTOS_STOREFRONT_CLIENT_LIMITS` value of the edge that admits the capacity client. */
export const capacityClientLimitsConfiguration = (storefront: {
  readonly storefrontAppId: string;
  readonly tenantId: string;
}) =>
  encodeJson([
    { ...CAPACITY_CLIENT_LIMITS, storefrontAppId: storefront.storefrontAppId, tenantId: storefront.tenantId },
  ]);

export interface SeededRecord {
  readonly kind: string;
  readonly marker: string;
  readonly moduleId: string;
  readonly ordinal: number;
  readonly resourceId: string;
  readonly resourceType: string;
}

/** A Product on the storefront, with the title a shopper would type. */
export interface SeededProduct {
  readonly marker: string;
  readonly productId: string;
  readonly title: string;
}

export interface CapacitySeedFacts {
  /** The deep Category chain, root first, and the one Product assigned to its leaf. */
  readonly deep: {
    readonly categoryIds: readonly string[];
    readonly leaf: SeededRecord;
    readonly product: SeededProduct;
  };
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly ownerEmail: string;
  /** Every searchable record of the owners' population (Party, Catalog, Projects, Content, …). */
  readonly records: readonly SeededRecord[];
  /** The restricted run role assignment: the only access the dedicated benchmark person holds, revoked to clean up. */
  readonly restrictedAssignmentId: string;
  readonly restrictedEmail: string;
  /** The root of the realistic Category chain every realistic Product is assigned under. */
  readonly rootCategoryId: string;
  readonly storefrontAppId: string;
  /** The realistic Products the storefront publishes. */
  readonly storefrontProducts: readonly SeededProduct[];
  readonly tenantId: string;
  readonly token: string;
  readonly worstCase: {
    readonly codes: WorstCaseMemberCodes;
    readonly members: number;
    readonly productId: string;
    readonly variantId: string;
  };
}

type Question = CapacityFixtureManifestJson['questions'][number];
interface StaffRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

const OWNER = 'owner';
const RESTRICTED = 'restricted';
/** The longest seeded text: a realistic Product's localized description (seed.mts). */
const LONGEST_TEXT = 4000;
/**
 * Searchable codes of the worst-case Product: its one ACTIVE Variant's current and historical SKU and current GTIN
 * (its retired GTIN leaves search). Catalog assigns codes only to ACTIVE Variants, and the axis-less seeding activates
 * one, so the owner's 4,000 codes on one Product are not seeded (`unmeasuredGates`).
 */
const WORST_CASE_CODES = 3;
/** Per Variant of the owner's worst case: a current and a historical SKU and GTIN. */
const CODES_PER_VARIANT = 4;
const LISTING = 'storefront.listing';
const FULL = 'storefront.full';
const SUGGESTIONS = 'storefront.suggestions';
const STAFF_FULL = 'staff.full';
const STAFF_SUGGESTIONS = 'staff.suggestions';
const OPERATOR = 'operator';
const ORDINARY = 'ordinary';
const LONG = 'long-multilocale-texts';
const VARIANTS = 'variants-1000';
const DEEP = 'deep-categories';
const RESTRICTED_COHORT = 'restricted-staff-units';
const RESULTS = 'results';
const SUGGESTED = 'suggestions';
const PRODUCT = 'product';
const CATEGORY = 'category';
const CONTENT = 'content';
/** Both optional groups must be served: the storefront configuration of the seeding turns them on. */
const SERVED_GROUPS = ['categories', 'content'] as const;

const required = (productId: string) => ({ requiredProductIds: [productId] });

const refOf = ({ moduleId, resourceId, resourceType }: SeededRecord): StaffRef => ({
  moduleId,
  resourceId,
  resourceType,
});

/**
 * The Category and Content groups of Full Search and suggestions: each seeded Category and published Content unit is
 * asked by its marker, and the answer must serve both groups and name the record in its own group.
 */
const groupQuestions = (facts: CapacitySeedFacts): readonly Question[] => {
  const locale = facts.languageTag;
  return facts.records.flatMap((record): Question[] => {
    if (record.kind !== CATEGORY && record.kind !== CONTENT) {
      return [];
    }
    const named =
      record.kind === CATEGORY
        ? { requiredCategoryIds: [record.resourceId] }
        : { requiredContentIds: [record.resourceId] };
    const suffix = `${record.kind}-${String(record.ordinal)}`;
    return [
      {
        class: FULL,
        cohort: ORDINARY,
        expect: { ...named, products: {}, servedGroups: [...SERVED_GROUPS], state: RESULTS },
        id: `sf.full.ordinary.${suffix}`,
        request: { locale, query: record.marker },
      },
      {
        class: SUGGESTIONS,
        cohort: ORDINARY,
        expect: { ...named, state: SUGGESTED },
        id: `sf.suggestions.ordinary.${suffix}`,
        request: { locale, query: record.marker },
      },
    ];
  });
};

const storefrontQuestions = (facts: CapacitySeedFacts): readonly Question[] => {
  const locale = facts.languageTag;
  const { codes, productId: worstId } = facts.worstCase;
  const deepId = facts.deep.product.productId;
  const products = facts.storefrontProducts;
  return [
    ...products.flatMap((product, index): Question[] => [
      {
        class: LISTING,
        cohort: ORDINARY,
        expect: { ...required(product.productId), state: RESULTS },
        id: `sf.listing.ordinary.${String(index)}`,
        request: { locale, query: product.marker },
      },
      {
        class: FULL,
        cohort: ORDINARY,
        expect: { products: required(product.productId), state: RESULTS },
        id: `sf.full.ordinary.${String(index)}`,
        request: { locale, query: product.marker },
      },
      {
        class: LISTING,
        cohort: LONG,
        expect: { ...required(product.productId), state: RESULTS },
        id: `sf.listing.long.${String(index)}`,
        request: { locale, query: product.title },
      },
      {
        class: FULL,
        cohort: LONG,
        expect: { products: required(product.productId), state: RESULTS },
        id: `sf.full.long.${String(index)}`,
        request: { locale, query: product.title },
      },
    ]),
    {
      class: LISTING,
      cohort: ORDINARY,
      expect: {
        facets: 'present',
        requiredProductIds: products.map(({ productId }) => productId),
        state: RESULTS,
        total: { exact: products.length },
      },
      id: 'sf.listing.ordinary.category-browse',
      request: { facets: true, filters: { categoryIds: [facts.rootCategoryId] }, locale, sort: 'TITLE_ASC' },
    },
    {
      class: SUGGESTIONS,
      cohort: ORDINARY,
      expect: { state: SUGGESTED },
      id: 'sf.suggestions.ordinary.prefix',
      request: { locale, query: `alfa${facts.token}` },
    },
    {
      class: SUGGESTIONS,
      cohort: LONG,
      expect: { state: SUGGESTED },
      id: 'sf.suggestions.long.title-prefix',
      request: { locale, query: products[0]?.title.slice(0, 12).trimEnd() ?? `alfa${facts.token}` },
    },
    ...(
      [
        ['sku-current', codes.currentSku],
        ['sku-historical', codes.historicalSku],
        ['gtin-current', codes.currentGtin],
        ['text', facts.token],
      ] as const
    ).map(([name, query]): Question => ({
      class: LISTING,
      cohort: VARIANTS,
      expect: { ...required(worstId), state: RESULTS },
      id: `sf.listing.variants.${name}`,
      request: { locale, query },
    })),
    ...(['SKU', 'GTIN'] as const).map((code): Question => ({
      class: FULL,
      cohort: VARIANTS,
      expect: {
        products: { firstCode: { code, variantId: facts.worstCase.variantId }, firstProductId: worstId },
        state: RESULTS,
      },
      id: `sf.full.variants.${code.toLowerCase()}-current`,
      request: { locale, query: code === 'SKU' ? codes.currentSku : codes.currentGtin },
    })),
    // Catalog keeps a renamed SKU as a historical code but drops a retired GTIN: it no longer finds the Product.
    {
      class: LISTING,
      cohort: VARIANTS,
      expect: { excludedProductIds: [worstId], state: RESULTS },
      id: 'sf.listing.variants.gtin-retired',
      request: { locale, query: codes.historicalGtin },
    },
    {
      class: FULL,
      cohort: VARIANTS,
      expect: { products: required(worstId), state: RESULTS },
      id: 'sf.full.variants.text',
      request: { locale, query: facts.token },
    },
    {
      class: SUGGESTIONS,
      cohort: VARIANTS,
      expect: { state: SUGGESTED },
      id: 'sf.suggestions.variants.sku-prefix',
      request: { locale, query: codes.currentSku.slice(0, -2) },
    },
    {
      class: SUGGESTIONS,
      cohort: VARIANTS,
      expect: { ...required(worstId), state: SUGGESTED },
      id: 'sf.suggestions.variants.sku-current',
      request: { locale, query: codes.currentSku },
    },
    {
      class: LISTING,
      cohort: DEEP,
      expect: { facets: 'present', ...required(deepId), state: RESULTS, total: { exact: 1 } },
      id: 'sf.listing.deep.root-browse',
      request: {
        facets: true,
        filters: { categoryIds: [facts.deep.categoryIds[0] ?? facts.rootCategoryId] },
        locale,
        sort: 'TITLE_DESC',
      },
    },
    {
      class: LISTING,
      cohort: DEEP,
      expect: { ...required(deepId), state: RESULTS },
      id: 'sf.listing.deep.marker',
      request: { locale, query: facts.deep.product.marker },
    },
    {
      class: FULL,
      cohort: DEEP,
      expect: { products: required(deepId), state: RESULTS },
      id: 'sf.full.deep.marker',
      request: { locale, query: facts.deep.product.marker },
    },
    {
      class: SUGGESTIONS,
      cohort: DEEP,
      expect: { state: SUGGESTED },
      id: 'sf.suggestions.deep.prefix',
      request: { locale, query: facts.deep.product.marker.slice(0, -1) },
    },
    {
      class: FULL,
      cohort: DEEP,
      expect: {
        products: {},
        requiredCategoryIds: [facts.deep.leaf.resourceId],
        servedGroups: [...SERVED_GROUPS],
        state: RESULTS,
      },
      id: 'sf.full.deep.leaf-category',
      request: { locale, query: facts.deep.leaf.marker },
    },
    ...groupQuestions(facts),
  ];
};

const staffQuestions = (facts: CapacitySeedFacts): readonly Question[] => {
  const hidden = facts.records.filter(({ moduleId }) =>
    RESTRICTED_HIDDEN_MODULES.some((hiddenModule) => moduleId === hiddenModule),
  );
  const visibleProducts = facts.records.filter(({ kind }) => kind === PRODUCT);
  const worstRef: StaffRef = {
    moduleId: 'commerce.catalog',
    resourceId: facts.worstCase.productId,
    resourceType: 'commerce.catalog.product',
  };
  return [
    ...facts.records.map((record): Question => ({
      account: OWNER,
      class: STAFF_FULL,
      cohort: ORDINARY,
      expect: { requiredRefs: [refOf(record)] },
      id: `staff.full.ordinary.${record.kind}-${String(record.ordinal)}`,
      request: { query: record.marker },
    })),
    {
      account: OWNER,
      class: STAFF_SUGGESTIONS,
      cohort: ORDINARY,
      expect: { returned: { atLeast: 1 } },
      id: 'staff.suggestions.ordinary.prefix',
      request: { query: `alfa${facts.token}` },
    },
    ...visibleProducts.map((record, index): Question => ({
      account: OWNER,
      class: STAFF_FULL,
      cohort: LONG,
      expect: { requiredRefs: [refOf(record)] },
      id: `staff.full.long.${String(index)}`,
      request: {
        query:
          facts.storefrontProducts.find(({ productId }) => productId === record.resourceId)?.title ?? record.marker,
      },
    })),
    {
      account: OWNER,
      class: STAFF_FULL,
      cohort: VARIANTS,
      expect: { requiredRefs: [worstRef] },
      id: 'staff.full.variants.text',
      request: { query: facts.token },
    },
    {
      account: OWNER,
      class: STAFF_SUGGESTIONS,
      cohort: VARIANTS,
      expect: { requiredRefs: [worstRef], returned: { atLeast: 1 } },
      id: 'staff.suggestions.variants.prefix',
      request: { query: facts.token.slice(0, -1) },
    },
    {
      account: OWNER,
      class: STAFF_FULL,
      cohort: DEEP,
      expect: { requiredRefs: [refOf(facts.deep.leaf)] },
      id: 'staff.full.deep.leaf',
      request: { query: facts.deep.leaf.marker },
    },
    {
      account: OWNER,
      class: STAFF_SUGGESTIONS,
      cohort: DEEP,
      expect: { returned: { atLeast: 1 } },
      id: 'staff.suggestions.deep.prefix',
      request: { query: facts.deep.leaf.marker.slice(0, -1) },
    },
    ...hidden.map((record): Question => ({
      account: RESTRICTED,
      class: STAFF_FULL,
      cohort: RESTRICTED_COHORT,
      expect: { forbiddenRefs: [refOf(record)] },
      id: `staff.full.restricted.hidden-${record.kind}-${String(record.ordinal)}`,
      request: { query: record.marker },
    })),
    ...visibleProducts.map((record): Question => ({
      account: RESTRICTED,
      class: STAFF_FULL,
      cohort: RESTRICTED_COHORT,
      expect: { forbiddenRefs: hidden.map(refOf), requiredRefs: [refOf(record)] },
      id: `staff.full.restricted.visible-${String(record.ordinal)}`,
      request: { query: record.marker },
    })),
    {
      account: RESTRICTED,
      class: STAFF_SUGGESTIONS,
      cohort: RESTRICTED_COHORT,
      expect: { forbiddenRefs: hidden.map(refOf), returned: { atLeast: 1 } },
      id: 'staff.suggestions.restricted.prefix',
      request: { query: `alfa${facts.token}` },
    },
  ];
};

const operatorQuestions = (facts: CapacitySeedFacts): readonly Question[] => {
  const opened = [
    facts.records.find(({ kind }) => kind === 'party'),
    facts.records.find(({ kind }) => kind === PRODUCT),
  ].filter((record) => record !== undefined);
  return [
    {
      account: OWNER,
      class: OPERATOR,
      cohort: ORDINARY,
      id: 'operator.projection-status',
      operation: { kind: 'projection-status', languageTag: facts.languageTag, storefrontAppId: facts.storefrontAppId },
    },
    {
      account: OWNER,
      class: OPERATOR,
      cohort: ORDINARY,
      id: 'operator.configuration-current',
      operation: {
        kind: 'configuration-current',
        request: {
          languageTag: facts.languageTag,
          target: { kind: 'STOREFRONT', storefrontAppId: facts.storefrontAppId },
        },
      },
    },
    {
      account: OWNER,
      class: OPERATOR,
      cohort: ORDINARY,
      id: 'operator.configuration-revisions',
      operation: { kind: 'configuration-revisions', request: { limit: 20 } },
    },
    ...opened.map((record): Question => ({
      account: OWNER,
      class: OPERATOR,
      cohort: ORDINARY,
      id: `operator.open-hit.${record.kind}`,
      operation: { kind: 'open-hit', ref: refOf(record) },
    })),
  ];
};

/**
 * The owner's worst-case gate this seeding cannot populate, named in the report instead of measured: the 4,000 codes
 * of one Product (only its ACTIVE Variant carries codes).
 */
const unmeasuredGates = (facts: CapacitySeedFacts) =>
  facts.worstCase.members * CODES_PER_VARIANT > WORST_CASE_CODES
    ? [
        {
          gate: `${String(facts.worstCase.members * CODES_PER_VARIANT)} searchable codes on one Product`,
          reason: `Catalog assigns codes only to ACTIVE Variants; the worst-case Product has ${String(facts.worstCase.members)} Variants and ${String(WORST_CASE_CODES)} searchable codes on its one ACTIVE Variant.`,
        },
      ]
    : [];

/** The manifest of one seeding; its digest covers everything a run measures, so equal digests ask equal questions. */
export const buildCapacityManifest = Effect.fn('SearchCapacity.buildManifest')(function* buildCapacityManifest(
  facts: CapacitySeedFacts,
) {
  const questions = [...storefrontQuestions(facts), ...staffQuestions(facts), ...operatorQuestions(facts)];
  const population = {
    categoryDepth: facts.deep.categoryIds.length,
    locales: [...SEED_LOCALES],
    longestTextCharacters: LONGEST_TEXT,
    maxCodesPerProduct: WORST_CASE_CODES,
    maxVariantsPerProduct: facts.worstCase.members,
    products: facts.storefrontProducts.length + 2,
    staffUnits: new Set(facts.records.map(({ moduleId, resourceType }) => `${moduleId}/${resourceType}`)).size,
    variants: facts.storefrontProducts.length + facts.worstCase.members + 1,
  };
  const staff = {
    accounts: [
      {
        email: facts.ownerEmail,
        key: OWNER,
        legalEntityId: facts.legalEntityId,
        purpose: 'owner: every unit of the tenant',
      },
      {
        email: facts.restrictedEmail,
        key: RESTRICTED,
        legalEntityId: facts.legalEntityId,
        purpose: `restricted: no read of ${RESTRICTED_HIDDEN_MODULES.join(' or ')}`,
        runAssignmentId: facts.restrictedAssignmentId,
      },
    ],
  };
  const storefront = {
    legalEntityId: facts.legalEntityId,
    storefrontAppId: facts.storefrontAppId,
    tenantId: facts.tenantId,
  };
  const unmeasured = unmeasuredGates(facts);
  const digested = yield* encodeJson({ population, questions, staff, storefront, unmeasured });
  const manifest: CapacityFixtureManifestJson = {
    fixtureId: `dev.${facts.token}`,
    kind: 'ontos.search-capacity.fixture',
    population,
    questions,
    schemaVersion: 1,
    seed: {
      digest: createHash('sha256').update(digested).digest('hex'),
      generator: 'scripts/bench/search-foundation/seed.mts',
      seed: tokenSeed(facts.token),
    },
    staff,
    storefront,
    unmeasured,
  };
  return manifest;
});
