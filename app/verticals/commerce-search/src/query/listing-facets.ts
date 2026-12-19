import {
  CORE_SEARCH_MAX_COUNT_TARGETS,
  CORE_SEARCH_MAX_TERM_BUCKETS,
  CoreSearchDecimalSchema,
  canonicalCoreSearchDecimal,
  compareCoreSearchText,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredStoreService } from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Schema } from 'effect';

import { facetValueKey } from '@app/commerce-search-contracts/domain/facets';
import type { StorefrontListingRequest } from '@app/commerce-search-contracts/domain/storefront-search';
import type { EffectivePolicy } from '../configuration/policy/effective.ts';
import { facetMappingBinding } from '../facets/evidence.ts';
import {
  DiscoveryFacetValueSchema,
  FACET_PARSE_OPTIONS,
  attributeKind,
  axisKind,
  facetTermOf,
  facetUnitOf,
  valuesFitKey,
} from '../facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue, DiscoveryFilter } from '../facets/model.ts';
import { facetOptionsOf } from '../projection/lane-build/descriptor.ts';
import { countFacetKey, facetSelection, inTenant, selectionKey, unavailableCounts } from './core-query.ts';
import type { DiscoveryListingTerms } from './core-query.ts';
import { invalidCoreQuery, unavailableCoreQuery } from './order.ts';

type Dictionary = Effect.Success<ReturnType<CoreSearchStructuredStoreService['readFacetDictionary']>>;
export type ReadLaneFacets = (binding: string) => Effect.Effect<Dictionary, ReturnType<typeof unavailableCoreQuery>>;
type Policy = Pick<EffectivePolicy, 'options' | 'scope'>;
type Measurement = Extract<DiscoveryFacetValue, { readonly kind: 'measurement' }>;
type ExactUnit = Pick<Measurement, 'dimension' | 'revision' | 'unitRef'>;
type AttributeDefinitionRef = Extract<DiscoveryFacetKey, { readonly definitionRef: unknown }>['definitionRef'];
interface LaneFacet {
  /** Units a range may be asked in because Catalog converted listed values into them; the stored-Unit range count lifts a range asked in an equivalent Unit. */
  readonly equivalentUnits: Map<string, ExactUnit>;
  readonly key: DiscoveryFacetKey;
  /** Per measured value, every Unit it is indexed in: its own and Catalog's exact equivalents. */
  readonly measured: Map<string, ReadonlySet<string>>;
  readonly order: number;
  readonly units: Map<string, Measurement>;
  readonly values: Map<string, DiscoveryFacetValue>;
}
const decodeValue = Schema.decodeUnknownOption(Schema.fromJsonString(DiscoveryFacetValueSchema), FACET_PARSE_OPTIONS);
const isDecimal = Schema.is(CoreSearchDecimalSchema);

/** One exact identity per equivalent Unit, inside the Tenant; anything else spoils the dictionary. */
const indexEquivalents = (target: LaneFacet, value: Measurement, tenantId: string): boolean =>
  (value.equivalents ?? []).every((equivalent) => {
    const known = target.equivalentUnits.get(equivalent.unitRef.resourceId);
    if (
      equivalent.unitRef.tenantId !== tenantId ||
      (known !== undefined && facetUnitOf(known) !== facetUnitOf(equivalent))
    ) {
      return false;
    }
    target.equivalentUnits.set(equivalent.unitRef.resourceId, equivalent);
    return true;
  });

const indexedUnits = ({ equivalents = [], unitRef }: Measurement): ReadonlySet<string> =>
  new Set([unitRef, ...equivalents.map((equivalent) => equivalent.unitRef)].map(({ resourceId }) => resourceId));

/**
 * The exact Unit a range may be asked in: a listed Unit or a Catalog equivalent, and only when
 * every listed value is indexed in it. A value Catalog could not convert exactly would otherwise
 * drop out of the result and its counts unnoticed.
 */
