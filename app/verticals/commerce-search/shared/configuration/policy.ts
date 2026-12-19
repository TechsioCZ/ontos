import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { GuestStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CORE_SEARCH_WEIGHT_CLASSES,
  CoreSearchTenantIdSchema,
} from '@app/core-runtime/search/structured/contracts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema, Struct } from 'effect';

const ATTRIBUTE = 'ATTRIBUTE';
const SEMANTIC_ONLY = 'semantic_only';
const STOREFRONT = 'STOREFRONT';
const STOREFRONT_LOCALE = 'STOREFRONT_LOCALE';
const TENANT = 'TENANT';
const TENANT_LOCALE = 'TENANT_LOCALE';
const canonicalLanguageTagMessage = 'Expected a canonical language tag';

const defaultsVersion = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(200),
  Schema.makeFilter((value) => value.isWellFormed() && !value.includes('\u0000')),
);
const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const classWeight = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 }));
const hasUniqueTexts = (values: readonly string[]): boolean => new Set(values).size === values.length;
const hasUniqueNumbers = (values: readonly number[]): boolean => new Set(values).size === values.length;
/**
 * One printable text per list of parts. Every part is prefixed with its length, so two different
 * lists never give the same text and the text is safe in PostgreSQL `text` and `jsonb`.
 */
const keyText = (parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join('');
/**
 * Catalog stores these identifiers as PostgreSQL `uuid` and publishes them in lowercase. Another
 * spelling of the same identifier is refused, so one definition has exactly one reference text.
 */
const canonicalUuid = Schema.makeFilter((value: string) => value === value.toLowerCase());
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed(), canonicalUuid);

/**
 * The Catalog Attribute Definition identity as Catalog publishes it on the wire: the same shape and
 * brands as the facet contract, built from the Catalog contract so that this module needs no other
 * Search file.
 */
export const AttributeDefinitionRefSchema = Schema.Struct({
  moduleId: ProductCategoryRefSchema.fields.moduleId,
  resourceId: checkedUuid.pipe(Schema.brand('CatalogAttributeDefinitionResourceId'), Schema.decodeTo(checkedUuid)),
  resourceType: Schema.Literal('commerce.catalog.attribute-definition'),
  tenantId: ProductCategoryRefSchema.fields.tenantId.check(canonicalUuid),
});
export type AttributeDefinitionRef = typeof AttributeDefinitionRefSchema.Type;
const definitionRefParts = ({ resourceId, tenantId }: AttributeDefinitionRef): readonly string[] => [
  tenantId,
  resourceId,
];

export const SearchGroupSchema = Schema.Literals(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
export type SearchGroup = typeof SearchGroupSchema.Type;

/**
 * The language tag Guest admission accepts, narrowed to its canonical spelling. The owner admits
 * the canonical tag and layers are matched to a scope by equal text, so `CS` or `cs-cz` could
 * never apply to the `cs` / `cs-CZ` scope and are refused here.
 */
export const SearchLanguageTagSchema = GuestStorefrontDiscoveryContextRequestSchema.fields.languageTag.check(
  Schema.makeFilter((value) => {
    try {
      return Intl.getCanonicalLocales(value).at(0) === value ? undefined : canonicalLanguageTagMessage;
    } catch {
      return canonicalLanguageTagMessage;
    }
  }),
);

/**
 * The address of one effective configuration. It comes from the trusted Tenant, the verified
 * Storefront and the owner-admitted actual language, never from a request field.
 */
export const ConfigurationScopeSchema = Schema.Struct({
  languageTag: SearchLanguageTagSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
  tenantId: CoreSearchTenantIdSchema,
});
export type ConfigurationScope = typeof ConfigurationScopeSchema.Type;

const FixedFieldKeySchema = Schema.Struct({
  kind: Schema.Literals([
    'PRODUCT_TITLE',
    'PRODUCT_DESCRIPTION',
    'BRAND_NAME',
    'VARIANT_AXIS_VALUE',
    'CATEGORY_TITLE',
    'CATEGORY_DESCRIPTION',
    'CONTENT_TITLE',
    'CONTENT_TEXT',
  ]),
});
const AttributeFieldKeySchema = Schema.Struct({
  definitionRef: AttributeDefinitionRefSchema,
  kind: Schema.Literal(ATTRIBUTE),
});

/**
 * A searchable public field. Fixed kinds are the fields of the Product, Category and published
 * Content documents; `ATTRIBUTE` is one opt-in descriptive Attribute Definition. A Variant Axis
 * value is its own kind: opting a descriptive attribute in never makes it an axis. A key is policy
 * vocabulary only: it grants no owner eligibility, and a field whose owner is not installed is a
 * readiness matter.
 */
export const FieldKeySchema = Schema.Union([FixedFieldKeySchema, AttributeFieldKeySchema]);
export type FieldKey = typeof FieldKeySchema.Type;

/** One text per field identity: equal for the same field, different for every other field. */
export const fieldKeyText = (key: FieldKey): string =>
  key.kind === ATTRIBUTE ? keyText([key.kind, ...definitionRefParts(key.definitionRef)]) : key.kind;

export const WeightClassSchema = Schema.Literals(CORE_SEARCH_WEIGHT_CLASSES);

/**
 * Index-time options of one field: whether it is searchable, its weight class and whether its
 * tokens enter the typo vocabulary. A change of any of them needs a new generation.
 */
export const FieldOptionsSchema = Schema.Struct({
  enabled: Schema.Boolean,
  key: FieldKeySchema,
  typo: Schema.Boolean,
  weightClass: WeightClassSchema,
});
export type FieldOptions = typeof FieldOptionsSchema.Type;
/** A field patch names the field and overrides only the provided options. */
export const FieldOptionsPatchSchema = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  key: FieldKeySchema,
  typo: Schema.optionalKey(Schema.Boolean),
  weightClass: Schema.optionalKey(WeightClassSchema),
});

