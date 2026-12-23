import type { BusinessDefaults, FacetSelectionKey, FieldOptions } from './schema.ts';

/**
 * A business defaults version, not a software or provider version. A new Tenant starts on the
 * current one; an existing Tenant keeps its pinned version until it adopts a newer one.
 */
export const BUSINESS_DEFAULTS_VERSION = 'ontos-commerce-search-defaults-v1';

const RELEVANCE = 'RELEVANCE';

const searchableField = (
  kind: Exclude<FieldOptions['key']['kind'], 'ATTRIBUTE'>,
  weightClass: FieldOptions['weightClass'],
  typo: boolean,
  enabled = true,
): FieldOptions => ({ enabled, key: { kind }, typo, weightClass });

const builtInFacet = (
  kind: Exclude<FacetSelectionKey['kind'], 'DESCRIPTIVE_ATTRIBUTE' | 'VARIANT_AXIS'>,
  order: number,
  enabled: boolean,
): BusinessDefaults['options']['facetSelections'][number] => ({ enabled, key: { kind }, order });

/**
 * Business defaults v1. Every group is on (#1769); whether a group can answer is decided by the
 * installed capability at validation and at the request, never by rewriting a default. Semantic
 * retrieval is off, with EXPAND as the membership mode it gets once it is explicitly enabled.
 * Descriptive attributes are neither searched nor faceted until a Tenant opts them in. Category
 * and Content fields are weighted inside their own group; the Category description and Content text
 * remain off for Tenants pinned to v1. A semantic-only match ranks below every
 * other ordinary tier.
 */
export const discoveryDefaultsV1: BusinessDefaults = {
  options: {
    allowedSorts: [RELEVANCE, 'TITLE_ASC', 'TITLE_DESC'],
    autocompleteEnabled: true,
    autocompleteLimits: { categories: 2, content: 2, products: 5 },
    classWeights: { A: 1000, B: 400, C: 200, D: 100 },
    defaultSort: RELEVANCE,
    facetSelections: [
      builtInFacet('CATEGORY', 0, true),
      builtInFacet('BRAND', 1, true),
      builtInFacet('VARIANT_AXES', 2, true),
      builtInFacet('PRICE', 3, false),
      builtInFacet('AVAILABILITY', 4, false),
    ],
    fields: [
      searchableField('PRODUCT_TITLE', 'A', true),
      searchableField('BRAND_NAME', 'B', true),
      searchableField('VARIANT_AXIS_VALUE', 'B', true),
      searchableField('CATEGORY_TITLE', 'C', true),
      searchableField('PRODUCT_DESCRIPTION', 'D', false),
      searchableField('CATEGORY_DESCRIPTION', 'D', false, false),
      searchableField('CONTENT_TITLE', 'A', true),
      searchableField('CONTENT_TEXT', 'D', false, false),
    ],
    fullSearch: { categories: true, content: true, products: true },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    membershipMode: 'EXPAND',
    morphologyEnabled: true,
    priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
    semanticEnabled: false,
    synonymsEnabled: true,
    tierOrder: ['exact_title', 'direct', 'morphology', 'synonym', 'typo', 'historical_code', 'semantic_only'],
    typoBudgets: { long: 2, medium: 1 },
    typoEnabled: true,
    variantPolicy: 'STRICT_COMPATIBILITY',
    wordPrefixEnabled: true,
  },
  schemaVersion: 1,
  version: BUSINESS_DEFAULTS_VERSION,
};

/** Only Current published Content text is eligible. Catalog publishes Category labels, not descriptions. */
export const discoveryDefaultsV2: BusinessDefaults = {
  ...discoveryDefaultsV1,
  options: {
    ...discoveryDefaultsV1.options,
    fields: discoveryDefaultsV1.options.fields.map((field) =>
      field.key.kind === 'CONTENT_TEXT' ? { ...field, enabled: true } : field,
    ),
  },
  version: 'ontos-commerce-search-defaults-v2',
};
export interface DefaultsCatalog {
  readonly currentVersion: string;
  readonly documents: ReadonlyMap<string, BusinessDefaults>;
}
export const BusinessDefaultsCatalog: DefaultsCatalog = {
  currentVersion: discoveryDefaultsV2.version,
  documents: new Map([discoveryDefaultsV1, discoveryDefaultsV2].map((document) => [document.version, document])),
};