const rangeUnit = (target: LaneFacet, unitId: string): ExactUnit | undefined =>
  [...target.measured.values()].every((indexed) => indexed.has(unitId))
    ? (target.units.get(unitId) ?? target.equivalentUnits.get(unitId))
    : undefined;

/** Never take a role, a value or a measurement revision from request text. Authenticate the owner payload
 * against the indexed term and the active policy, including explicit overrides of the axes wildcard. */
const indexDictionary = (
  entries: Dictionary['entries'],
  { options, scope }: Policy,
): ReadonlyMap<string, LaneFacet> | undefined => {
  if (entries === null) {
    return undefined;
  }
  const facets = new Map<string, LaneFacet>();
  for (const { facet, payload, term } of entries) {
    let target = facets.get(facet);
    if (target === undefined) {
      const key = countFacetKey(facet, scope.tenantId);
      if (key === undefined) {
        return undefined;
      }
      const selection = facetSelection(options.facetSelections, selectionKey(key));
      if (selection?.enabled !== true) {
        return undefined;
      }
      target = {
        equivalentUnits: new Map(),
        key,
        measured: new Map(),
        order: selection.order,
        units: new Map(),
        values: new Map(),
      };
      facets.set(facet, target);
    }
    const value = Option.getOrUndefined(decodeValue(payload));
    if (
      value === undefined ||
      !valuesFitKey(target.key, [value]) ||
      !inTenant(value, scope.tenantId) ||
      facetTermOf(value) !== term
    ) {
      return undefined;
    }
    if (value.kind === 'measurement') {
      const prior = target.units.get(value.unitRef.resourceId);
      if (
        !isDecimal(value.amount) ||
        canonicalCoreSearchDecimal(value.amount) !== value.amount ||
        (prior !== undefined && facetUnitOf(prior) !== facetUnitOf(value))
      ) {
        return undefined;
      }
      target.units.set(value.unitRef.resourceId, value);
      if (!indexEquivalents(target, value, scope.tenantId)) {
        return undefined;
      }
      target.measured.set(facetValueKey(value), indexedUnits(value));
    }
    target.values.set(facetValueKey(value), value);
  }
  return facets;
};

type AttributeSelection = NonNullable<NonNullable<StorefrontListingRequest['filters']>['attributes']>[number];
type SelectedValue = NonNullable<AttributeSelection['values']>[number];

/**
 * The role a storefront offers a definition in when no released Product carries any of its FACET values. Neither role
 * can match then, so the answer is the same complete empty page in either; the descriptive role is taken first.
 * Undefined when the storefront offers the definition in no role: an invalid filter.
 */
const offeredKey = (definitionRef: AttributeDefinitionRef, { facetSelections }: Policy['options']) =>
  ([attributeKind, axisKind] as const)
    .map((kind): DiscoveryFacetKey => ({ definitionRef, kind }))
    .find((key) => facetSelection(facetSelections, selectionKey(key))?.enabled === true);

/**
 * One selected value as Core is asked for it: the released value the dictionary holds, else the value itself, which no
 * released Product carries and Core therefore matches on none. A measured term is an amount in one exact Unit, and only
 * a released value names that Unit's identity: without one it stays unavailable.
 */
const selectedValue = (
  value: SelectedValue,
  target: LaneFacet | undefined,
  tenantId: string,
): Effect.Effect<
  DiscoveryFacetValue,
  ReturnType<typeof invalidCoreQuery> | ReturnType<typeof unavailableCoreQuery>