const uniqueFields = Schema.makeFilter((fields: readonly { readonly key: FieldKey }[]) =>
  hasUniqueTexts(fields.map(({ key }) => fieldKeyText(key))),
);
const everyFixedField = Schema.makeFilter((fields: readonly { readonly key: FieldKey }[]) => {
  const kinds = new Set(fields.map(({ key }) => key.kind));
  return FixedFieldKeySchema.fields.kind.literals.every((kind) => kinds.has(kind));
});
/**
 * The effective fields: every fixed field exactly once, so each has its own complete options to
 * patch; a field that is not searched is present and disabled. `ATTRIBUTE` fields stay opt-in.
 */
export const FieldOptionsListSchema = Schema.Array(FieldOptionsSchema).check(uniqueFields, everyFixedField);

/** Query-time weights of the index-time weight classes; the same bounds as Core. */
export const ClassWeightsSchema = Schema.Struct({
  A: classWeight,
  B: classWeight,
  C: classWeight,
  D: classWeight,
});

/**
 * The ordinary tiers of Commerce Search: the tiers Core orders lexically, plus the semantic-only
 * match an effective EXPAND admits. The Current exact code tier is protected and is not one of them.
 */
export const SEARCH_TIERS = [...CORE_SEARCH_TIER_MECHANISMS, SEMANTIC_ONLY] as const;
export type SearchTier = (typeof SEARCH_TIERS)[number];

/**
 * Query-time order of the ordinary tiers, best first, every tier exactly once. The position of
 * `semantic_only` orders semantic-only hits; whether there are any is decided by `semanticEnabled`
 * and `membershipMode`, never by this list.
 */
export const TierOrderSchema = Schema.Array(Schema.Literals(SEARCH_TIERS)).check(
  Schema.makeFilter((tiers) => tiers.length === SEARCH_TIERS.length && hasUniqueTexts(tiers)),
);

/** Edit budgets by token length, in the bounds Core supports; zero is a value, not an absence. */
export const TypoBudgetsSchema = Schema.Struct({
  long: Schema.Literals([0, 1, 2]),
  medium: Schema.Literals([0, 1]),
});

export const MembershipModeSchema = Schema.Literals(['RANK_ONLY', 'EXPAND']);
export const VariantPolicySchema = Schema.Literals(['STRICT_COMPATIBILITY', 'BROAD_PRODUCT']);
export const PriceAvailabilityPolicySchema = Schema.Literals(['MATCHING_SELECTIONS', 'PRODUCT_LEVEL']);
export const SearchSortSchema = Schema.Literals([
  'RELEVANCE',
  'TITLE_ASC',
  'TITLE_DESC',
  'PRICE_ASC',
  'PRICE_DESC',
  'NEWEST',
  'BEST_SELLING',
  'RATING',
  'AVAILABLE_FIRST',
  'DISCOUNT',
]);
export type SearchSort = typeof SearchSortSchema.Type;

const BuiltInFacetKeySchema = Schema.Struct({
  kind: Schema.Literals(['BRAND', 'CATEGORY', 'PRICE', 'AVAILABILITY', 'VARIANT_AXES']),
});
const AttributeFacetKeySchema = Schema.Struct({
  definitionRef: AttributeDefinitionRefSchema,
  kind: Schema.Literals(['VARIANT_AXIS', 'DESCRIPTIVE_ATTRIBUTE']),
});

