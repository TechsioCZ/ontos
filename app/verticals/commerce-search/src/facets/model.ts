import { CatalogSearchUnitRevisionSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CoreSearchStructuredFilterSchema,
  compareCoreSearchDecimal,
  coreSearchStableDigest,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredFilter } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import {
  FacetAttributeDefinitionRefSchema,
  FacetDecimalSchema,
  FacetValueSchema,
} from '@app/commerce-search-contracts/domain/facets';
import type { FacetDecimalInvalid } from './decimal.ts';
import { toCoreDecimal } from './decimal.ts';

export const attributeKind = 'attribute';
const termsKind = 'terms';
const rangeKind = 'range';
export const axisKind = 'axis';
const measurementKind = 'measurement';
export const FACET_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

export class DiscoveryFacetInvalid extends Schema.TaggedError<DiscoveryFacetInvalid>()('DiscoveryFacetInvalid', {
  code: Schema.Literals(['invalid_facet_filter', 'invalid_facet_owner_facts']),
}) {}
const invalid = () => new DiscoveryFacetInvalid({ code: 'invalid_facet_filter' });

/** Separate the axis and descriptive roles of a Catalog Attribute Definition. */
export const DiscoveryAttributeFacetKeySchema = Schema.Struct({
  definitionRef: FacetAttributeDefinitionRefSchema,
  kind: Schema.Literals([attributeKind, axisKind]),
});
export const DiscoveryDescriptiveFacetKeySchema = Schema.Struct({
  definitionRef: FacetAttributeDefinitionRefSchema,
  kind: Schema.Literal(attributeKind),
});
export const DiscoveryFacetKeySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('category') }),
  Schema.Struct({ kind: Schema.Literal('brand') }),
  DiscoveryAttributeFacetKeySchema,
]);
export type DiscoveryFacetKey = typeof DiscoveryFacetKeySchema.Type;
type UnparsedDiscoveryFilters = typeof Schema.Unknown.Type;

const isAttributeKey = Schema.is(DiscoveryAttributeFacetKeySchema);

export const facetKeyOf = (key: DiscoveryFacetKey): string =>
  isAttributeKey(key) ? `${key.kind}.${key.definitionRef.tenantId}.${key.definitionRef.resourceId}` : key.kind;

/**
 * Each facet's entries in dictionary order, or an empty list for a facet with no entry. The
 * dictionary is walked once, on the first lookup; the groups live only as long as the lookup.
 */
export const groupFacetDictionary = <Entry extends { readonly key: DiscoveryFacetKey }>(
  dictionary: readonly Entry[],
): ((facet: string) => readonly Entry[]) => {
  let groups: Map<string, Entry[]> | undefined;
  return (facet) => {
    groups ??= Map.groupBy(dictionary, ({ key }) => facetKeyOf(key));
    return groups.get(facet) ?? [];
  };
};

const ExactUnitSchema = Schema.Struct({
  dimension: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(160),
    Schema.isTrimmed(),
    Schema.makeFilter((value) => value.isWellFormed() && !value.includes('\u0000')),
  ),
  ...CatalogSearchUnitRevisionSchema.fields,
});
/** The same quantity in another Unit, as Catalog converted it. Search never converts an amount. */
const MeasuredEquivalentSchema = Schema.Struct({ amount: FacetDecimalSchema, ...ExactUnitSchema.fields });
const MeasuredFacetValueSchema = Schema.Struct({
  amount: FacetDecimalSchema,
  ...ExactUnitSchema.fields,
  equivalents: Schema.optionalKey(Schema.Array(MeasuredEquivalentSchema).check(Schema.isMaxLength(32))),
  kind: Schema.Literal(measurementKind),
});

const [categoryValue, brandValue, controlledValue, textValue, , specialValue] = FacetValueSchema.members;
export const DiscoveryFacetValueSchema = Schema.Union([
  categoryValue,
  brandValue,
  controlledValue,
  textValue,
  MeasuredFacetValueSchema,
  specialValue,
]);
export type DiscoveryFacetValue = typeof DiscoveryFacetValueSchema.Type;
type ExactUnit = typeof ExactUnitSchema.Type;

/**
 * Values reaching this encoder have already had their amounts canonicalized by toCoreDecimal. A
 * measured value is one term in its own unit: its equivalents never make it a second bucket.
 */
export const facetTermOf = (value: DiscoveryFacetValue): string => {
  if (value.kind !== measurementKind) {
    return coreSearchStableDigest(value);
  }
  const { equivalents: _equivalents, ...term } = value;
  return coreSearchStableDigest(term);
};

export const facetUnitOf = ({ dimension, revision, unitRef }: ExactUnit): string =>
  coreSearchStableDigest({ dimension, revision, unitRef });

const valueTenant = (value: DiscoveryFacetValue): string | undefined => {
  if (value.kind === 'controlled') {
    return value.valueRef.tenantId;
  }
  if (value.kind === measurementKind) {
    return value.unitRef.tenantId;
  }
  if (value.kind === 'category') {
    return value.categoryRef.tenantId;
  }
  return value.kind === 'brand' ? value.brandRef.tenantId : undefined;
};
export const valuesFitKey = (key: DiscoveryFacetKey, values: readonly DiscoveryFacetValue[]): boolean =>
  values.every((value) =>
    isAttributeKey(key) ? value.kind !== 'category' && value.kind !== 'brand' : value.kind === key.kind,
  );

