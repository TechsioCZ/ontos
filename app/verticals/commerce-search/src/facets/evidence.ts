import { CatalogSearchCandidateSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchValue } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CoreSearchStructuredDocumentSchema,
  coreSearchStableDigest,
  compareCoreSearchText,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Match, Schema } from 'effect';

import { FacetAttributeDefinitionRefSchema } from '@app/commerce-search-contracts/domain/facets';
import { toCoreDecimal } from './decimal.ts';
import {
  DiscoveryDescriptiveFacetKeySchema,
  DiscoveryFacetValueSchema,
  DiscoveryFacetInvalid,
  FACET_PARSE_OPTIONS,
  attributeKind,
  axisKind,
  facetKeyOf,
  facetTermOf,
  facetUnitOf,
} from './model.ts';
import type { DiscoveryFacetKey } from './model.ts';

const facetUse = 'FACET';
const measurementKind = 'measurement';
const numberKind = 'number';
const termKind = 'term';

export const FacetMappingOptionsSchema = Schema.Struct({
  attributes: Schema.Array(DiscoveryDescriptiveFacetKeySchema),
  axes: Schema.Array(
    Schema.Struct({ definitionRef: FacetAttributeDefinitionRefSchema, enabled: Schema.Boolean }),
  ).check(
    Schema.makeFilter(
      (axes) => new Set(axes.map(({ definitionRef }) => catalogSearchRefKey(definitionRef))).size === axes.length,
    ),
  ),
  brand: Schema.Boolean,
  categories: Schema.Boolean,
  variantAxes: Schema.Boolean,
});
const invalid = () => new DiscoveryFacetInvalid({ code: 'invalid_facet_owner_facts' });
type MappingPolicy = typeof FacetMappingOptionsSchema.Type;
/**
 * Facet selection is independent of the lexical profile. Do not mix documents indexed under different grants.
 *
 * `documentFormat` is the deliberate deploy-time rebuild rule: raising it makes every serving generation's facet
 * binding differ from the expected one, so facets are withheld on that generation until its rebuild finishes. Raise
 * it only for a layout change a serving reader depends on. The classification stamp change to
 * `commerce.classification.v3.digest` deliberately did not (see `classificationDigestKey` in
 * `projection/document/build.ts`): the periodic reconcile pass rebuilds each lane once instead.
 */
export const facetMappingBinding = (policy: MappingPolicy) =>
  coreSearchStableDigest({
    ...policy,
    attributes: policy.attributes.map(facetKeyOf).toSorted(compareCoreSearchText),
    axes: policy.axes
      .map(({ definitionRef, enabled }) => [catalogSearchRefKey(definitionRef), enabled] as const)
      .toSorted(([left], [right]) => compareCoreSearchText(left, right)),
    documentFormat: 1,
  });
type CandidateInput = typeof Schema.Unknown.Type;
type Facets = typeof CoreSearchStructuredDocumentSchema.Type.facets;
type Value = Facets[number]['values'][number];
type PublicValue = typeof DiscoveryFacetValueSchema.Type;
interface Fact {
  readonly key: DiscoveryFacetKey;
  readonly value: CatalogSearchValue;
}

const publicValueOf = (value: CatalogSearchValue) =>
  Match.value(value).pipe(
    Match.discriminators('kind')({
      CONTROLLED: ({ valueRef }) => ({ kind: 'controlled', valueRef }),
      MEASUREMENT: ({ amount, dimension, equivalents = [], unit }) => {
        const measured = { amount, dimension, kind: measurementKind, ...unit };
        return equivalents.length === 0
          ? measured
          : {
              ...measured,
              equivalents: equivalents.map((equivalent) => ({
                amount: equivalent.amount,
                dimension: equivalent.dimension,
                ...equivalent.unit,
              })),
            };
      },
      SPECIAL: ({ state }) => ({ kind: 'special', state }),
      TEXT: ({ text }) => ({ kind: 'text', text }),
    }),
    Match.exhaustive,
  );

const descriptive = (values: CatalogSearchCandidate['productValues'], enabled: ReadonlySet<string>): readonly Fact[] =>
  values.flatMap(({ definitionRef, uses, value }) => {
    const key = { definitionRef, kind: attributeKind } as const;
    return uses.includes(facetUse) && enabled.has(facetKeyOf(key)) ? [{ key, value }] : [];
  });

const entryOf = (key: DiscoveryFacetKey, value: PublicValue) => ({
  facet: facetKeyOf(key),
  term: facetTermOf(value),
  value,
});
type Entry = ReturnType<typeof entryOf>;

const encodeFact = Effect.fn('CommerceSearch.encodeFacetFact')(function* encodeFact({ key, value }: Fact) {
  const publicValue = yield* Schema.decodeUnknownEffect(
    DiscoveryFacetValueSchema,
    FACET_PARSE_OPTIONS,
  )(publicValueOf(value)).pipe(Effect.catchTag('SchemaError', invalid));
  if (publicValue.kind !== measurementKind) {
    return { entry: entryOf(key, publicValue) };
  }
  const amount = yield* toCoreDecimal(publicValue.amount);
  // Catalog's equivalents let a range in another Unit find the same quantity without a new bucket.
  const equivalents = yield* Effect.forEach(
    publicValue.equivalents ?? [],
    (equivalent) =>
      toCoreDecimal(equivalent.amount).pipe(
        Effect.map((converted) => ({ kind: numberKind, unit: facetUnitOf(equivalent), value: converted }) as const),
      ),
    { concurrency: 1 },
  );
  return {
    entry: entryOf(key, { ...publicValue, amount }),
    numerics: [{ kind: numberKind, unit: facetUnitOf(publicValue), value: amount } as const, ...equivalents],
  };
});
type EncodedFact = Effect.Success<ReturnType<typeof encodeFact>>;

