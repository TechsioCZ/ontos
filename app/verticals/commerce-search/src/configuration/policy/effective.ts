import { PUBLIC_CATEGORY_SEARCH_LIMIT } from '@app/catalog-selection-contracts/public-category-search-routine';
import { PUBLISHED_CONTENT_SEARCH_LIMIT } from '@app/content-contracts/published-content-search-routine';
import { Effect, Match, Schema } from 'effect';

import type { CapabilityRequirement } from '../../capabilities/validation.ts';
import {
  BusinessDefaultsSchema,
  ConfigurationScopeSchema,
  FacetSelectionKeySchema,
  FacetSelectionSchema,
  FieldKeySchema,
  FieldOptionsListSchema,
  OptionsSectionSchema,
  SearchOptionsSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from './schema.ts';
import type {
  ConfigurationScope,
  FacetSelectionKey,
  FacetSelectionPatchSchema,
  FieldKey,
  FieldOptionsPatchSchema,
  OptionsLayer,
  SearchOptions,
  SearchOptionsPatch,
  SearchGroup,
} from './schema.ts';

const ONTOS_DEFAULTS = 'ONTOS_DEFAULTS';
const TENANT = 'TENANT';
const TENANT_LOCALE = 'TENANT_LOCALE';
const STOREFRONT = 'STOREFRONT';
const STOREFRONT_LOCALE = 'STOREFRONT_LOCALE';
const FIELDS = 'fields';
const FACETS = 'facetSelections';
const FULL_SEARCH = 'fullSearch';
const AUTOCOMPLETE_LIMITS = 'autocompleteLimits';
const CLASS_WEIGHTS = 'classWeights';
const TYPO_BUDGETS = 'typoBudgets';
const CATEGORIES = 'categories';
const CONTENT = 'content';
const ALLOWED_SORTS = 'allowedSorts';
const ENABLED = 'enabled';
const INVALID_EFFECTIVE_OPTIONS = 'INVALID_EFFECTIVE_OPTIONS';
const strict = { onExcessProperty: 'error' } as const;

const LayerKeySchema = Schema.NonEmptyString.pipe(Schema.brand('ConfigurationLayerKey'));
const RevisionIdSchema = Schema.NonEmptyString.pipe(Schema.brand('ConfigurationRevisionId'));

export const ValueOriginSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(ONTOS_DEFAULTS), version: Schema.NonEmptyString }),
  Schema.Struct({
    kind: Schema.Literals([TENANT, TENANT_LOCALE, STOREFRONT, STOREFRONT_LOCALE]),
    layerKey: LayerKeySchema,
    revisionId: RevisionIdSchema,
  }),
]);
export type ValueOrigin = typeof ValueOriginSchema.Type;

export class EffectivePolicyInvalid extends Schema.TaggedError<EffectivePolicyInvalid>()('EffectivePolicyInvalid', {
  cause: Schema.optionalKey(Schema.Unknown),
  reason: Schema.Literals(['INVALID_INPUT', INVALID_EFFECTIVE_OPTIONS, 'FOREIGN_DEFINITION']),
}) {}

export const ResolveEffectivePolicyInputSchema = Schema.Struct({
  businessDefaults: BusinessDefaultsSchema,
  revisionId: RevisionIdSchema,
  scope: ConfigurationScopeSchema,
  section: OptionsSectionSchema,
});
export type ResolveEffectivePolicyInput = typeof ResolveEffectivePolicyInputSchema.Encoded;
export interface EffectivePolicy {
  readonly businessDefaultsVersion: string;
  readonly options: SearchOptions;
  /** Dot-separated option paths; keyed lists use fieldKeyText / facetSelectionKeyText, never array offsets. */
  readonly provenance: ReadonlyMap<string, ValueOrigin>;
  readonly revisionId: typeof RevisionIdSchema.Type;
  readonly scope: ConfigurationScope;
}

const precedence = { [STOREFRONT]: 2, [STOREFRONT_LOCALE]: 3, [TENANT]: 0, [TENANT_LOCALE]: 1 } as const;
const layerApplies = (layer: OptionsLayer, scope: ConfigurationScope): boolean =>
  (!('storefrontAppId' in layer) || layer.storefrontAppId === scope.storefrontAppId) &&
  (!('languageTag' in layer) || layer.languageTag === scope.languageTag);