export const DiscoveryFilterSchema = Schema.Union([
  Schema.Struct({
    key: DiscoveryFacetKeySchema,
    kind: Schema.Literal(termsKind),
    values: Schema.Array(DiscoveryFacetValueSchema).check(Schema.isMaxLength(50)),
  }).check(Schema.makeFilter(({ key, values }) => valuesFitKey(key, values))),
  Schema.Struct({
    key: DiscoveryAttributeFacetKeySchema,
    kind: Schema.Literal(rangeKind),
    max: Schema.optionalKey(FacetDecimalSchema),
    min: Schema.optionalKey(FacetDecimalSchema),
    unit: ExactUnitSchema,
  }).check(
    Schema.makeFilter(
      ({ key, max, min, unit }) =>
        (max !== undefined || min !== undefined) && unit.unitRef.tenantId === key.definitionRef.tenantId,
    ),
  ),
]);
export type DiscoveryFilter = typeof DiscoveryFilterSchema.Type;
type Range = Extract<CoreSearchStructuredFilter, { readonly kind: typeof rangeKind }>;
type MutableRange = { -readonly [Key in keyof Range]: Range[Key] };
interface Terms {
  readonly facet: string;
  readonly kind: typeof termsKind;
  readonly values: readonly string[];
}
const compileFilter = Effect.fn('CommerceSearch.compileFacetFilter')(function* compileFilter(
  filter: DiscoveryFilter,
): Effect.fn.Return<Range | Terms, DiscoveryFacetInvalid | FacetDecimalInvalid> {
  const facet = facetKeyOf(filter.key);
  if (filter.kind === termsKind) {
    const values = yield* Effect.forEach(
      filter.values,
      (value) =>
        value.kind === measurementKind
          ? toCoreDecimal(value.amount).pipe(Effect.map((amount) => facetTermOf({ ...value, amount })))
          : Effect.succeed(facetTermOf(value)),
      { concurrency: 1 },
    );
    return { facet, kind: termsKind, values };
  }
  const range: MutableRange = { facet, kind: rangeKind, unit: facetUnitOf(filter.unit) };
  if (filter.min !== undefined) {
    range.min = { inclusive: true, value: yield* toCoreDecimal(filter.min) };
  }
  if (filter.max !== undefined) {
    range.max = { inclusive: true, value: yield* toCoreDecimal(filter.max) };
  }
  if (
    range.min !== undefined &&
    range.max !== undefined &&
    compareCoreSearchDecimal(range.min.value, range.max.value) > 0
  ) {
    return yield* invalid();
  }
  return range;
});
type CompiledFilter = Effect.Success<ReturnType<typeof compileFilter>>;
const mergeFilters = (filters: readonly CompiledFilter[]): readonly CompiledFilter[] | undefined => {
  const terms = new Map<string, Set<string>>();
  const rangeFacets = new Set<string>();
  const ranges = new Map<string, Range>();
  for (const filter of filters) {
    if (filter.kind === termsKind) {
      if (filter.values.length === 0) {
        continue;
      }
      terms.set(filter.facet, new Set([...(terms.get(filter.facet) ?? []), ...filter.values]));
    } else {
      const target = `${filter.facet}/${filter.unit}`;
      if (ranges.has(target)) {
        return undefined;
      }
      ranges.set(target, filter);
      rangeFacets.add(filter.facet);
    }
  }
  return [...terms.keys()].some((facet) => rangeFacets.has(facet))
    ? undefined
    : [
        ...ranges.values(),
        ...Array.from(terms, ([facet, values]): Terms => ({ facet, kind: termsKind, values: [...values] })),
      ];
};

/** Empty selections impose no restriction; repeated term selections merge as OR, never AND. */
/** Built once: a schema made per request is compiled again for every request. */
const decodeFilterInput = Schema.decodeUnknownEffect(Schema.Array(DiscoveryFilterSchema), FACET_PARSE_OPTIONS);
const decodeCompiledFilters = Schema.decodeUnknownEffect(
  Schema.Array(CoreSearchStructuredFilterSchema).check(Schema.isMaxLength(20)),
  FACET_PARSE_OPTIONS,
);

export const compileDiscoveryFilters = Effect.fn('CommerceSearch.compileDiscoveryFilters')(
  function* compileDiscoveryFilters(input: UnparsedDiscoveryFilters) {
    if (!Array.isArray(input) || input.length > 22) {
      return yield* invalid();
    }
    const filters = yield* decodeFilterInput(input).pipe(Effect.catchTag('SchemaError', invalid));
    const tenants = filters.flatMap((filter) => [
      ...(isAttributeKey(filter.key) ? [filter.key.definitionRef.tenantId] : []),
      ...(filter.kind === termsKind
        ? filter.values.flatMap((value) => valueTenant(value) ?? [])
        : [filter.unit.unitRef.tenantId]),
    ]);
    if (new Set(tenants).size > 1) {
      return yield* invalid();
    }
    const compiled = yield* Effect.forEach(filters, compileFilter, { concurrency: 1 });
    const merged = mergeFilters(compiled);
    if (merged === undefined) {
      return yield* invalid();
    }
    return yield* decodeCompiledFilters(merged).pipe(Effect.catchTag('SchemaError', invalid));
  },
);
