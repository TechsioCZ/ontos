import { METRIC_FACET_READS_MAXIMUM } from '@app/commerce-search-contracts/domain/storefront-search';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { CoreSearchStructuredPageRequestSchema } from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredCount,
  CoreSearchStructuredHit,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequest,
} from '@app/core-runtime/search/structured/contracts';
import { Deferred, Effect, Option, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue } from '../../src/facets/model.ts';
import { readFacetHypotheses } from '../../src/query/metric-facet-hypotheses.ts';
import { discoveryProjectionUnit } from '../../src/projection/run/registration.ts';

/*
 * The hypothetical answers behind exact counts under a filter Search cannot evaluate (#1685 E3-F15, #1767 I4-F07,
 * #1768 I5-F06): one Core read per counted value, of the page's filters with that value added; never a recount of the
 * page, never a Product outside it, and never more than METRIC_FACET_READS_MAXIMUM reads.
 */

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const catalogRef = <Kind extends string>(type: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${type}`,
    tenantId,
  }) as const;
const basis = { activeRevision: '1', fingerprint: 'a'.repeat(64), invalidationRevision: '2', scopeId: '1' };

const hit = (resourceId: string): CoreSearchStructuredHit => ({
  codeMatches: [],
  document: {
    archived: false,
    facets: [],
    metadata: [],
    ref: Schema.decodeUnknownSync(CoreSearchResourceRefSchema)(catalogRef('product', resourceId)),
    sourceRevision: 'b'.repeat(64),
    title: resourceId,
  },
  key: { rowId: resourceId },
  matchedMembers: [],
  pinned: false,
  protected: false,
});
const p1 = id('1');
const p2 = id('2');
const p3 = id('3');
const outsider = id('4');

const brandKey: DiscoveryFacetKey = { kind: 'brand' };
const categoryKey: DiscoveryFacetKey = { kind: 'category' };
const brand = (digit: string): DiscoveryFacetValue => ({ brandRef: catalogRef('brand', id(digit)), kind: 'brand' });
const category = (digit: string): DiscoveryFacetValue => ({
  categoryRef: catalogRef('product-category', id(digit)),
  kind: 'category',
});
const entry = (key: DiscoveryFacetKey, value: DiscoveryFacetValue) => ({ key, value });
const termsCount = (
  key: DiscoveryFacetKey,
  values: readonly (readonly [DiscoveryFacetValue, number])[],
): CoreSearchStructuredCount => ({
  facet: facetKeyOf(key),
  kind: 'terms',
  values: values.map(([value, count]) => ({ count, value: facetTermOf(value) })),
});

const pageOf = (hits: readonly CoreSearchStructuredHit[], total = hits.length): CoreSearchStructuredPage => ({
  basis,
  counts: [],
  hits,
  total,
});

const requestOf = Effect.fnUntraced(function* requestOf(filters: CoreSearchStructuredPageRequest['filters']) {
  const unit = yield* discoveryProjectionUnit({ laneId: id('5'), tenantId });
  return yield* Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters,
    include: { matchedMembers: 50, total: true },
    order: { direction: 'asc', kind: 'name' },
    pageSize: 24,
    profileFingerprint: 'c'.repeat(64),
    unit,
  });
});

/** Core scripted by the filters it is asked: each read answers the hits its filter set names, and is recorded. */
const scriptedCore = (answers: ReadonlyMap<string, readonly CoreSearchStructuredHit[]>) => {
  const asked: CoreSearchStructuredPageRequest[] = [];
  const read = (request: CoreSearchStructuredPageRequest) =>
    Effect.sync(() => {
      asked.push(request);
      const terms = request.filters.flatMap((filter) => (filter.kind === 'terms' ? filter.values : []));
      const hits = answers.get(terms.toSorted().join(','));
      return hits === undefined ? Option.none<CoreSearchStructuredPage>() : Option.some(pageOf(hits));
    });
  return { asked, read };
};
const keyOf = (...values: readonly DiscoveryFacetValue[]) => values.map(facetTermOf).toSorted().join(',');

describe('Facet hypotheses of a complete page (#1599 B5)', () => {
  it.effect('reads each value of a group with nothing ticked, and names the Products of its hypothetical answer', () =>
    Effect.gen(function* evaluated() {
      // P1 is red, P2 is red too, P3 is blue; the page holds all three under its other filters.
      const request = yield* requestOf([]);
      const [red, blue] = [brand('a'), brand('b')];
      const core = scriptedCore(
        new Map([
          [keyOf(red), [hit(p1), hit(p2)]],
          [keyOf(blue), [hit(p3)]],
        ]),
      );
      const hypotheses = yield* readFacetHypotheses({
        counts: [
          termsCount(brandKey, [
            [red, 2],
            [blue, 1],
          ]),
        ],
        dictionary: [entry(brandKey, red), entry(brandKey, blue)],
        page: pageOf([hit(p1), hit(p2), hit(p3)]),
        read: core.read,
        request,
      });
      expect(Option.getOrThrow(hypotheses)).toMatchObject([
        {
          key: { kind: 'brand' },
          kind: 'values',
          values: [
            { hits: [{ key: { rowId: p1 } }, { key: { rowId: p2 } }], value: red },
            { hits: [{ key: { rowId: p3 } }], value: blue },
          ],
        },
      ]);
      // Each read asks the page's own question with the value added, every Product of the answer, and no counts.
      expect(core.asked).toHaveLength(2);
      expect(core.asked[0]).toMatchObject({
        counts: [],
        filters: [{ facet: 'brand', kind: 'terms', values: [facetTermOf(red)] }],
        include: { matchedMembers: 50, total: true },
        order: request.order,
      });
    }),
  );

  it.effect('leaves a ticked group uncounted, without reading it, when another value could bring in a Product', () =>
    Effect.gen(function* widening() {
      // The #1685 fixture: P1 is size M, P2 size L, P3 M. With M ticked, adding L admits P2, which is not on the page.
      const [m, l] = [category('a'), category('b')];
      const request = yield* requestOf([{ facet: 'category', kind: 'terms', values: [facetTermOf(m)] }]);
      const core = scriptedCore(new Map());
      const hypotheses = yield* readFacetHypotheses({
        counts: [
          termsCount(categoryKey, [
            [m, 2],
            [l, 3],
          ]),
        ],
        dictionary: [entry(categoryKey, m), entry(categoryKey, l)],
        page: pageOf([hit(p1), hit(p3)]),
        read: core.read,
        request,
      });
      expect(Option.getOrThrow(hypotheses)).toStrictEqual([
        { key: { kind: 'category' }, kind: 'uncounted', values: [{ value: m }, { value: l }] },
      ]);
      expect(core.asked).toStrictEqual([]);
    }),
  );

  it.effect('evaluates a ticked group whose values stay within the page, its selected value without a read', () =>
    Effect.gen(function* withinPage() {
      const [m, l] = [category('a'), category('b')];
      const request = yield* requestOf([{ facet: 'category', kind: 'terms', values: [facetTermOf(m)] }]);
      const core = scriptedCore(new Map([[keyOf(m, l), [hit(p1), hit(p3)]]]));
      const hypotheses = yield* readFacetHypotheses({
        counts: [
          termsCount(categoryKey, [
            [m, 2],
            [l, 2],
          ]),
        ],
        dictionary: [entry(categoryKey, m), entry(categoryKey, l)],
        page: pageOf([hit(p1), hit(p3)]),
        read: core.read,
        request,
      });
      expect(Option.getOrThrow(hypotheses)).toMatchObject([
        { kind: 'values', values: [{ value: m }, { hits: [{}, {}], value: l }] },
      ]);
      expect(Option.getOrThrow(hypotheses)[0]).not.toHaveProperty(['values', 0, 'hits']);
      // OR inside the facet: the selected value is kept and the other one added, never replaced.
      expect(core.asked).toMatchObject([{ filters: [{ values: [facetTermOf(m), facetTermOf(l)] }] }]);
    }),
  );

  it.effect('never names a Product outside the page: such a value leaves its group uncounted', () =>
    Effect.gen(function* outsideThePage() {
      const [red, blue] = [brand('a'), brand('b')];
      const request = yield* requestOf([]);
      const core = scriptedCore(
        new Map([
          [keyOf(red), [hit(p1)]],
          [keyOf(blue), [hit(outsider)]],
        ]),
      );
      const hypotheses = yield* readFacetHypotheses({
        counts: [
          termsCount(brandKey, [
            [red, 1],
            [blue, 1],
          ]),
        ],
        dictionary: [entry(brandKey, red), entry(brandKey, blue)],
        page: pageOf([hit(p1)]),
        read: core.read,
        request,
      });
      const groups = Option.getOrThrow(hypotheses);
      expect(groups).toStrictEqual([
        { key: { kind: 'brand' }, kind: 'uncounted', values: [{ value: red }, { value: blue }] },
      ]);
      expect(JSON.stringify(groups)).not.toContain(outsider);
    }),
  );

  it.effect('names no hypothesis at all when a read fails, so no count mixes two snapshots', () =>
    Effect.gen(function* failedRead() {
      const red = brand('a');
      const hypotheses = yield* readFacetHypotheses({
        counts: [termsCount(brandKey, [[red, 1]])],
        dictionary: [entry(brandKey, red)],
        page: pageOf([hit(p1)]),
        read: scriptedCore(new Map()).read,
        request: yield* requestOf([]),
      });
      expect(Option.isNone(hypotheses)).toBe(true);
    }),
  );

  it.effect('reads values of several groups at once within one bound, and answers them in the counted order', () =>
    Effect.gen(function* overlapping() {
      const brands = [brand('a'), brand('b'), brand('c')];
      const categories = [category('a'), category('b'), category('c')];
      const values = [...brands, ...categories];
      const answers = new Map(values.map((value, index) => [keyOf(value), [hit(index % 2 === 0 ? p1 : p2)]]));
      const input = {
        counts: [
          termsCount(
            brandKey,
            brands.map((value) => [value, 1] as const),
          ),
          termsCount(
            categoryKey,
            categories.map((value) => [value, 1] as const),
          ),
        ],
        dictionary: [
          ...brands.map((value) => entry(brandKey, value)),
          ...categories.map((value) => entry(categoryKey, value)),
        ],
        page: pageOf([hit(p1), hit(p2)]),
        request: yield* requestOf([]),
      };
      const alone = yield* readFacetHypotheses({ ...input, read: scriptedCore(answers).read });

      // No read answers before the fourth one started: they are in flight together, over both groups.
      const core = scriptedCore(answers);
      const running = yield* Ref.make(0);
      const fourth = yield* Deferred.make<true>();
      const seen: number[] = [];
      const overlapped = yield* readFacetHypotheses({
        ...input,
        read: (request) =>
          Effect.gen(function* held() {
            const now = yield* Ref.updateAndGet(running, (count) => count + 1);
            seen.push(now);
            if (now === 4) {
              yield* Deferred.succeed(fourth, true);
            }
            yield* Deferred.await(fourth);
            yield* Effect.yieldNow;
            return yield* core.read(request);
          }).pipe(Effect.ensuring(Ref.update(running, (count) => count - 1))),
      });
      expect(overlapped).toStrictEqual(alone);
      expect(Math.max(...seen)).toBe(4);
      expect(core.asked).toHaveLength(values.length);
    }),
  );

  it.effect(`makes at most ${METRIC_FACET_READS_MAXIMUM} reads: a group that does not fit is uncounted, whole`, () =>
    Effect.gen(function* bounded() {
      // 25 evaluable values over three groups: 12 Brands and 12 Categories spend the whole budget, so the colour group
      // that follows them in the counted order is uncounted, whole, even with a single value.
      const brands = Array.from({ length: 12 }, (_, index) => brand(index.toString(16)));
      const categories = Array.from({ length: 12 }, (_, index) => category(index.toString(16)));
      const colourKey = { definitionRef: catalogRef('attribute-definition', id('9')), kind: 'attribute' } as const;
      const colour: DiscoveryFacetValue = { kind: 'text', text: 'red' };
      const answers = new Map([...brands, ...categories, colour].map((value) => [keyOf(value), [hit(p1)]]));
      const core = scriptedCore(answers);
      const hypotheses = yield* readFacetHypotheses({
        counts: [
          termsCount(
            brandKey,
            brands.map((value) => [value, 1] as const),
          ),
          termsCount(
            categoryKey,
            categories.map((value) => [value, 1] as const),
          ),
          termsCount(colourKey, [[colour, 1]]),
        ],
        dictionary: [
          ...brands.map((value) => entry(brandKey, value)),
          ...categories.map((value) => entry(categoryKey, value)),
          entry(colourKey, colour),
        ],
        page: pageOf([hit(p1)]),
        read: core.read,
        request: yield* requestOf([]),
      });
      const groups = Option.getOrThrow(hypotheses);
      expect(groups.map(({ kind }) => kind)).toStrictEqual(['values', 'values', 'uncounted']);
      expect(groups[2]).toStrictEqual({
        key: { definitionRef: colourKey.definitionRef, kind: 'attribute' },
        kind: 'uncounted',
        values: [{ value: colour }],
      });
      expect(core.asked).toHaveLength(METRIC_FACET_READS_MAXIMUM);
    }),
  );
});