/**
 * One configurable facet. The built-in kinds need no Attribute Definition; `VARIANT_AXES` stands
 * for every eligible Variant Axis that has no selection of its own. A `VARIANT_AXIS` selection
 * orders or disables one axis; a `DESCRIPTIVE_ATTRIBUTE` selection opts a descriptive attribute in
 * and never makes it an axis. The same definition under the two kinds is two different selections.
 */
export const FacetSelectionKeySchema = Schema.Union([BuiltInFacetKeySchema, AttributeFacetKeySchema]);
export type FacetSelectionKey = typeof FacetSelectionKeySchema.Type;
export const facetSelectionKeyText = (key: FacetSelectionKey): string =>
  'definitionRef' in key ? keyText([key.kind, ...definitionRefParts(key.definitionRef)]) : key.kind;

/** Whether a facet is offered and its position among the facets, lowest `order` first. */
export const FacetSelectionSchema = Schema.Struct({
  enabled: Schema.Boolean,
  key: FacetSelectionKeySchema,
  order: nonNegativeInt,
});
/** A facet patch names the facet and overrides only the provided options. */
export const FacetSelectionPatchSchema = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  key: FacetSelectionKeySchema,
  order: Schema.optionalKey(nonNegativeInt),
});

const uniqueFacets = Schema.makeFilter(
  (selections: readonly { readonly key: FacetSelectionKey; readonly order?: number }[]) =>
    hasUniqueTexts(selections.map(({ key }) => facetSelectionKeyText(key))) &&
    hasUniqueNumbers(selections.flatMap(({ order }) => (order === undefined ? [] : [order]))),
);
const everyBuiltInFacet = Schema.makeFilter((selections: readonly { readonly key: FacetSelectionKey }[]) => {
  const kinds = new Set(selections.map(({ key }) => key.kind));
  return BuiltInFacetKeySchema.fields.kind.literals.every((kind) => kinds.has(kind));
});
/**
 * The effective facets: every built-in facet exactly once, each selection at its own position, so
 * the facet order is total.
 */
export const FacetSelectionsSchema = Schema.Array(FacetSelectionSchema).check(uniqueFacets, everyBuiltInFacet);

/** Full Search group order: every group exactly once, so Products always have a position. */
export const GroupOrderSchema = Schema.Array(SearchGroupSchema).check(
  Schema.makeFilter((groups) => groups.length === SearchGroupSchema.literals.length && hasUniqueTexts(groups)),
);

/** Suggestion limits per group. Zero suppresses the suggestions of that group, nothing else. */
export const GroupLimitsSchema = Schema.Struct({
  categories: nonNegativeInt,
  content: nonNegativeInt,
  products: nonNegativeInt,
});
/** Products cannot be switched off in Full Search; Categories and Content can. */
export const FullSearchGroupsSchema = Schema.Struct({
  categories: Schema.Boolean,
  content: Schema.Boolean,
  products: Schema.Literal(true),
});

const languageFields = {
  classWeights: ClassWeightsSchema,
  fields: FieldOptionsListSchema,
  morphologyEnabled: Schema.Boolean,
  synonymsEnabled: Schema.Boolean,
  tierOrder: TierOrderSchema,
  typoBudgets: TypoBudgetsSchema,
  typoEnabled: Schema.Boolean,
  wordPrefixEnabled: Schema.Boolean,
};
const optionFields = {
  ...languageFields,
  allowedSorts: Schema.Array(SearchSortSchema).check(Schema.isUnique()),
  autocompleteEnabled: Schema.Boolean,
  autocompleteLimits: GroupLimitsSchema,
  defaultSort: SearchSortSchema,
  facetSelections: FacetSelectionsSchema,
  fullSearch: FullSearchGroupsSchema,
  groupOrder: GroupOrderSchema,
  /** How semantic evidence may take part once it is enabled; it never enables it. */
  membershipMode: MembershipModeSchema,
  priceAvailabilityPolicy: PriceAvailabilityPolicySchema,
  /** Whether semantic retrieval takes part at all; `false` is the explicit lexical-only setting. */
  semanticEnabled: Schema.Boolean,
  variantPolicy: VariantPolicySchema,
};

/**
 * The effective option set: every value present and the default sort one of the allowed sorts.
 * Field options are index-time profile; class weights, tier order and every other switch are
 * query-time.
 */
export const SearchOptionsSchema = Schema.Struct(optionFields).check(
  Schema.makeFilter(({ allowedSorts, defaultSort }) => allowedSorts.includes(defaultSort)),
);
export type SearchOptions = typeof SearchOptionsSchema.Type;