/** Only the declared nested option sets merge per leaf; ordinary arrays replace as a whole. */
const optionPaths = (patch: SearchOptionsPatch): readonly string[] => {
  const { autocompleteLimits, classWeights, facetSelections, fields, fullSearch, typoBudgets, ...ordinary } = patch;
  return [
    ...Object.keys(ordinary),
    ...Object.keys(autocompleteLimits ?? {}).map((key) => `${AUTOCOMPLETE_LIMITS}.${key}`),
    ...Object.keys(classWeights ?? {}).map((key) => `${CLASS_WEIGHTS}.${key}`),
    ...Object.keys(fullSearch ?? {}).map((key) => `${FULL_SEARCH}.${key}`),
    ...Object.keys(typoBudgets ?? {}).map((key) => `${TYPO_BUDGETS}.${key}`),
    ...(fields ?? []).flatMap(({ key, ...leaves }) =>
      Object.keys(leaves).map((leaf) => `${FIELDS}.${fieldKeyText(key)}.${leaf}`),
    ),
    ...(facetSelections ?? []).flatMap(({ key, ...leaves }) =>
      Object.keys(leaves).map((leaf) => `${FACETS}.${facetSelectionKeyText(key)}.${leaf}`),
    ),
  ];
};
const recordOrigins = (patch: SearchOptionsPatch, origin: ValueOrigin, provenance: Map<string, ValueOrigin>): void => {
  for (const path of optionPaths(patch)) {
    provenance.set(path, origin);
  }
};
const mergeFields = (base: SearchOptions['fields'], patch: SearchOptionsPatch['fields']) => {
  const merged = new Map<string, typeof FieldOptionsPatchSchema.Type>(
    base.map((entry) => [fieldKeyText(entry.key), entry]),
  );
  for (const entry of patch ?? []) {
    const key = fieldKeyText(entry.key);
    merged.set(key, { ...merged.get(key), ...entry });
  }
  return [...merged.values()];
};
const mergeFacets = (base: SearchOptions['facetSelections'], patch: SearchOptionsPatch['facetSelections']) => {
  const merged = new Map<string, typeof FacetSelectionPatchSchema.Type>(
    base.map((entry) => [facetSelectionKeyText(entry.key), entry]),
  );
  for (const entry of patch ?? []) {
    const key = facetSelectionKeyText(entry.key);
    merged.set(key, { ...merged.get(key), ...entry });
  }
  return [...merged.values()];
};
const completeSelections = Schema.Struct({
  facetSelections: Schema.Array(FacetSelectionSchema),
  fields: FieldOptionsListSchema,
});
const mergeLayer = Effect.fn('CommerceSearch.mergePolicyLayer')(function* mergeLayer(
  parent: SearchOptions,
  layer: OptionsLayer,
  revisionId: typeof RevisionIdSchema.Type,
  provenance: Map<string, ValueOrigin>,
) {
  const patch = layer.options;
  // New identities need complete options at first introduction. Check facet position uniqueness only after all layers.
  const selections = yield* Schema.decodeUnknownEffect(
    completeSelections,
    strict,
  )({
    facetSelections: mergeFacets(parent.facetSelections, 'facetSelections' in patch ? patch.facetSelections : []),
    fields: mergeFields(parent.fields, patch.fields),
  }).pipe(Effect.mapError((cause) => new EffectivePolicyInvalid({ cause, reason: INVALID_EFFECTIVE_OPTIONS })));
  recordOrigins(
    patch,
    { kind: layer.kind, layerKey: LayerKeySchema.make(optionsLayerKey(layer)), revisionId },
    provenance,
  );
  return {
    ...parent,
    ...patch,
    ...selections,
    autocompleteLimits: {
      ...parent.autocompleteLimits,
      ...('autocompleteLimits' in patch ? patch.autocompleteLimits : undefined),
    },
    classWeights: { ...parent.classWeights, ...patch.classWeights },
    fullSearch: { ...parent.fullSearch, ...('fullSearch' in patch ? patch.fullSearch : undefined) },
    typoBudgets: { ...parent.typoBudgets, ...patch.typoBudgets },
  } satisfies SearchOptions;
});