> => {
  if (value.kind === 'category' || value.kind === 'brand') {
    return Effect.fail(invalidCoreQuery());
  }
  const known = target?.values.get(facetValueKey(value));
  if (known !== undefined) {
    return Effect.succeed(known);
  }
  if (value.kind !== 'measurement') {
    return inTenant(value, tenantId) ? Effect.succeed(value) : Effect.fail(invalidCoreQuery());
  }
  if (value.unitRef.tenantId !== tenantId) {
    return Effect.fail(invalidCoreQuery());
  }
  const unit = target?.units.get(value.unitRef.resourceId) ?? target?.equivalentUnits.get(value.unitRef.resourceId);
  if (unit === undefined) {
    return Effect.fail(unavailableCoreQuery());
  }
  const { dimension, revision, unitRef } = unit;
  return Effect.succeed({ amount: value.amount, dimension, kind: 'measurement', revision, unitRef });
};

/**
 * One attribute selection, with the rule of a Brand or Category: what the dictionary does not hold no released Product
 * carries. The role comes from the dictionary or the offered facets, never from the request. Released Products that
 * carry the definition in both roles leave the public key ambiguous (unavailable), and a range needs a released
 * measured value naming its exact Unit, indexed in it for every released value (0f9403b3d8).
 */
const attributeFilter = Effect.fnUntraced(function* attributeFilter(
  { definitionRef, range, values }: AttributeSelection,
  facets: ReadonlyMap<string, LaneFacet>,
  { options, scope: { tenantId } }: Policy,
) {
  if (definitionRef.tenantId !== tenantId) {
    return yield* invalidCoreQuery();
  }
  const [target, other] = [...facets.values()].filter(
    ({ key }) => 'definitionRef' in key && key.definitionRef.resourceId === definitionRef.resourceId,
  );
  if (other !== undefined) {
    return yield* unavailableCoreQuery();
  }
  const key = target?.key ?? offeredKey(definitionRef, options);
  if (key === undefined || !('definitionRef' in key)) {
    return yield* invalidCoreQuery();
  }
  if (range !== undefined) {
    const { unitRef, ...bounds } = range;
    if (unitRef.tenantId !== tenantId) {
      return yield* invalidCoreQuery();
    }
    const measured = target === undefined ? undefined : rangeUnit(target, unitRef.resourceId);
    if (measured === undefined) {
      return yield* unavailableCoreQuery();
    }
    const { dimension, revision } = measured;
    const filter: DiscoveryFilter = {
      ...bounds,
      key,
      kind: 'range',
      unit: { dimension, revision, unitRef: measured.unitRef },
    };
    return [filter];
  }
  if (values === undefined) {
    return [];
  }
  const resolved = yield* Effect.forEach(values, (value) => selectedValue(value, target, tenantId), {
    concurrency: 1,
  });
  const filter: DiscoveryFilter = { key, kind: 'terms', values: resolved };
  return [filter];
});

const filtersOf = Effect.fnUntraced(function* filtersOf(
  { attributes = [], brands = [], categories = [] }: NonNullable<StorefrontListingRequest['filters']>,
  facets: ReadonlyMap<string, LaneFacet>,
  policy: Policy,
) {
  const { tenantId } = policy.scope;
  const filters: DiscoveryFilter[] = [];
  // The dictionary holds the FACET-granted values of the released Products only. A value it does not hold has no
  // Product this audience may see under that filter: Core matches none and the answer is a complete empty page
  // (#1625 A5, #1684 E2, #1685 E3). A value only hidden Products carry, one without a FACET grant (MATCH only) and one
  // that does not exist answer alike, so none can be told apart (#1628 B3-F10, #1685 E3-F08); an outage never stands
  // in for that answer. Whether the storefront offers the facet at all is the compiled filter's question (invalid).
  const relations = [
    { key: { kind: 'brand' }, values: brands.map((brandRef) => ({ brandRef, kind: 'brand' as const })) },
    {
      key: { kind: 'category' },
      values: categories.map((categoryRef) => ({ categoryRef, kind: 'category' as const })),
    },
  ] as const;
  for (const { key, values } of relations) {
    if (values.length === 0) {
      continue;
    }
    if (values.some((value) => !inTenant(value, tenantId))) {
      return yield* invalidCoreQuery();
    }
    filters.push({ key, kind: 'terms', values });
  }
  const rangedDefinitions = new Set<string>();
  for (const selection of attributes) {
    if (selection.range === undefined) {
      continue;
    }
    if (rangedDefinitions.has(selection.definitionRef.resourceId)) {
      return yield* invalidCoreQuery();
    }
    rangedDefinitions.add(selection.definitionRef.resourceId);
  }
  const selected = yield* Effect.forEach(attributes, (selection) => attributeFilter(selection, facets, policy), {
    concurrency: 1,
  });
  return [...filters, ...selected.flat()];
});