const partial = Struct.map(Schema.optionalKey);
const languagePatchFields = {
  ...partial(languageFields),
  classWeights: Schema.optionalKey(ClassWeightsSchema.mapFields(partial)),
  fields: Schema.optionalKey(Schema.Array(FieldOptionsPatchSchema).check(uniqueFields)),
  typoBudgets: Schema.optionalKey(TypoBudgetsSchema.mapFields(partial)),
};

/**
 * One layer's overrides. An absent key inherits the parent value; `false` and `0` are set values.
 * Nested groups, class weights and typo budgets are patched per leaf. Fields and facet selections
 * are patched per key: an entry overrides the parent entry with the same key and every other
 * parent entry stays inherited, so an empty list overrides nothing. Sorts, group order and tier
 * order replace the parent value as a whole. Whether the merged result is a valid effective set
 * (distinct facet positions, default sort among the allowed sorts) is decided on the effective
 * options, not on one patch.
 */
export const SearchOptionsPatchSchema = Schema.Struct({
  ...partial(optionFields),
  ...languagePatchFields,
  autocompleteLimits: Schema.optionalKey(GroupLimitsSchema.mapFields(partial)),
  facetSelections: Schema.optionalKey(Schema.Array(FacetSelectionPatchSchema).check(uniqueFacets)),
  fullSearch: Schema.optionalKey(FullSearchGroupsSchema.mapFields(partial)),
});
export type SearchOptionsPatch = typeof SearchOptionsPatchSchema.Type;
/** The language-scoped subset: the only options a locale layer may override. */
export const LanguageSearchOptionsPatchSchema = Schema.Struct(languagePatchFields);

/** The configuration being edited, independent of any locale layer. */
export const TenantConfigurationTargetSchema = Schema.Struct({ kind: Schema.Literal(TENANT) });
export const StorefrontConfigurationTargetSchema = Schema.Struct({
  kind: Schema.Literal(STOREFRONT),
  storefrontAppId: StorefrontApplicationIdSchema,
});
export const ConfigurationTargetSchema = Schema.Union([
  TenantConfigurationTargetSchema,
  StorefrontConfigurationTargetSchema,
]);
export type ConfigurationTarget = typeof ConfigurationTargetSchema.Type;

/** Layers in rising precedence: TENANT < TENANT_LOCALE < STOREFRONT < STOREFRONT_LOCALE. */
export const OptionsLayerSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(TENANT), options: SearchOptionsPatchSchema }),
  Schema.Struct({
    kind: Schema.Literal(TENANT_LOCALE),
    languageTag: SearchLanguageTagSchema,
    options: LanguageSearchOptionsPatchSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal(STOREFRONT),
    options: SearchOptionsPatchSchema,
    storefrontAppId: StorefrontApplicationIdSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal(STOREFRONT_LOCALE),
    languageTag: SearchLanguageTagSchema,
    options: LanguageSearchOptionsPatchSchema,
    storefrontAppId: StorefrontApplicationIdSchema,
  }),
]);
export type OptionsLayer = typeof OptionsLayerSchema.Type;

type OptionsLayerAddress =
  | { readonly kind: typeof TENANT }
  | { readonly kind: typeof TENANT_LOCALE; readonly languageTag: string }
  | { readonly kind: typeof STOREFRONT; readonly storefrontAppId: string }
  | { readonly kind: typeof STOREFRONT_LOCALE; readonly languageTag: string; readonly storefrontAppId: string };

/** The identity of a layer inside one options section; also the `layerKey` of a value origin. */
export const optionsLayerKey = (layer: OptionsLayerAddress): string =>
  keyText([
    layer.kind,
    'storefrontAppId' in layer ? layer.storefrontAppId : '',
    'languageTag' in layer ? layer.languageTag : '',
  ]);

/** The OPTIONS section of a configuration revision: at most one layer per address. */
export const OptionsSectionSchema = Schema.Struct({
  layers: Schema.Array(OptionsLayerSchema).check(
    Schema.makeFilter((layers) => hasUniqueTexts(layers.map(optionsLayerKey))),
  ),
  schemaVersion: Schema.Literal(1),
});
export type OptionsSection = typeof OptionsSectionSchema.Type;

/** One pinned version of the OntOS business defaults: a complete option set, never a patch. */
export const BusinessDefaultsSchema = Schema.Struct({
  options: SearchOptionsSchema,
  schemaVersion: Schema.Literal(1),
  version: defaultsVersion,
});
export type BusinessDefaults = typeof BusinessDefaultsSchema.Type;
