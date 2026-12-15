import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';

const controlled = (valueId: string) => ({ kind: 'controlled', valueId });
export const attributeFilter = (attributeId: string, ids: readonly string[]) => ({
  attributeId,
  values: ids.map(controlled),
});
export const axisGroup = (attributeId: string, ids: readonly string[]) => ({
  key: { attributeId, kind: 'attribute' },
  kind: 'values',
  values: ids.map((id) => ({ count: 1, value: controlled(id) })),
});

export const axisQuestions = (axis: DiscoveryAxis) => {
  const { attributeId, blueId, largeId, productId, redId, sizeAttributeId, smallId } = axis;
  const both = [redId, blueId];
  const sizes = [smallId, largeId];
  const question = (
    label: string,
    colors: string[],
    size: string | undefined,
    colorBuckets: string[],
    sizeBuckets: string[],
    total: 0 | 1,
  ) => ({
    attributes: [
      attributeFilter(attributeId, colors),
      ...(size === undefined ? [] : [attributeFilter(sizeAttributeId, [size])]),
    ],
    expected: {
      facets: {
        items: [axisGroup(attributeId, colorBuckets), axisGroup(sizeAttributeId, sizeBuckets)],
        state: 'ready',
      },
      items: total === 0 ? [] : [{ matches: [], name: discoveryLimitCorpus.products[5], productId }],
      sort: 'RELEVANCE',
      state: 'results',
      total,
    },
    label,
    publicIds: [attributeId, sizeAttributeId, ...colorBuckets, ...sizeBuckets],
  });
  return [
    question('both colors', both, undefined, both, sizes, 1),
    question('red + small', [redId], smallId, [redId], [smallId], 1),
    question('blue + large', [blueId], largeId, [blueId], [largeId], 1),
    question('red + large', [redId], largeId, [blueId], [smallId], 0),
    question('both colors + large', both, largeId, [blueId], sizes, 1),
  ];
};
export type AxisQuestion = ReturnType<typeof axisQuestions>[number];

// Guard only the sort keys; compare the entire original payload including extra fields and duplicates.
const AttributeId = Schema.String.pipe(Schema.brand('AttributeId'));
const ValueId = Schema.String.pipe(Schema.brand('ValueId'));
const sortable = Schema.Struct({
  facets: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        key: Schema.Struct({ attributeId: AttributeId }),
        values: Schema.Array(Schema.Struct({ value: Schema.Struct({ valueId: ValueId }) })),
      }),
    ),
  }),
});
const ordered = (answer: typeof sortable.Type) => ({
  ...answer,
  facets: {
    ...answer.facets,
    items: answer.facets.items
      .toSorted((a, b) => a.key.attributeId.localeCompare(b.key.attributeId))
      .map((item) => ({
        ...item,
        values: item.values.toSorted((a, b) => a.value.valueId.localeCompare(b.value.valueId)),
      })),
  },
});
export const matchesAxisListing = (answer: typeof Schema.Unknown.Type, expected: typeof Schema.Unknown.Type) =>
  Schema.is(sortable)(answer) && Schema.is(sortable)(expected) && isDeepStrictEqual(ordered(answer), ordered(expected));