/** Pinned defaults and matching sparse layers only. Capability readiness never changes a value. */
export const resolveEffectivePolicy = Effect.fn('CommerceSearch.resolveEffectivePolicy')(
  function* resolveEffectivePolicy(input: ResolveEffectivePolicyInput) {
    const { businessDefaults, revisionId, scope, section } = yield* Schema.decodeUnknownEffect(
      ResolveEffectivePolicyInputSchema,
      strict,
    )(input).pipe(Effect.mapError((cause) => new EffectivePolicyInvalid({ cause, reason: 'INVALID_INPUT' })));
    const provenance = new Map<string, ValueOrigin>();
    recordOrigins(businessDefaults.options, { kind: ONTOS_DEFAULTS, version: businessDefaults.version }, provenance);
    const layers = section.layers
      .filter((layer) => layerApplies(layer, scope))
      .toSorted((left, right) => precedence[left.kind] - precedence[right.kind]);
    const merged = yield* Effect.reduce(
      layers,
      () => businessDefaults.options,
      (parent, layer) => mergeLayer(parent, layer, revisionId, provenance),
    );
    const options = yield* Schema.decodeUnknownEffect(
      SearchOptionsSchema,
      strict,
    )(merged).pipe(
      Effect.mapError((cause) => new EffectivePolicyInvalid({ cause, reason: INVALID_EFFECTIVE_OPTIONS })),
    );
    const keys = [...options.fields.map(({ key }) => key), ...options.facetSelections.map(({ key }) => key)];
    if (keys.some((key) => 'definitionRef' in key && key.definitionRef.tenantId !== scope.tenantId)) {
      return yield* new EffectivePolicyInvalid({ reason: 'FOREIGN_DEFINITION' });
    }
    return {
      businessDefaultsVersion: businessDefaults.version,
      options,
      provenance,
      revisionId,
      scope,
    } satisfies EffectivePolicy;
  },
);

const catalogSource = 'catalog.search-source';
const categoryPublic = 'catalog.category-public';
const contentPublication = 'content.publication';
const listingPrice = 'pricing.listing-price';
const listingAvailability = 'availability.listing-availability';
const requirement = (
  capability: CapabilityRequirement['capability'],
  ...path: [string, ...string[]]
): CapabilityRequirement => ({ capability, path });
const PRODUCTS_GROUP = 'PRODUCTS';
const CATEGORIES_GROUP = 'CATEGORIES';
const CONTENT_GROUP = 'CONTENT';

/** Group profiles share short role names, but never mix Category/Content-only fields into Products. */
const fieldGroups = {
  BRAND_NAME: [PRODUCTS_GROUP],
  CATEGORY_DESCRIPTION: [CATEGORIES_GROUP],
  CATEGORY_TITLE: [PRODUCTS_GROUP, CATEGORIES_GROUP],
  CONTENT_TEXT: [CONTENT_GROUP],
  CONTENT_TITLE: [CONTENT_GROUP],
  PRODUCT_DESCRIPTION: [PRODUCTS_GROUP],
  PRODUCT_TITLE: [PRODUCTS_GROUP],
  VARIANT_AXIS_VALUE: [PRODUCTS_GROUP],
} satisfies Record<Exclude<FieldKey['kind'], 'ATTRIBUTE'>, readonly SearchGroup[]>;
export const discoveryFieldAppliesToGroup = (key: FieldKey, group: SearchGroup): boolean =>
  key.kind === 'ATTRIBUTE' ? group === PRODUCTS_GROUP : fieldGroups[key.kind].some((candidate) => candidate === group);

const fieldCapabilities = {
  [CATEGORIES_GROUP]: categoryPublic,
  [CONTENT_GROUP]: contentPublication,
  [PRODUCTS_GROUP]: catalogSource,
} as const;

const optionPathSchema = Schema.NonEmptyArray(Schema.String);
const CatalogUseRequirementSchema = Schema.Union([
  Schema.Struct({ key: FieldKeySchema, path: optionPathSchema, use: Schema.Literal('MATCH') }),
  Schema.Struct({ key: FacetSelectionKeySchema, path: optionPathSchema, use: Schema.Literal('FACET') }),
]);
export type CatalogUseRequirement = typeof CatalogUseRequirementSchema.Type;

const availableFirst = 'AVAILABLE_FIRST';
const unsupportedSorts = Schema.Literals(['NEWEST', 'BEST_SELLING', 'RATING', 'DISCOUNT', availableFirst]);
const UnsupportedSortProblemSchema = Schema.Struct({
  code: Schema.Literal('UNSUPPORTED_SORT'),
  path: Schema.Tuple([Schema.Literal(ALLOWED_SORTS), unsupportedSorts]),
});
export type UnsupportedSortProblem = typeof UnsupportedSortProblemSchema.Type;

