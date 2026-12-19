import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  emptyFacetManifest,
  facetManifestEntries,
  updateFacetManifest,
} from '../../packages/core-runtime/src/search/structured/facet-manifest.ts';
import { assembleCatalogSearchValues } from '../../verticals/catalog/src/persistence/catalog-search-value-facts.ts';
import type { CatalogSearchValueRows } from '../../verticals/catalog/src/persistence/catalog-search-value-facts.ts';
import { readDiscoveryPublicProfile } from '../../verticals/catalog/src/persistence/discovery-field-authority.ts';
import type { CurrentVariantAxisValue } from '../../verticals/catalog/src/persistence/variant-axis-persistence.ts';
import { discoveryDefaultsV1 } from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../verticals/commerce-search/src/configuration/policy/schema.ts';
import { facetMappingBinding, mapAuthorizedFacetValues } from '../../verticals/commerce-search/src/facets/evidence.ts';
import { QueryUnavailable } from '../../verticals/commerce-search/src/query/outcome.ts';
import { facetOptionsOf } from '../../verticals/commerce-search/src/projection/lane-build/descriptor.ts';
import { resolveLaneListing } from '../../verticals/commerce-search/src/query/listing-facets.ts';

/**
 * #1683 E1 asks a measured Variant Axis stored in mm for a range in its bound cm Unit. This feeds the facts Catalog's
 * real code produces for that seeded data through Search's real encoding, dictionary build and range filter, asking
 * 700..900 mm and 70..90 cm with and without the standard symbol facts the migration records. Without them, as in a
 * schema-only database clone that drops every row, the cm range is refused and the mm range still answers.
 */
// The standard symbol rows migration 20261217123903 inserts.
const standardRows = [
  { denominator: '1', fromSymbol: 'cm', measuredQuantity: 'length', numerator: '10', toSymbol: 'mm' },
  { denominator: '10', fromSymbol: 'mm', measuredQuantity: 'length', numerator: '1', toSymbol: 'cm' },
];

