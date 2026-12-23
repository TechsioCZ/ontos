import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import {
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';

const canonical = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
export const facetIds = (axis: DiscoveryAxis) => [
  axis.attributeId,
  axis.redId,
  axis.blueId,
  axis.sizeAttributeId,
  axis.smallId,
  axis.largeId,
  axis.capacityAttributeId,
  axis.unitId,
  axis.foreignUnitId,
];
export const validAxisIds = (axis: DiscoveryAxis, limitProductIds: readonly string[]) => {
  const ids = [...limitProductIds, ...facetIds(axis), axis.redVariantId, axis.blueVariantId];
  return (
    limitProductIds.length === discoveryLimitCorpus.products.length &&
    axis.productId === limitProductIds[5] &&
    ids.every(canonical) &&
    new Set(ids).size === ids.length
  );
};

const controlled = (valueId: string) => ({ kind: 'controlled', valueId });
export const attributeFilter = (attributeId: string, ids: readonly string[]) => ({
  attributeId,
  values: ids.map(controlled),
});
const axisGroup = (attributeId: string, ids: readonly string[]) => ({
  key: { attributeId, kind: 'attribute' },
  kind: 'values',
  values: ids.map((id) => ({ count: 1, value: controlled(id) })),
});

const measurement = (unitId: string, amount: string) => ({ amount, kind: 'measurement', unitId });
const capacities = ['250', '350'];
const fullRange = ['250', '350'] as const;
const smallRange = ['250', '250'] as const;
const largeRange = ['350', '350'] as const;
type Bounds = readonly [string, string];
const groups = (axis: DiscoveryAxis, colors: string[], sizes: string[], amounts: string[], bounds?: Bounds) => {
  const { attributeId, capacityAttributeId, sizeAttributeId, unitId } = axis;
  const key = { attributeId: capacityAttributeId, kind: 'attribute' };
  return [
    ...(colors.length > 0 ? [axisGroup(attributeId, colors)] : []),
    ...(sizes.length > 0 ? [axisGroup(sizeAttributeId, sizes)] : []),
    ...(amounts.length > 0
      ? [{ key, kind: 'values', values: amounts.map((amount) => ({ count: 1, value: measurement(unitId, amount) })) }]
      : []),
    ...(bounds === undefined ? [] : [{ key, kind: 'range', max: bounds[1], min: bounds[0], unitId }]),
  ];
};
export const allAxisGroups = (axis: DiscoveryAxis) =>
  groups(axis, [axis.redId, axis.blueId], [axis.smallId, axis.largeId], capacities, fullRange);

export const axisQuestions = (axis: DiscoveryAxis) => {
  const {
    attributeId,
    blueId,
    capacityAttributeId,
    foreignUnitId,
    largeId,
    productId,
    redId,
    sizeAttributeId,
    smallId,
    unitId,
  } = axis;
  const both = [redId, blueId];
  const sizes = [smallId, largeId];
  const colors = (...ids: string[]) => attributeFilter(attributeId, ids);
  const size = (id: string) => attributeFilter(sizeAttributeId, [id]);
  const range = (unit: string, min: string, max: string) => ({
    attributeId: capacityAttributeId,
    range: { max, min, unitId: unit },
  });
  const upper = range(unitId, '300', '350');
  const exact = { attributeId: capacityAttributeId, values: [measurement(unitId, '250')] };
  const question = (
    label: string,
    attributes: (ReturnType<typeof attributeFilter> | ReturnType<typeof range> | typeof exact)[],
    total: 0 | 1,
    colorBuckets: string[],
    sizeBuckets: string[],
    amounts: string[],
    bounds?: Bounds,
  ) => ({
    attributes,
    expected: {
      facets: { items: groups(axis, colorBuckets, sizeBuckets, amounts, bounds), state: 'ready' },
      items:
        total === 0
          ? []
          : [{ link: discoveryUnavailableLink, matches: [], name: discoveryLimitCorpus.products[5], productId }],
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total,
    },
    label,
    publicIds: [
      ...(colorBuckets.length > 0 ? [attributeId, ...colorBuckets] : []),
      ...(sizeBuckets.length > 0 ? [sizeAttributeId, ...sizeBuckets] : []),
      ...(bounds === undefined ? [] : [capacityAttributeId, unitId]),
    ],
  });
  return [
    question('both colors', [colors(...both)], 1, both, sizes, capacities, fullRange),
    question('red + small', [colors(redId), size(smallId)], 1, [redId], [smallId], ['250'], smallRange),
    question('blue + large', [colors(blueId), size(largeId)], 1, [blueId], [largeId], ['350'], largeRange),
    question('red + large', [colors(redId), size(largeId)], 0, [blueId], [smallId], []),
    question('both colors + large', [colors(...both), size(largeId)], 1, [blueId], sizes, ['350'], largeRange),
    question('300..350 ml', [upper], 1, [blueId], [largeId], ['350'], fullRange),
    question('red + 300..350 ml', [colors(redId), upper], 0, [blueId], [], [], smallRange),
    question('exact 250 ml', [exact], 1, [redId], [smallId], capacities, smallRange),
    question('400..500 ml', [range(unitId, '400', '500')], 0, [], [], [], fullRange),
    { attributes: [range(foreignUnitId, '300', '350')], expected: null, label: '300..350 g', publicIds: [] },
  ];
};
export type AxisQuestion = ReturnType<typeof axisQuestions>[number];

// Guard only sort keys; retain every original property and duplicate for strict comparison.
const AttributeId = Schema.String.pipe(Schema.brand('AttributeId'));
const ValueId = Schema.String.pipe(Schema.brand('ValueId'));
const key = Schema.Struct({ attributeId: AttributeId });
const term = Schema.Struct({
  value: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('controlled'), valueId: ValueId }),
    Schema.Struct({ amount: Schema.String, kind: Schema.Literal('measurement') }),
  ]),
});
const sortable = Schema.Struct({
  facets: Schema.Struct({
    items: Schema.Array(
      Schema.Union([
        Schema.Struct({ key, kind: Schema.Literal('range') }),
        Schema.Struct({ key, kind: Schema.Literal('values'), values: Schema.Array(term) }),
      ]),
    ),
  }),
});
const termKey = ({ value }: typeof term.Type) => (value.kind === 'controlled' ? value.valueId : value.amount);
const ordered = (answer: typeof sortable.Type) => ({
  ...answer,
  facets: {
    ...answer.facets,
    items: answer.facets.items
      .toSorted((a, b) => a.key.attributeId.localeCompare(b.key.attributeId) || a.kind.localeCompare(b.kind))
      .map((item) =>
        item.kind === 'range'
          ? item
          : {
              ...item,
              values: item.values.toSorted((a, b) => termKey(a).localeCompare(termKey(b))),
            },
      ),
  },
});
export const matchesAxisListing = (answer: typeof Schema.Unknown.Type, expected: typeof Schema.Unknown.Type) =>
  Schema.is(sortable)(answer) && Schema.is(sortable)(expected) && isDeepStrictEqual(ordered(answer), ordered(expected));
const inFacetOrder = (listing: typeof Schema.Unknown.Type) =>
  Schema.is(sortable)(listing) ? ordered(listing) : listing;
/** What differs once both facet lists are in one order, for a failure message; see `discoveryAnswerDifference`. */
export const axisListingDifference = (
  answer: typeof Schema.Unknown.Type,
  expected: typeof Schema.Unknown.Type,
  undisclosed: readonly string[],
) => discoveryAnswerDifference(inFacetOrder(expected), inFacetOrder(answer), undisclosed);