/**
 * Texts no group owner hands over: Catalog's public Category read carries the label only. Content's published page read
 * carries the title and its public text (the summary and description of the published revision).
 */
const unsupportedFields = Schema.Literals(['CATEGORY_DESCRIPTION']);
const UnsupportedFieldProblemSchema = Schema.Struct({
  code: Schema.Literal('UNSUPPORTED_FIELD'),
  path: Schema.Tuple([Schema.Literal(FIELDS), unsupportedFields, Schema.Literal(ENABLED)]),
});
export type UnsupportedFieldProblem = typeof UnsupportedFieldProblemSchema.Type;

/**
 * The most suggestions one group answers: the Product page bound of the Product query and the read limit of the
 * Category and Content owners. Their sum is the supported total; 24/24/24 is the verified maximum combination.
 */
export const SUGGESTION_LIMIT_MAXIMA = {
  [CATEGORIES]: PUBLIC_CATEGORY_SEARCH_LIMIT,
  [CONTENT]: PUBLISHED_CONTENT_SEARCH_LIMIT,
  products: 24,
} as const;
const suggestionGroups = Schema.Literals([CATEGORIES, CONTENT, 'products']);
const UnsupportedLimitProblemSchema = Schema.Struct({
  code: Schema.Literal('UNSUPPORTED_LIMIT'),
  path: Schema.Tuple([Schema.Literal(AUTOCOMPLETE_LIMITS), suggestionGroups]),
});
export type UnsupportedLimitProblem = typeof UnsupportedLimitProblemSchema.Type;

/**
 * A Category or Content group in use with no enabled field its owner hands over could only ever answer empty. A
 * Category matches its label; a Content page its title or its public text, so a page with the title off and the text
 * on still matches.
 */
const groupFields = {
  [CATEGORIES]: ['CATEGORY_TITLE'],
  [CONTENT]: ['CONTENT_TITLE', 'CONTENT_TEXT'],
} as const satisfies Record<typeof CATEGORIES | typeof CONTENT, readonly FieldKey['kind'][]>;
const UnmatchableGroupProblemSchema = Schema.Struct({
  code: Schema.Literal('UNMATCHABLE_GROUP'),
  path: Schema.Tuple([Schema.Literals([FULL_SEARCH, AUTOCOMPLETE_LIMITS]), Schema.Literals([CATEGORIES, CONTENT])]),
});
export type UnmatchableGroupProblem = typeof UnmatchableGroupProblemSchema.Type;

const facetCapability = (key: FacetSelectionKey): CapabilityRequirement['capability'] =>
  Match.value(key).pipe(
    Match.discriminators('kind')({
      AVAILABILITY: (): CapabilityRequirement['capability'] => listingAvailability,
      BRAND: (): CapabilityRequirement['capability'] => catalogSource,
      CATEGORY: (): CapabilityRequirement['capability'] => catalogSource,
      DESCRIPTIVE_ATTRIBUTE: (): CapabilityRequirement['capability'] => catalogSource,
      PRICE: (): CapabilityRequirement['capability'] => listingPrice,
      VARIANT_AXES: (): CapabilityRequirement['capability'] => catalogSource,
      VARIANT_AXIS: (): CapabilityRequirement['capability'] => catalogSource,
    }),
    Match.exhaustive,
  );
const collectSortRequirements = (
  allowedSorts: SearchOptions['allowedSorts'],
  requirements: CapabilityRequirement[],
): readonly UnsupportedSortProblem[] => {
  const problems: UnsupportedSortProblem[] = [];
  const isUnsupportedSort = Schema.is(unsupportedSorts);
  for (const sort of allowedSorts) {
    if (isUnsupportedSort(sort)) {
      problems.push({ code: 'UNSUPPORTED_SORT', path: [ALLOWED_SORTS, sort] });
    }
    if (sort === 'PRICE_ASC' || sort === 'PRICE_DESC') {
      requirements.push(requirement(listingPrice, ALLOWED_SORTS, sort));
    } else if (sort === availableFirst) {
      requirements.push(requirement(listingAvailability, ALLOWED_SORTS, sort));
    }
  }
  return problems;
};