const tenantId = 'c0a80101-0000-4000-8000-000000000001';
const productId = 'c0a80101-0000-4000-8000-000000000002';
const attributeDefinitionId = 'c0a80101-0000-4000-8000-000000000003';
const typeId = 'c0a80101-0000-4000-8000-000000000004';
const fixtures = [
  {
    amount: '800',
    setId: 'c0a80101-0000-4000-8000-000000000015',
    variantId: 'c0a80101-0000-4000-8000-000000000005',
  },
  {
    amount: '1200',
    setId: 'c0a80101-0000-4000-8000-000000000016',
    variantId: 'c0a80101-0000-4000-8000-000000000006',
  },
];
const mm = 'c0a80101-0000-4000-8000-0000000000a1';
const cm = 'c0a80101-0000-4000-8000-0000000000a2';
const effectiveFrom = '2026-12-01T00:00:00.000Z';
const asOf = DateTime.makeUnsafe('2026-12-02T00:00:00.000Z');
const page = { asOf, locale: 'cs-CZ', productIds: [productId], tenantId };
const rule = {
  allowsNone: 0,
  allowsNotApplicable: 0,
  allowsUnknown: 0,
  applicabilityRemoved: false,
  applicabilityVerified: true,
  attributeDefinitionId,
  canonicalUnit: 'mm',
  controlledKind: null,
  decimalPlaces: 0,
  definitionEligible: true,
  definitionRevision: 1,
  effectiveFrom,
  levels: ['VARIANT'],
  maximumValue: null,
  meaning: 'Délka lišty',
  measuredQuantity: 'length',
  minimumValue: null,
  multiplicity: 'SINGLE',
  name: 'Délka',
  productId,
  productRule: null,
  tenantId,
  typeEligible: true,
  typeId,
  typeRevision: 1,
  typeRevisionId: 'c0a80101-0000-4000-8000-000000000007',
  valueKind: 'MEASUREMENT',
  variantRule: 'REQUIRED',
  verifiedDefinitionRevision: 1,
};
const sets = fixtures.map(({ amount, setId, variantId }) => ({
  amount,
  attributeDefinitionId,
  controlledEligible: null,
  controlledId: null,
  controlledKind: null,
  controlledRevision: null,
  kind: 'MEASUREMENT',
  ordinal: 0,
  productId,
  revision: 1,
  revisionState: 'SET',
  setId,
  snapshot: {
    attributeDefinitionRevision: 1,
    classification: { evidenceRefs: ['x'], kind: 'NON_MATERIAL', reason: 'r' },
    productTypeId: typeId,
    productTypeRevision: 1,
    sourceProductValueRevision: null,
    values: [{ amount: Number(amount), kind: 'MEASUREMENT', unit: 'mm' }],
  },
  snapshotAmount: amount,
  special: null,
  state: 'SET',
  tenantId,
  text: null,
  unit: 'mm',
  variantId,
}));
const unitRow = {
  attributeDefinitionId,
  dimension: 'length',
  effectiveFrom,
  effectiveTo: null,
  eligible: true,
  evidenceRefs: ['e'],
  meaning: 'Milimetr',
  productId,
  revision: 1,
  tenantId,
  unitId: mm,
  unitRevision: 1,
  unitSymbol: 'mm',
  verifiedBindingRevision: 1,
};
const noBase = { baseDenominator: null, baseNumerator: null, baseUnitId: null, baseUnitRevision: null };
const rows = (standardConversions: typeof standardRows): CatalogSearchValueRows => ({
  conversions: [mm, cm].map((unitId) => ({ ...noBase, current: true, dimension: 'length', revision: 1, unitId })),
  rules: [rule],
  sets,
  standardConversions,
  units: [unitRow],
  unitSymbols: [
    { unitId: mm, unitSymbol: 'mm' },
    { unitId: cm, unitSymbol: 'cm' },
  ].map(({ unitId, unitSymbol }) => ({
    attributeDefinitionId,
    dimension: 'length',
    eligible: true,
    measuredQuantity: 'length',
    revision: 1,
    unitId,
    unitRevision: 1,
    unitSymbol,
  })),
  variants: fixtures.map(({ variantId }) => ({ productId, tenantId, variantId })),
});
const pin: CatalogSearchBasis = {
  incarnation: 'c0ffee00-0000-4000-8000-000000000007',
  inventoryEpoch: '9',
  locale: 'cs-CZ',
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
};
const ref = <const Kind extends string>(kind: Kind, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const family = { digest: 'a'.repeat(64), state: 'PRESENT' };

/** Catalog's real measured axis facts for this Product, encoded by Search into a lane dictionary and manifest. */
const laneFacets = Effect.fn('laneFacets')(function* laneFacets(standardConversions: typeof standardRows) {
  const profile = yield* readDiscoveryPublicProfile({ grants: [], labels: [], tenantId }, pin, asOf);
  const facts = yield* assembleCatalogSearchValues(page, rows(standardConversions), profile);
  const members = fixtures.map(({ amount, setId, variantId }) => {
    const selection: CurrentVariantAxisValue = {
      attributeDefinitionId,
      definitionRevision: 1,
      items: [
        {
          attributeDefinitionId,
          attributeValueSetId: setId,
          controlledAttributeValueId: null,
          numericValue: amount,
          ordinal: 0,
          specialState: null,
          tenantId,
          textValue: null,
          unit: 'mm',
          valueKind: 'MEASUREMENT',
        },
      ],
      source: 'VARIANT',
      sourceRevision: 1,
      sourceValueSetRef: { attributeValueSetId: setId, tenantId },
    };
    const measured = facts.measuredAxis({ productId, tenantId, variantId }, selection);
    return {
      axes: [
        {
          definitionRef: ref('attribute-definition', attributeDefinitionId),
          definitionRevision: 1,
          values: (measured?.values ?? []).map((value) => ({ uses: ['FACET'], value })),
        },
      ],
      codes: [],
      effectiveValues: [],
      identityUses: ['MATCH'],
      lifecycle: 'ACTIVE',
      packages: [],
      productRef: ref('product', productId),
      revision: 1,
      variantRef: ref('variant', variantId),
    };
  });
  const candidate = {
    _tag: 'CANDIDATE',
    brand: { kind: 'UNKNOWN' },
    categories: { ancestors: [], direct: [], revision: { assignments: 1, hierarchy: 2 } },
    docDigest: 'b'.repeat(64),
    lifecycle: 'ACTIVE',
    locale: 'cs-CZ',
    productRef: ref('product', productId),
    productValues: [],
    title: { locale: 'cs-CZ', revision: 1, text: 'Lišta', uses: ['DISPLAY', 'MATCH'] },
    validUntil: { kind: 'UNBOUNDED' },
    variants: members,
    vector: {
      attributes: family,
      brand: { ...family, state: 'ESTABLISHED_EMPTY' },
      classification: { assignments: 1, hierarchy: 2 },
      codes: { ...family, state: 'ESTABLISHED_EMPTY' },
      localized: { revision: 1, state: 'PRESENT' },
      measurementUnits: family,
      members: family,
      packages: { ...family, state: 'ESTABLISHED_EMPTY' },
      product: 1,
      publicFields: family,
    },
  };
  const { options } = discoveryDefaultsV1;
  const mapping = yield* facetOptionsOf(options);
  const binding = facetMappingBinding(mapping);
  const mapped = yield* mapAuthorizedFacetValues(candidate, mapping);
  const dictionary = {
    binding,
    entries: mapped.values.map(({ facet, term, value }) => ({ facet, payload: coreSearchStableJson(value), term })),
  };
  const manifest = updateFacetManifest(emptyFacetManifest(binding), [], [dictionary]);
  const scope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
    languageTag: 'cs-CZ',
    storefrontAppId: 'shop',
    tenantId,
  });
  return { entries: facetManifestEntries(manifest, binding), members, policy: { options, scope } };
});