const groupFacets = (facts: readonly EncodedFact[]) => {
  const facets = new Map<string, Map<string, Value>>();
  for (const {
    entry: { facet, term },
    numerics = [],
  } of facts) {
    const values = facets.get(facet) ?? new Map<string, Value>();
    values.set(term, { kind: termKind, value: term });
    for (const numeric of numerics) {
      values.set(`${numeric.unit}/${numeric.value}`, numeric);
    }
    facets.set(facet, values);
  }
  return Array.from(facets, ([facet, values]) => ({ facet, values: [...values.values()] }));
};

const relationFacts = (row: CatalogSearchCandidate, policy: MappingPolicy): readonly EncodedFact[] => {
  const categories = policy.categories
    ? [
        ...row.categories.direct.flatMap(({ categoryRef, uses }) => (uses.includes(facetUse) ? [categoryRef] : [])),
        ...row.categories.ancestors.flatMap(({ ancestorRef, uses }) => (uses.includes(facetUse) ? [ancestorRef] : [])),
      ]
    : [];
  const brand =
    policy.brand && row.brand.kind === 'ASSIGNED' && row.brand.uses.includes(facetUse)
      ? [{ entry: entryOf({ kind: 'brand' }, { brandRef: row.brand.brandRef, kind: 'brand' }) }]
      : [];
  return [
    ...categories.map((categoryRef) => ({ entry: entryOf({ kind: 'category' }, { categoryRef, kind: 'category' }) })),
    ...brand,
  ];
};

const encodeMember = Effect.fn('CommerceSearch.encodeMemberFacets')(function* encodeMember(
  member: CatalogSearchCandidate['variants'][number],
  includeAxes: boolean,
  axisOverrides: ReadonlyMap<string, boolean>,
  enabled: ReadonlySet<string>,
) {
  const axes = member.axes.flatMap(({ definitionRef, values }) => {
    if (!(axisOverrides.get(catalogSearchRefKey(definitionRef)) ?? includeAxes)) {
      return [];
    }
    const key = { definitionRef, kind: axisKind } as const;
    return values.flatMap(({ uses, value }) => (uses.includes(facetUse) ? [{ key, value }] : []));
  });
  const facts = yield* Effect.forEach([...axes, ...descriptive(member.effectiveValues, enabled)], encodeFact, {
    concurrency: 1,
  });
  return { facets: groupFacets(facts), facts, fields: [], key: catalogSearchRefKey(member.variantRef), metrics: [] };
});

/** No label grants, code grants or identity grants stand in for the fact's FACET grant. */
export const mapAuthorizedFacetValues = Effect.fn('CommerceSearch.mapAuthorizedFacetValues')(
  function* mapAuthorizedFacetValues(input: CandidateInput, options: typeof Schema.Unknown.Type) {
    const [row, policy] = yield* Effect.all(
      [
        Schema.decodeUnknownEffect(CatalogSearchCandidateSchema, FACET_PARSE_OPTIONS)(input),
        Schema.decodeUnknownEffect(FacetMappingOptionsSchema, FACET_PARSE_OPTIONS)(options),
      ],
      { concurrency: 1 },
    ).pipe(Effect.catchTag('SchemaError', invalid));
    const enabled = new Set(policy.attributes.map(facetKeyOf));
    const axisOverrides = new Map(
      policy.axes.map(({ definitionRef, enabled: axisEnabled }) => [catalogSearchRefKey(definitionRef), axisEnabled]),
    );
    const attributes = yield* Effect.forEach(
      row.variants.length === 0 && row.vector.members.state === 'ESTABLISHED_EMPTY'
        ? descriptive(row.productValues, enabled)
        : [],
      encodeFact,
      { concurrency: 1 },
    );
    const product = [...attributes, ...relationFacts(row, policy)];
    const encodedMembers = yield* Effect.forEach(
      row.variants,
      (member) => encodeMember(member, policy.variantAxes, axisOverrides, enabled),
      { concurrency: 1 },
    );
    const document = yield* Schema.decodeUnknownEffect(
      CoreSearchStructuredDocumentSchema,
      FACET_PARSE_OPTIONS,
    )({
      codes: [],
      facets: groupFacets(product),
      fields: [],
      members: encodedMembers.map(({ facets, fields, key, metrics }) => ({ facets, fields, key, metrics })),
      metrics: [],
    }).pipe(Effect.catchTag('SchemaError', invalid));
    const entries: readonly Entry[] = [...product, ...encodedMembers.flatMap(({ facts }) => facts)].map(
      ({ entry }) => entry,
    );
    return {
      facets: document.facets,
      members: document.members.map(({ facets, key }) => ({ facets, key })),
      values: [...new Map(entries.map((entry) => [`${entry.facet}/${entry.term}`, entry])).values()],
    };
  },
);