/** Requirements of the enabled fields of the active groups; a field no group owner matches is refused instead. */
const collectFieldRequirements = (
  fields: SearchOptions['fields'],
  activeGroups: readonly SearchGroup[],
  requirements: CapabilityRequirement[],
  catalogUses: CatalogUseRequirement[],
): readonly UnsupportedFieldProblem[] => {
  const fieldProblems: UnsupportedFieldProblem[] = [];
  const isUnsupportedField = Schema.is(unsupportedFields);
  for (const { enabled, key } of fields) {
    const groups = activeGroups.filter((group) => discoveryFieldAppliesToGroup(key, group));
    if (enabled && groups.length > 0 && isUnsupportedField(key.kind)) {
      fieldProblems.push({ code: 'UNSUPPORTED_FIELD', path: [FIELDS, key.kind, ENABLED] });
    } else if (enabled) {
      const path = [FIELDS, fieldKeyText(key), ENABLED] as const;
      for (const group of groups) {
        requirements.push(requirement(fieldCapabilities[group], ...path));
      }
      if (groups.some((group) => group !== CONTENT_GROUP)) {
        catalogUses.push({ key, path, use: 'MATCH' });
      }
    }
  }
  return fieldProblems;
};

const collectRequirements = ({ options, scope }: EffectivePolicy) => {
  const catalogUses: CatalogUseRequirement[] = [];
  const activeGroups: SearchGroup[] = [PRODUCTS_GROUP];
  const requirements: CapabilityRequirement[] = [requirement(catalogSource, FULL_SEARCH, 'products')];
  const groupProblems: (UnsupportedLimitProblem | UnmatchableGroupProblem)[] = [];
  for (const group of suggestionGroups.literals) {
    if (options.autocompleteLimits[group] > SUGGESTION_LIMIT_MAXIMA[group]) {
      groupProblems.push({ code: 'UNSUPPORTED_LIMIT', path: [AUTOCOMPLETE_LIMITS, group] });
    }
  }
  for (const group of [CATEGORIES, CONTENT] as const) {
    const [search, suggestions] = [
      options.fullSearch[group],
      options.autocompleteEnabled && options.autocompleteLimits[group] > 0,
    ];
    const [searchGroup, capability] =
      group === CATEGORIES
        ? ([CATEGORIES_GROUP, categoryPublic] as const)
        : ([CONTENT_GROUP, contentPublication] as const);
    const matchable = options.fields.some(
      ({ enabled, key }) => enabled && groupFields[group].some((kind) => kind === key.kind),
    );
    if (search || suggestions) {
      activeGroups.push(searchGroup);
    }
    if (search) {
      requirements.push(requirement(capability, FULL_SEARCH, group));
      if (!matchable) {
        groupProblems.push({ code: 'UNMATCHABLE_GROUP', path: [FULL_SEARCH, group] });
      }
    }
    if (suggestions) {
      requirements.push(requirement(capability, AUTOCOMPLETE_LIMITS, group));
      if (!matchable) {
        groupProblems.push({ code: 'UNMATCHABLE_GROUP', path: [AUTOCOMPLETE_LIMITS, group] });
      }
    }
  }
  const fieldProblems = collectFieldRequirements(options.fields, activeGroups, requirements, catalogUses);
  for (const { enabled, key } of options.facetSelections) {
    if (enabled) {
      const capability = facetCapability(key);
      const path = [FACETS, facetSelectionKeyText(key), ENABLED] as const;
      requirements.push(requirement(capability, ...path));
      if (capability === catalogSource) {
        catalogUses.push({ key, path, use: 'FACET' });
      }
    }
  }
  if (options.priceAvailabilityPolicy === 'MATCHING_SELECTIONS') {
    requirements.push(requirement(listingPrice, 'priceAvailabilityPolicy'));
  }
  const problems = [...fieldProblems, ...collectSortRequirements(options.allowedSorts, requirements)];
  if (options.morphologyEnabled && scope.languageTag.split('-')[0] === 'cs') {
    requirements.push(requirement('morphology.cs', 'morphologyEnabled'));
  }
  if (options.semanticEnabled) {
    requirements.push(requirement('semantic.text-embedding', 'semanticEnabled'));
    if (options.membershipMode === 'RANK_ONLY') {
      requirements.push(requirement('semantic.rerank', 'membershipMode'));
    }
  }
  return { activationProblems: groupProblems, catalogUses, problems, requirements };
};

/**
 * Installation, owner authorization and unsupported options are independent readiness checks. `activationProblems` are
 * shapes a revision may no longer go live with; a revision already active with one keeps serving as it did.
 */
export const effectiveCapabilityRequirements = Effect.fn('CommerceSearch.effectiveCapabilityRequirements')(
  (policy: EffectivePolicy) => Effect.sync(() => collectRequirements(policy)),
);