/** One listing request with a range in the given Unit, through Search's real lane resolution. */
const ask = Effect.fn('ask')(function* ask(
  standardConversions: typeof standardRows,
  unitId: string,
  min: string,
  max: string,
) {
  const { entries, policy } = yield* laneFacets(standardConversions);
  return yield* Effect.result(
    resolveLaneListing(
      {
        facets: 'include',
        filters: {
          attributes: [
            {
              definitionRef: ref('attribute-definition', attributeDefinitionId),
              range: { max, min, unitRef: ref('unit', unitId) },
            },
          ],
        },
        languageTag: 'cs-CZ',
      },
      policy,
      () => Effect.succeed({ basis: { activeRevision: '3', invalidationRevision: '2', scopeId: '4' }, entries }),
    ),
  );
});

/** The range filters a listing answer carries, or its failure when the request was refused. */
const answerFilters = (answer: Result.Result<Effect.Success<ReturnType<typeof resolveLaneListing>>, unknown>) =>
  Result.match(answer, {
    onFailure: (failure) => failure,
    onSuccess: ({ listingTerms }) => listingTerms.filters,
  });

describe('a measured Variant Axis range in a converted Unit', () => {
  it.effect('answers both the stored mm range and the converted cm range with the migration rows present', () =>
    Effect.gen(function* withStandardFacts() {
      const { members } = yield* laneFacets(standardRows);
      expect(members[0]?.axes[0]?.values[0]?.value).toMatchObject({
        equivalents: [{ amount: '80', dimension: 'length', unit: { revision: 1, unitRef: ref('unit', cm) } }],
      });
      const stored = answerFilters(yield* ask(standardRows, mm, '700', '900'));
      expect(stored).toHaveLength(1);
      expect(stored).toMatchObject([{ kind: 'range', max: '900', min: '700', unit: { unitRef: ref('unit', mm) } }]);
      const converted = answerFilters(yield* ask(standardRows, cm, '70', '90'));
      expect(converted).toHaveLength(1);
      expect(converted).toMatchObject([{ kind: 'range', max: '90', min: '70', unit: { unitRef: ref('unit', cm) } }]);
    }),
  );

  it.effect(
    'refuses the converted cm range as unavailable when the standard rows are missing, as in a schema-only clone',
    () =>
      Effect.gen(function* withoutStandardFacts() {
        const stored = answerFilters(yield* ask([], mm, '700', '900'));
        expect(stored).toHaveLength(1);
        expect(stored).toMatchObject([{ kind: 'range', max: '900', min: '700', unit: { unitRef: ref('unit', mm) } }]);
        const converted = yield* ask([], cm, '70', '90');
        expect(Result.isFailure(converted)).toBe(true);
        const failure = answerFilters(converted);
        expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
        if (Schema.is(QueryUnavailable)(failure)) {
          expect(failure.code).toBe('commerce_search_unavailable');
        }
      }),
  );
});