/** No explicit term list: only positive buckets from Core's lifted, coherent paths are eligible. The
 * count order must not depend on database row order: it also enters the continuation fingerprint. */
const countsOf = (facets: ReadonlyMap<string, LaneFacet>): DiscoveryListingTerms['counts'] => {
  // The lane has one key per role, but the storefront has only one key per definition.
  // Even identical buckets cannot tell a caller which role a selection would filter.
  const definitions = new Set<string>();
  for (const { key } of facets.values()) {
    if ('definitionRef' in key) {
      const { resourceId } = key.definitionRef;
      if (definitions.has(resourceId)) {
        return unavailableCounts;
      }
      definitions.add(resourceId);
    }
  }
  const ordered = [...facets].toSorted(
    ([a, left], [b, right]) => left.order - right.order || compareCoreSearchText(a, b),
  );
  const counts = ordered.flatMap(([facet, { units }]) => [
    { facet, kind: 'terms' as const, limit: CORE_SEARCH_MAX_TERM_BUCKETS },
    ...[...units.values()]
      .map(facetUnitOf)
      .toSorted(compareCoreSearchText)
      .map((unit) => ({ facet, kind: 'range' as const, unit })),
  ]);
  // Core accepts at most twenty count targets in the one snapshot. Never issue partial counts.
  return counts.length > CORE_SEARCH_MAX_COUNT_TARGETS ? unavailableCounts : counts;
};

const hasFilters = ({
  attributes = [],
  brands = [],
  categories = [],
}: NonNullable<StorefrontListingRequest['filters']>) => attributes.length + brands.length + categories.length > 0;

export const resolveLaneListing = Effect.fnUntraced(function* resolveLaneListing(
  request: StorefrontListingRequest,
  policy: Policy,
  read: ReadLaneFacets,
) {
  const enabled = policy.options.facetSelections.filter(({ enabled: selected }) => selected);
  const count = request.facets === 'include' && enabled.length > 0;
  const filters = request.filters ?? {};
  const filtered = hasFilters(filters);
  // Core holds no customer price: the Price facet only admits a priced Retail range and never costs the counts.
  const metrics = enabled.some(({ key }) => key.kind === 'AVAILABILITY');
  const empty: DiscoveryListingTerms = { counts: count ? unavailableCounts : [], filters: [], metricFilters: [] };
  if (!filtered && (!count || metrics)) {
    return { facetValues: [], listingTerms: empty, scopeId: null };
  }
  const mapping = yield* facetOptionsOf(policy.options).pipe(Effect.mapError(unavailableCoreQuery));
  const { basis, entries } = yield* read(facetMappingBinding(mapping));
  const facets = indexDictionary(entries, policy);
  if (facets === undefined) {
    if (filtered) {
      return yield* unavailableCoreQuery();
    }
    return { facetValues: [], listingTerms: empty, scopeId: basis.scopeId };
  }
  const listingTerms: DiscoveryListingTerms = {
    counts: count && !metrics ? countsOf(facets) : empty.counts,
    filters: yield* filtersOf(filters, facets, policy),
    metricFilters: [],
  };
  const facetValues =
    count && listingTerms.counts !== unavailableCounts
      ? [...facets.values()].flatMap(({ key, values }) => [...values.values()].map((value) => ({ key, value })))
      : [];
  return { facetValues, listingTerms, scopeId: basis.scopeId };
});
