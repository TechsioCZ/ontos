import type { StructuredFixture } from '../support/structured-fixtures.ts';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { structuredFacetUnitKey } from '../../src/search/structured/model.ts';
import type { CompiledStructuredQuery, ResolvedFilter, TsQueryNode } from '../../src/search/structured/model.ts';
import { STRUCTURED_KEY_KIND_NUMBER, structuredSqlList } from '../../src/search/structured/sql/candidates.ts';
import type { StructuredSqlPlan } from '../../src/search/structured/sql/candidates.ts';
import { structuredCountExpressions } from '../../src/search/structured/sql/counts.ts';
import { structuredPageRelations } from '../../src/search/structured/sql/order.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { CORE_SEARCH_TIER_MECHANISMS, coreSearchStructuredCursorAfter } from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
  CoreSearchTierMechanism,
} from '../../src/search/structured/contracts.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';
import {
  availabilityId,
  behaviorCorpus,
  behaviorRequests,
  blue,
  color,
  directId,
  exactId,
  filterTerm,
  generationOne,
  generationOps,
  generationTwo,
  inStock,
  pinId,
  price,
  priceOrder,
  red,
  seededCorpus,
  seededRequests,
  segmentedCorpus,
  size,
  stock,
  structuredFixture,
  structuredTestLayer,
  unknownId,
} from '../support/structured-fixtures.ts';

const ids = ({ hits }: CoreSearchStructuredPage) => hits.map(({ document }) => document.ref.resourceId);
const groupIds = ({ groups }: CoreSearchStructuredPage) =>
  (groups ?? []).map(({ hits }) => hits.map(({ ref }) => ref.resourceId));
// Scope IDs and row handles are allocated by each store, so only their local identity can be compared.
const comparable = ({ basis, hits, next, ...page }: CoreSearchStructuredPage) => ({
  ...page,
  basis: { ...basis, scopeId: 'local' },
  hits: hits.map((hit) => Struct.omit(hit, ['key'])),
  next: next === undefined ? undefined : { ...Struct.omit(next, ['key']), scopeId: 'local' },
});

/** A boost of the named Products. */
const lift = (amount: number, resourceIds: readonly [string, ...string[]]) =>
  ({ amount, kind: 'boost', selector: { kind: 'resources', resourceIds } }) as const;

/** The boosts and buries applied to each hit of a page, by resource id. */
const attributed = ({ hits }: CoreSearchStructuredPage) =>
  Object.fromEntries(hits.map(({ adjustments, document }) => [document.ref.resourceId, adjustments]));

const seedStores = (fixture: StructuredFixture, documents: ReturnType<typeof behaviorCorpus>) =>
  Effect.forEach([fixture.postgres, fixture.memory], ({ projectionStore }) =>
    Effect.gen(function* stageCorpus() {
      const ops = generationOps(fixture, projectionStore, generationOne);
      yield* ops.begin('1');
      const staged = yield* ops.stage(documents);
      yield* ops.activate(staged);
    }),
  );

const comparePages = (
  fixture: StructuredFixture,
  actualRequest: CoreSearchStructuredPageRequestInput,
  oracleRequest: CoreSearchStructuredPageRequestInput,
  remaining: number,
  index: number,
): Effect.Effect<
  readonly string[],
  Effect.Error<ReturnType<StructuredFixture['postgres']['structuredStore']['queryPage']>>
> =>
  Effect.gen(function* compareNext() {
    const { memory, postgres, scope } = fixture;
    expect(remaining).toBeGreaterThan(0);
    const actual = yield* postgres.structuredStore.queryPage(actualRequest, scope);
    const oracle = yield* memory.structuredStore.queryPage(oracleRequest, scope);
    expect(comparable(actual), `request ${index}, ${remaining} pages remaining`).toEqual(comparable(oracle));
    if (actual.next === undefined || oracle.next === undefined) {
      return ids(actual);
    }
    const last = actual.hits.at(-1);
    expect(last).toBeDefined();
    if (last !== undefined) {
      expect(actual.next).toEqual(coreSearchStructuredCursorAfter(actual.basis, last.key));
    }
    const tail = yield* comparePages(
      fixture,
      { ...actualRequest, after: actual.next },
      { ...oracleRequest, after: oracle.next },
      remaining - 1,
      index,
    );
    const seen = [...ids(actual), ...tail];
    expect(new Set(seen).size).toBe(seen.length);
    return seen;
  });

const availabilityMetric = ({ hits }: CoreSearchStructuredPage) =>
  hits.find(({ document }) => document.ref.resourceId === availabilityId)?.metric?.value;
const checkMetric = ({ postgres, requestOf, scope }: StructuredFixture, members: 'all' | 'matching') =>
  Effect.gen(function* scopedMetric() {
    const order = priceOrder('asc', members);
    const matching = (filters: CoreSearchStructuredPageRequestInput['filters']) =>
      postgres.structuredStore.queryPage(requestOf({ filters, order }), scope).pipe(Effect.map(availabilityMetric));
    expect(yield* matching([filterTerm(stock, inStock)])).toBe('100');
    expect(yield* matching([filterTerm(color, blue)])).toBe(members === 'all' ? '100' : '500');
  });
const checkUnknownLast = ({ postgres, requestOf, scope }: StructuredFixture, direction: 'asc' | 'desc') =>
  Effect.gen(function* unknownPrice() {
    const page = yield* postgres.structuredStore.queryPage(requestOf({ order: priceOrder(direction, 'all') }), scope);
    expect(ids(page).at(-1)).toBe(unknownId);
  });

/** A Variant whose label is one sourced value, as Commerce indexes it. */
const sourcedVariant = (key: string, text: string) => ({
  facets: [],
  fields: [
    { role: 'variant-label', source: { fact: key, grants: { display: true, match: true }, revision: '1' }, text },
  ],
  key,
  metrics: [],
});
const statedVariantsId = 'stated-variants';
const statedVariantsHit = ({ hits }: CoreSearchStructuredPage) =>
  hits.find(({ document }) => document.ref.resourceId === statedVariantsId);
/**
 * Tier orders a shop may set other than the Core order, over queries of every lexical mechanism,
 * an exact title, a word start that is also an inflection, a historical code, and a Product whose
 * Variants hold an inflection (a) and the word itself (b). Both stores must rank them alike and
 * state the same reasons.
 */
const reorderedCorpus = ({ product }: StructuredFixture) => [
  product('stated-exact', 'Stěna'),
  product('stated-start', 'Stěnami'),
  product(statedVariantsId, 'Polička', {
    members: [sourcedVariant('stated-variant-a', 'stěnu'), sourcedVariant('stated-variant-b', 'stěna')],
  }),
];
const reorderedPriorities: readonly (readonly CoreSearchTierMechanism[])[] = [
  ['direct', 'synonym', 'exact_title', 'historical_code', 'morphology', 'typo'],
  ['typo', 'morphology', 'synonym', 'historical_code', 'direct', 'exact_title'],
];
const reorderedRequests = ({ lexicalOf, relevance, requestOf }: StructuredFixture) =>
  reorderedPriorities.flatMap((priorities) => [
    ...[
      lexicalOf('sten drzak', { morphology: true }),
      lexicalOf('stěna', { morphology: true }),
      lexicalOf('phnoe', { prefix: false, typo: true }),
      lexicalOf('sofa', { synonym: true }),
    ].map((lexical) => requestOf({ lexical, order: { ...relevance, priorities }, pageSize: 3 })),
    requestOf({
      codes: { compatibility: 'strict', prefix: false, probes: ['OLD-4', 'NEW-5'] },
      lexical: lexicalOf('stěna', { morphology: true }),
      order: { ...relevance, priorities },
      pageSize: 3,
    }),
  ]);

const entry = (term: string) => ({ facet: color, payload: `catalog:${term}`, term });
const fixtureEffect = (
  facetDictionaryBinding?: string,
  profileOptions: { readonly connectorWords?: true; readonly leadingTitle?: true } = {},
) =>
  installSearchTestAuthority().pipe(
    Effect.andThen(
      structuredFixture({
        ...profileOptions,
        facetDictionaryBinding,
        makeCoreSearchProjectionStoreLive,
        makeCoreSearchStructuredStoreLive,
        makeInMemoryCoreSearchProjectionStore,
        makeInMemoryCoreSearchStructuredSearch,
        makeTestDatabaseFromClient,
      }),
    ),
  );

const pricedMember = (key: string, value: string, availability = inStock) =>
  ({
    facets: [{ facet: stock, values: [{ kind: 'term', value: availability }] }],
    fields: [],
    key,
    metrics: [{ key: price, value: { kind: 'known', value } }],
  }) as const;

const colorMember = (key: string) =>
  ({
    facets: [{ facet: color, values: [{ kind: 'term', value: key }] }],
    fields: [{ role: 'variant-label', text: key }],
    key,
    metrics: [],
  }) as const;

const dialect = new PgDialect();
const BufferRowsSchema = Schema.Array(
  Schema.Struct({
    'QUERY PLAN': Schema.Tuple([
      Schema.Struct({
        Plan: Schema.Struct({
          'Shared Hit Blocks': Schema.Number,
          'Shared Read Blocks': Schema.Number,
          'Temp Read Blocks': Schema.Number,
          'Temp Written Blocks': Schema.Number,
        }),
      }),
    ]),
  }),
);

const numberValue = (unitKey: string, value: string) => ({ kind: 'number', unit: unitKey, value }) as const;
const rangeOf = (facet: string, unitKey: string) => ({ facet, kind: 'range', unit: unitKey }) as const;
const atLeastOf = (facet: string, unitKey: string, value: string) =>
  ({ facet, kind: 'range', min: { inclusive: true, value }, unit: unitKey }) as const;
const rangeFilterOf = (facet: string, unitKey: string, value: string): ResolvedFilter => ({
  facet,
  facetUnit: structuredFacetUnitKey(facet, unitKey),
  kind: 'range',
  min: { inclusive: true, value },
  unit: unitKey,
});
const rangeCountOf = (facet: string, unitKey: string, filterIndex: number | null) =>
  ({ facet, facetUnit: structuredFacetUnitKey(facet, unitKey), filterIndex, kind: 'range', unit: unitKey }) as const;
/** A compiled browse in name order: no text, no codes, no candidate query. */
const browseOf = (
  counts: CompiledStructuredQuery['counts'],
  filters: readonly ResolvedFilter[],
  prefilter?: TsQueryNode,
): CompiledStructuredQuery => ({
  counts,
  edges: [],
  filters,
  fingerprint: 'f'.repeat(64),
  leaves: [],
  order: { direction: 'asc', kind: 'name' },
  prefilter,
  queryKey: null,
  scoreQueries: [],
  tierFormulas: [],
});
/** The counts of a page read alone over its relations, rendered with their parameters. */
const countsStatement = (relations: readonly SQL[], expressions: readonly SQL[]) =>
  dialect.sqlToQuery(sql`with ${structuredSqlList(relations)} select ${structuredSqlList(expressions)}`);

it.layer(structuredTestLayer, { excludeTestServices: true })('structured PostgreSQL differential', (suite) => {
  suite.effect('matches every word of a connector-joined title the same way in both stores', () =>
    Effect.gen(function* connectorWords() {
      const fixture = yield* fixtureEffect(undefined, { connectorWords: true });
      const { lexicalOf, memory, postgres, product, relevance, requestOf, scope } = fixture;
      yield* seedStores(fixture, [
        product('c1', 'Mikiny/svetry'),
        product('c2', 'Hi-Fi'),
        product('c3', 'Papíry A4/A5'),
        product('c4', 'Routery 4G/LTE'),
        product('c5', 'Pneumatiky 205/55 R16'),
        product('c6', 'Viz https://example.com/svetry-a-mikiny'),
        product('c7', 'Držák/stěnu'),
      ]);
      const cases = [
        ['svetry', {}, ['c1']],
        ['mikiny svetry', {}, ['c1']],
        ['mikiny/svetry', {}, ['c1']],
        ['svetry/mikiny', {}, []],
        ['fi', {}, ['c2']],
        ['a5', {}, ['c3']],
        ['lte', {}, ['c4']],
        ['55', {}, ['c5']],
        ['example', {}, []],
        ['stena', { morphology: true }, ['c7']],
        ['svetyr', { typo: true }, ['c1']],
      ] as const;
      for (const [query, options, expected] of cases) {
        const request = requestOf({ lexical: lexicalOf(query, { ...options, prefix: false }), order: relevance });
        const actual = yield* postgres.structuredStore.queryPage(request, scope);
        expect(comparable(actual), query).toEqual(comparable(yield* memory.structuredStore.queryPage(request, scope)));
        expect(ids(actual), query).toEqual(expected);
      }
    }),
  );

  suite.effect('ranks a leading title first inside its tier the same way in both stores', () =>
    Effect.gen(function* leadingTitle() {
      const fixture = yield* fixtureEffect(undefined, { connectorWords: true, leadingTitle: true });
      const { lexicalOf, memory, postgres, product, relevance, requestOf, scope } = fixture;
      yield* seedStores(fixture, [
        product('c1', 'Barové židle'),
        product('c2', 'Dětské židle'),
        product('c3', 'Židle kancelářské'),
        product('c4', 'Židle'),
        product('c5', 'Židlemi židle'),
        product('c6', 'Mikiny/svetry dětské'),
        product('c7', 'Dětské svetry'),
        product('c8', 'Svetry/mikiny'),
      ]);
      const cases = [
        ['židle', { prefix: false }, ['c4', 'c3', 'c1', 'c2', 'c5']],
        ['židle', { prefix: true }, ['c4', 'c3', 'c5', 'c1', 'c2']],
        ['svetry', { prefix: false }, ['c8', 'c7', 'c6']],
        ['mikiny', { prefix: false }, ['c6', 'c8']],
      ] as const;
      for (const [query, options, expected] of cases) {
        const request = requestOf({ lexical: lexicalOf(query, options), order: relevance });
        const actual = yield* postgres.structuredStore.queryPage(request, scope);
        expect(comparable(actual), query).toEqual(comparable(yield* memory.structuredStore.queryPage(request, scope)));
        expect(ids(actual), query).toEqual(expected);
      }
    }),
  );

  suite.effect('reads a group page in the snapshot of the page the same way in both stores', () =>
    Effect.gen(function* groupPages() {
      const fixture = yield* fixtureEffect(undefined, { connectorWords: true, leadingTitle: true });
      const { lexicalOf, memory, postgres, product, relevance, requestOf, scope, unit } = fixture;
      yield* seedStores(fixture, [
        product('c1', 'Barové židle'),
        product('c2', 'Židle kancelářské'),
        product('c3', 'Mikiny/svetry'),
        product('c4', 'Pouzdra na telefony'),
      ]);
      const cases = [
        ['židle', { prefix: true }, ['c2', 'c1']],
        ['svetyr', { prefix: false, typo: true }, ['c3']],
        ['pouzdar telefony', { prefix: false, typo: true }, ['c4']],
        ['chybi', { prefix: false }, []],
      ] as const;
      for (const [query, options, expected] of cases) {
        const lexical = lexicalOf(query, options);
        const request = requestOf({ include: { matchedMembers: 0, total: false }, lexical, order: relevance });
        // The page's own unit read again as a group: the group page is the page's documents, at its own size.
        const group = {
          binding: request.binding,
          lexical,
          order: relevance,
          pageSize: 1,
          profileFingerprint: request.profileFingerprint,
          unit,
        };
        const actual = yield* postgres.structuredStore.queryPage(request, scope, undefined, [group]);
        const oracle = yield* memory.structuredStore.queryPage(request, scope, undefined, [group]);
        expect(groupIds(actual), query).toEqual(groupIds(oracle));
        expect(groupIds(actual), query).toEqual([expected.slice(0, 1)]);
        expect(ids(actual), query).toEqual(expected);
        expect(actual.groups?.[0]?.hits, query).toEqual(actual.hits.slice(0, 1).map(({ document }) => document));
      }
    }),
  );

  suite.effect('reads a group that requires page entries only among documents the page holds, in both stores', () =>
    Effect.gen(function* requiredEntries() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, memory, postgres, product, relevance, requestOf, requiring, scope } = fixture;
      const shown = 'p-shown';
      const other = 'p-other';
      // The page's scope holds two Products; `p-hidden` is in no generation this reader is served.
      yield* seedStores(fixture, [product(shown, 'Lampa'), product(other, 'Stůl')]);
      const requires = (resourceId: string, title: string, required: readonly string[]) =>
        product(resourceId, title, { requiredResourceIds: required });
      // `g-hidden` would rank first (an exact title) and `g-kabal` would take one of the six typo terms of `kabel`.
      const group = [
        requires('g-hidden', 'Židle', ['p-hidden']),
        requires('g-shown', 'Židle stará', [shown]),
        requires('g-both', 'Židle nová', [shown, other]),
        product('g-free', 'Židle levná'),
        requires('g-kabal', 'Kabal', ['p-hidden']),
        ...['Kabek', 'Kabem', 'Kaben', 'Kaber', 'Kabes', 'Kabet'].map((title) => product(`g-${title}`, title)),
      ];
      yield* Effect.forEach([postgres, memory], ({ projectionStore }) =>
        Effect.gen(function* stageGroup() {
          const ops = generationOps({ ...fixture, unit: requiring.unit }, projectionStore, generationTwo);
          yield* ops.begin('1');
          yield* ops.activate(yield* ops.stage(group));
        }),
      );
      const read = (query: string, pageSize: number, typo: boolean, approved?: readonly string[]) =>
        Effect.gen(function* readBeside() {
          const lexical = lexicalOf(query, { prefix: false, typo });
          const request = requestOf({ include: { matchedMembers: 0, total: false }, lexical, order: relevance });
          const groups = [{ binding: request.binding, lexical, order: relevance, pageSize, ...requiring }];
          const constraint =
            approved === undefined
              ? undefined
              : {
                  activeGenerationKey: generationOne,
                  activeRevision: '1',
                  invalidationRevision: '0',
                  publishedResourceIds: [other, shown],
                  resourceIds: approved,
                };
          const actual = yield* postgres.structuredStore.queryPage(request, scope, constraint, groups);
          const oracle = yield* memory.structuredStore.queryPage(request, scope, constraint, groups);
          expect(groupIds(actual), query).toEqual(groupIds(oracle));
          return groupIds(actual)[0] ?? [];
        });
      // The withheld document takes no slot: the next ones fill the limit, before and under a read constraint.
      const ranked = yield* read('židle', 24, false);
      expect(ranked.toSorted()).toEqual(['g-both', 'g-free', 'g-shown']);
      expect(yield* read('židle', 2, false)).toEqual(ranked.slice(0, 2));
      expect(yield* read('židle', 24, false, [other])).toEqual(['g-free']);
      // Its words are no typo term, so `kabet` keeps its place among the six.
      expect((yield* read('kabel', 24, true)).toSorted()).toEqual(
        ['Kabek', 'Kabem', 'Kaben', 'Kaber', 'Kabes', 'Kabet'].map((title) => `g-${title}`),
      );
      // A unit that requires page entries is never read as the page.
      const asPage = requestOf({ ...requiring, include: { matchedMembers: 0, total: false } });
      for (const store of [postgres, memory]) {
        expect(
          Schema.is(CoreSearchProjectionInvalid)(yield* Effect.flip(store.structuredStore.queryPage(asPage, scope))),
        ).toBe(true);
      }
    }),
  );

  suite.effect('withholds the documents requiring a withheld resource before the limit, in both stores', () =>
    Effect.gen(function* withheldEntries() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, memory, postgres, product, relevance, requestOf, requiring, scope, unit } = fixture;
      const shown = 'p-shown';
      const other = 'p-other';
      yield* seedStores(fixture, [product(shown, 'Lampa'), product(other, 'Stůl')]);
      const requires = (resourceId: string, title: string, required: readonly string[]) =>
        product(resourceId, title, { requiredResourceIds: required });
      // `g-shown` ranks first (an exact title): withheld, it must leave its slot to the next document.
      const group = [
        requires('g-shown', 'Židle', [shown]),
        requires('g-other', 'Židle stará', [other]),
        requires('g-both', 'Židle nová', [shown, other]),
        product('g-free', 'Židle levná'),
      ];
      yield* Effect.forEach([postgres, memory], ({ projectionStore }) =>
        Effect.gen(function* stageGroup() {
          const ops = generationOps({ ...fixture, unit: requiring.unit }, projectionStore, generationTwo);
          yield* ops.begin('1');
          yield* ops.activate(yield* ops.stage(group));
        }),
      );
      const lexical = lexicalOf('židle', { prefix: false, typo: false });
      const request = requestOf({ include: { matchedMembers: 0, total: false }, lexical, order: relevance });
      const groupOf = (pageSize: number, withheld?: readonly [string, ...string[]]) => {
        const base = { binding: request.binding, lexical, order: relevance, pageSize, ...requiring };
        return withheld === undefined ? base : { ...base, withheld };
      };
      const read = (pageSize: number, withheld?: readonly [string, ...string[]], approved?: readonly string[]) =>
        Effect.gen(function* readBeside() {
          const constraint =
            approved === undefined
              ? undefined
              : {
                  activeGenerationKey: generationOne,
                  activeRevision: '1',
                  invalidationRevision: '0',
                  publishedResourceIds: [other, shown],
                  resourceIds: approved,
                };
          const groups = [groupOf(pageSize, withheld)];
          const actual = yield* postgres.structuredStore.queryPage(request, scope, constraint, groups);
          const oracle = yield* memory.structuredStore.queryPage(request, scope, constraint, groups);
          expect(groupIds(actual)).toEqual(groupIds(oracle));
          return groupIds(actual)[0] ?? [];
        });
      const everything = yield* read(24);
      expect(everything.toSorted()).toEqual(['g-both', 'g-free', 'g-other', 'g-shown']);
      // A document requiring a withheld id is no candidate; one requiring it among others neither.
      const kept = yield* read(24, [shown]);
      expect(kept.toSorted()).toEqual(['g-free', 'g-other']);
      expect(yield* read(1, [shown])).toEqual(kept.slice(0, 1));
      expect(yield* read(24, [shown, other])).toEqual(['g-free']);
      // An id the page's scope does not hold withholds nothing more; under a read constraint both rules hold.
      expect(yield* read(24, ['p-absent'])).toEqual(everything);
      expect(yield* read(24, [shown], [shown])).toEqual(['g-free']);
      // Only a unit that requires page entries withholds: any other group unit refuses the request in both stores.
      const plain = { ...groupOf(2, [shown]), profileFingerprint: request.profileFingerprint, unit };
      for (const store of [postgres, memory]) {
        expect(
          Schema.is(CoreSearchProjectionInvalid)(
            yield* Effect.flip(store.structuredStore.queryPage(request, scope, undefined, [plain])),
          ),
        ).toBe(true);
      }
    }),
  );

  suite.effect('checks sibling text beyond the returned member cap even when Product text wins the first slot', () =>
    Effect.gen(function* siblingEvidence() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, memory, postgres, product, requestOf, scope } = fixture;
      yield* seedStores(fixture, [
        product('mixed', 'Blue shirt', {
          codes: [{ kind: 'sku', member: red, state: 'current', target: red, value: 'BLUE' }],
          members: [colorMember(red), colorMember(blue)],
        }),
      ]);
      for (const compatibility of ['broad', 'strict'] as const) {
        for (const filtered of [false, true]) {
          const request = requestOf({
            codes: { compatibility, prefix: false, probes: ['BLUE'] },
            filters: filtered ? [filterTerm(color, red)] : [],
            include: { matchedMembers: 1, total: true },
            lexical: lexicalOf(blue),
          });
          const actual = yield* postgres.structuredStore.queryPage(request, scope);
          const expected = yield* memory.structuredStore.queryPage(request, scope);
          expect(comparable(actual)).toEqual(comparable(expected));
          expect(actual.hits[0]?.matchedMembers).toEqual([red]);
          expect(actual.hits[0]?.hasCompetingMemberText).toBe(filtered ? undefined : true);
        }
      }
    }),
  );

  suite.effect('attributes the boosts and buries of each hit the same way in both stores, only when asked', () =>
    Effect.gen(function* rankAttribution() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, memory, postgres, product, relevance, requestOf, scope } = fixture;
      yield* seedStores(fixture, [
        product('two-variants', 'Shirt one', { members: [colorMember(red), colorMember(blue)] }),
        product('blue-only', 'Shirt two', { members: [colorMember(blue)] }),
        product('boosted-buried', 'Shirt three', { members: [colorMember(red)] }),
        product('coded', 'Lamp', { codes: [{ kind: 'sku', state: 'current', target: 'coded', value: 'SHIRT' }] }),
        product('retired', 'Desk', {
          codes: [{ kind: 'sku', state: 'historical', target: 'retired', value: 'SHIRT' }],
        }),
        product('prefixed', 'Chair', {
          codes: [{ kind: 'sku', state: 'current', target: 'prefixed', value: 'SHIRT9' }],
        }),
      ]);
      const exact = { compatibility: 'strict', prefix: false, probes: ['SHIRT'] } as const;
      const adjusted = [
        { amount: 500, kind: 'boost', selector: { facet: color, kind: 'term', value: red } },
        lift(300, ['coded', 'boosted-buried', 'retired']),
        { amount: 100, kind: 'bury', selector: { kind: 'resources', resourceIds: ['boosted-buried', 'blue-only'] } },
      ] as const;
      const cases = [
        // The protected code hit ranks without adjustments, the historical code hit with them; one hit has a boost
        // and a bury at once.
        {
          adjustments: adjusted,
          codes: exact,
          expected: { 'blue-only': [2], 'boosted-buried': [0, 1, 2], coded: [], retired: [1], 'two-variants': [0] },
          filters: [],
          pinned: [],
        },
        // Blue leaves the two-Variant shirt only its blue Variant: the red boost no longer applies to it.
        {
          adjustments: adjusted,
          codes: exact,
          expected: { 'blue-only': [2], 'two-variants': [] },
          filters: [filterTerm(color, blue)],
          pinned: [],
        },
        // A boost applies to a pinned hit, which its pin still orders; two full boosts clamp away a small bury.
        {
          adjustments: [
            { kind: 'pin', order: 0, resourceId: 'blue-only' },
            lift(1_000_000, ['blue-only', 'boosted-buried']),
            { amount: 1_000_000, kind: 'boost', selector: { facet: color, kind: 'term', value: red } },
            { amount: 10, kind: 'bury', selector: { kind: 'resources', resourceIds: ['boosted-buried'] } },
          ],
          codes: exact,
          expected: {
            'blue-only': [1],
            'boosted-buried': [1, 2, 3],
            coded: [],
            retired: [],
            'two-variants': [2],
          },
          filters: [],
          pinned: ['blue-only'],
        },
        // A code the query only starts is an ordinary hit: its boost applies, the exact code's does not.
        {
          adjustments: [lift(200, ['prefixed', 'coded'])],
          codes: { ...exact, prefix: true },
          expected: {
            'blue-only': [],
            'boosted-buried': [],
            coded: [],
            prefixed: [0],
            retired: [],
            'two-variants': [],
          },
          filters: [],
          pinned: [],
        },
      ] as const;
      for (const { adjustments, codes, expected, filters, pinned } of cases) {
        const shopper = requestOf({
          codes,
          filters,
          lexical: lexicalOf('shirt'),
          order: { ...relevance, adjustments },
        });
        const explanation = { ...shopper, include: { ...shopper.include, adjustments: true } } as const;
        const actual = yield* postgres.structuredStore.queryPage(explanation, scope);
        const oracle = yield* memory.structuredStore.queryPage(explanation, scope);
        expect(comparable(actual)).toEqual(comparable(oracle));
        expect(attributed(actual)).toEqual(expected);
        expect(
          actual.hits.flatMap(({ document, pinned: isPinned }) => (isPinned ? [document.ref.resourceId] : [])),
        ).toEqual(pinned);
        // A read that does not ask is the same page without any attribution.
        const plain = yield* postgres.structuredStore.queryPage(shopper, scope);
        expect(plain.hits.some((hit) => 'adjustments' in hit)).toBe(false);
        expect(comparable(plain)).toEqual(
          comparable({ ...actual, hits: actual.hits.map((hit) => Struct.omit(hit, ['adjustments'])) }),
        );
      }
    }),
  );

  suite.effect('fences the dictionary and filtered counts on the exact active public resource set', () =>
    Effect.gen(function* constrainedCorpus() {
      const binding = 'b'.repeat(64);
      const fixture = yield* fixtureEffect(binding);
      const { postgres, product, requestOf, scope, unit } = fixture;
      const { projectionStore, structuredStore } = postgres;
      const colored = (id: string, term: string) =>
        product(id, 'Shirt', {
          facetDictionary: { binding, entries: [entry(term)] },
          facets: [{ facet: color, values: [{ kind: 'term', value: term }] }],
        });
      const first = 'item,blue';
      const second = 'item"red';
      const active = generationOps(fixture, projectionStore, generationOne);
      yield* active.begin('1');
      yield* active.activate(yield* active.stage([colored(first, blue), colored(second, red)]));
      const staging = generationOps(fixture, projectionStore, generationTwo, { active: '1', invalidation: '0' });
      yield* staging.begin('2');
      yield* staging.stage([colored('staged', blue)]);

      const request = requestOf({
        counts: [{ facet: color, kind: 'terms', limit: 10 }],
        filters: [filterTerm(color, blue)],
      });
      const dictionary = { binding, profileFingerprint: request.profileFingerprint, unit };
      const approved = {
        activeGenerationKey: generationOne,
        activeRevision: '1',
        invalidationRevision: '0',
        publishedResourceIds: [first, second],
        resourceIds: [second, first],
      };
      const page = yield* structuredStore.queryPage(request, scope, approved);
      const indexed = yield* structuredStore.readFacetDictionary(dictionary, scope, approved);
      expect(ids(page)).toEqual([first]);
      expect(indexed.entries).toEqual([entry(blue), entry(red)]);
      expect(indexed.basis).toEqual(Struct.omit(page.basis, ['fingerprint']));
      expect(page.counts).toEqual([
        {
          facet: color,
          kind: 'terms',
          values: [
            { count: 2, value: red },
            { count: 1, value: blue },
          ],
        },
      ]);

      // The second resource is absent from the hits but contributes to the vocabulary and prospective counts.
      const subset = { ...approved, resourceIds: [first] };
      const restricted = yield* structuredStore.queryPage(request, scope, subset);
      expect(restricted.counts).toEqual([{ facet: color, kind: 'terms', values: [{ count: 1, value: blue }] }]);
      expect((yield* structuredStore.readFacetDictionary(dictionary, scope, subset)).entries).toEqual([entry(blue)]);
      const empty = { ...approved, resourceIds: [] };
      const none = yield* structuredStore.queryPage(request, scope, empty);
      expect(none.hits).toEqual([]);
      expect(none.total).toBe(0);
      expect(none.counts).toEqual([{ facet: color, kind: 'terms', values: [] }]);
      expect((yield* structuredStore.readFacetDictionary(dictionary, scope, empty)).entries).toEqual([]);
      expect(
        (yield* structuredStore.readFacetDictionary({ ...dictionary, binding: 'c'.repeat(64) }, scope, empty)).entries,
      ).toBeNull();

      const missingInventory = { ...approved };
      Reflect.deleteProperty(missingInventory, 'publishedResourceIds');
      for (const constraint of [
        missingInventory,
        { ...empty, publishedResourceIds: [] },
        { ...subset, publishedResourceIds: [first] },
        { ...approved, publishedResourceIds: [first, second, 'staged'] },
        { ...approved, publishedResourceIds: [first, second, first] },
        { ...approved, resourceIds: [''] },
        { ...approved, resourceIds: [first, second, 'staged'] },
        { ...approved, resourceIds: [first, 'staged'] },
        { ...approved, resourceIds: [first, first] },
        { ...approved, activeGenerationKey: generationTwo },
        { ...approved, activeRevision: '2' },
        { ...approved, invalidationRevision: '1' },
      ]) {
        const pageError = yield* Effect.flip(structuredStore.queryPage(request, scope, constraint));
        const dictionaryError = yield* Effect.flip(structuredStore.readFacetDictionary(dictionary, scope, constraint));
        expect(Schema.is(CoreSearchProjectionUnavailable)(pageError)).toBe(true);
        expect(Schema.is(CoreSearchProjectionUnavailable)(dictionaryError)).toBe(true);
      }
    }),
  );

  suite.effect('limits public discovery before typo expansion, code matching and name pagination', () =>
    Effect.gen(function* authorizedCorpus() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, postgres, product, requestOf, scope } = fixture;
      const { projectionStore, structuredStore } = postgres;
      const coded = (target: string, title: string) =>
        product(target, title, {
          codes: [{ kind: 'sku', state: 'current', target, value: 'AB-12' }],
        });
      // Six equally close, earlier terms exhaust the typo budget if the hidden row participates.
      const active = generationOps(fixture, projectionStore, generationOne);
      yield* active.begin('1');
      yield* active.activate(
        yield* active.stage([
          coded('hidden', 'drzaa drzab drzac drzad drzae drzaf'),
          coded('visible', 'drzak'),
          product('anchor', 'Alpha'),
        ]),
      );
      const approved = {
        activeGenerationKey: generationOne,
        activeRevision: '1',
        invalidationRevision: '0',
        publishedResourceIds: ['visible', 'hidden', 'anchor'],
        resourceIds: ['visible', 'anchor'],
      };
      const typo = requestOf({ lexical: lexicalOf('drzaj', { prefix: false, typo: true }) });
      expect(ids(yield* structuredStore.queryPage(typo, scope))).toEqual(['hidden']);
      expect(ids(yield* structuredStore.queryPage(typo, scope, approved))).toEqual(['visible']);
      for (const prefix of [false, true]) {
        const request = requestOf({ codes: { compatibility: 'strict', prefix, probes: [prefix ? 'AB-1' : 'AB-12'] } });
        expect(ids(yield* structuredStore.queryPage(request, scope, approved))).toEqual(['visible']);
      }
      const browse = requestOf({ pageSize: 1 });
      const first = yield* structuredStore.queryPage(browse, scope, approved);
      expect(ids(first)).toEqual(['anchor']);
      expect(first.total).toBe(2);
      expect(first.next).toBeDefined();
      if (first.next !== undefined) {
        const continuation = { ...browse, after: first.next };
        const last = yield* structuredStore.queryPage(continuation, scope, {
          ...approved,
          resourceIds: ['anchor', 'visible'],
        });
        expect(ids(last)).toEqual(['visible']);
        expect(last.next).toBeUndefined();
        const changed = { ...approved, resourceIds: ['anchor', 'hidden'] };
        const error = yield* Effect.flip(structuredStore.queryPage(continuation, scope, changed));
        expect(Schema.is(CoreSearchProjectionInvalid)(error)).toBe(true);
      }
    }),
  );

  suite.effect('publishes the matching facet dictionary with the page, never the staged or deleted vocabulary', () =>
    Effect.gen(function* facetGenerations() {
      const binding = 'b'.repeat(64);
      const fixture = yield* fixtureEffect(binding);
      const { context, memory, postgres, product, requestOf, scope, unit } = fixture;
      const colored = (term: string, version: string) =>
        product(
          'shirt',
          'Shirt',
          {
            facetDictionary: { binding, entries: [entry(term)] },
            facets: [{ facet: color, values: [{ kind: 'term', value: term }] }],
          },
          version,
        );
      const request = requestOf({ counts: [{ facet: color, kind: 'terms', limit: 10 }] });
      const dictionary = { binding, profileFingerprint: request.profileFingerprint, unit };
      yield* seedStores(fixture, [colored(blue, '1')]);
      for (const { projectionStore, structuredStore } of [postgres, memory]) {
        const check = (term: string) =>
          Effect.gen(function* checkPublished() {
            const indexed = yield* structuredStore.readFacetDictionary(dictionary, scope);
            const page = yield* structuredStore.queryPage(request, scope);
            expect(indexed.entries).toEqual([entry(term)]);
            expect(indexed.basis).toEqual(Struct.omit(page.basis, ['fingerprint']));
            expect(page.counts).toEqual([{ facet: color, kind: 'terms', values: [{ count: 1, value: term }] }]);
            expect((yield* projectionStore.readGenerationForWorker(unit, context)).facetDictionaryBinding).toBe(
              binding,
            );
          });
        const replacement = generationOps(fixture, projectionStore, generationTwo, { active: '1', invalidation: '0' });
        yield* replacement.begin('2');
        const next = colored(red, '2');
        const staged = yield* replacement.stage([next]);
        yield* check(blue);
        yield* replacement.activate(staged);
        yield* check(red);
        const mismatched = yield* structuredStore.readFacetDictionary(
          { ...dictionary, binding: 'c'.repeat(64) },
          scope,
        );
        expect(mismatched.entries).toBeNull();
        yield* projectionStore.applyChange(
          {
            changeKey: 'withdraw-shirt',
            mutation: {
              kind: 'delete',
              projection: unit.projection,
              projectionVersion: '3',
              ref: next.ref,
            },
          },
          context,
        );
        const refused = yield* Effect.flip(structuredStore.readFacetDictionary(dictionary, scope));
        expect(Schema.is(CoreSearchProjectionUnavailable)(refused)).toBe(true);
        yield* generationOps(fixture, projectionStore, generationTwo, { active: '3', invalidation: '1' }).checkpoint();
        expect((yield* structuredStore.readFacetDictionary(dictionary, scope)).entries).toEqual([]);
      }
    }),
  );

  suite.effect('reads range counts that share an own filter bit the same way in both stores', () =>
    Effect.gen(function* groupedRangeCounts() {
      const fixture = yield* fixtureEffect();
      const { memory, postgres, product, requestOf, scope } = fixture;
      const length = 'length';
      const weight = 'weight';
      type FacetInput = CoreSearchStructuredDocumentInput['facets'][number];
      /** One facet in two units: [value in the first unit, value in the second]. */
      const inUnits = (facet: string, [first, second]: readonly [string, string], values: readonly [string, string]) =>
        ({
          facet,
          values: [numberValue(first, values[0]), numberValue(second, values[1])],
        }) as const satisfies FacetInput;
      const measured = (
        key: string,
        values: { readonly length?: readonly [string, string]; readonly weight?: readonly [string, string] },
        priceValue: string | null,
      ): CoreSearchStructuredDocumentInput['members'][number] => {
        const facets: FacetInput[] = [
          { facet: color, values: [{ kind: 'term', value: key.endsWith('r') ? red : blue }] },
        ];
        if (values.length !== undefined) {
          facets.push(inUnits(length, ['cm', 'mm'], values.length));
        }
        if (values.weight !== undefined) {
          facets.push(inUnits(weight, ['kg', 'g'], values.weight));
        }
        return {
          facets,
          fields: [],
          key,
          metrics: [
            { key: price, value: priceValue === null ? { kind: 'unknown' } : { kind: 'known', value: priceValue } },
          ],
        };
      };
      yield* seedStores(fixture, [
        product('a', 'Alfa', {
          members: [
            measured('a1r', { length: ['10', '100'], weight: ['2', '2000'] }, '50'),
            measured('a2b', { length: ['20', '200'], weight: ['4', '4000'] }, '500'),
          ],
        }),
        // Only one Variant carries a weight.
        product('b', 'Beta', {
          members: [
            measured('b1r', { length: ['5', '50'] }, '120'),
            measured('b2b', { length: ['30', '300'], weight: ['8', '8000'] }, null),
          ],
        }),
        // A product-level length on every path and Variant weights.
        product('c', 'Gama', {
          facets: [inUnits(length, ['cm', 'mm'], ['15', '150'])],
          members: [measured('c1r', { weight: ['1', '1000'] }, '80'), measured('c2b', { weight: ['6', '6000'] }, '90')],
        }),
        product('d', 'Delta'),
      ]);
      const allUnits = [rangeOf(length, 'cm'), rangeOf(length, 'mm'), rangeOf(weight, 'kg'), rangeOf(weight, 'g')];
      const matching = {
        kind: 'metric-range',
        max: { inclusive: true, value: '200' },
        members: 'matching',
        metric: price,
      } as const;
      const fixed = {
        kind: 'metric-range',
        members: 'all',
        metric: price,
        min: { inclusive: true, value: '60' },
      } as const;
      const requests: readonly CoreSearchStructuredPageRequestInput[] = [
        // No range facet filtered: every count shares one pass.
        requestOf({ counts: allUnits }),
        requestOf({ counts: allUnits, filters: [filterTerm(color, red)] }),
        // One filtered, the other not.
        requestOf({ counts: [rangeOf(length, 'cm'), rangeOf(weight, 'kg')], filters: [atLeastOf(length, 'cm', '12')] }),
        // Both filtered, in one unit and in two units each.
        requestOf({
          counts: [rangeOf(length, 'cm'), rangeOf(weight, 'kg')],
          filters: [atLeastOf(length, 'cm', '12'), atLeastOf(weight, 'kg', '3')],
        }),
        requestOf({ counts: allUnits, filters: [atLeastOf(length, 'cm', '12'), atLeastOf(weight, 'kg', '3')] }),
        // One attribute in two units, unfiltered and filtered in one of them.
        requestOf({ counts: [rangeOf(length, 'cm'), rangeOf(length, 'mm')] }),
        requestOf({
          counts: [rangeOf(length, 'cm'), rangeOf(length, 'mm')],
          filters: [atLeastOf(length, 'mm', '150')],
        }),
        // Metric filters beside the shared counts: a matching one folds over the lifted paths.
        requestOf({ counts: allUnits, filters: [matching] }),
        requestOf({ counts: allUnits, filters: [fixed, filterTerm(color, blue)] }),
        // A bucketed count beside two shared ones, and an empty population.
        requestOf({
          counts: [rangeOf(length, 'mm'), { ...rangeOf(length, 'cm'), buckets: ['12'] }, rangeOf(weight, 'g')],
        }),
        requestOf({ counts: allUnits, filters: [atLeastOf(length, 'cm', '1000')] }),
      ];
      yield* Effect.forEach(requests, (request, index) => comparePages(fixture, request, request, 2, index), {
        concurrency: 1,
      });
      // Without any filter every product with a value counts: lengths 5 to 30 cm, weights 1 to 8 kg.
      const [first] = requests;
      if (first !== undefined) {
        const { counts } = yield* postgres.structuredStore.queryPage(first, scope);
        expect(counts).toEqual((yield* memory.structuredStore.queryPage(first, scope)).counts);
        expect(counts).toEqual([
          { facet: length, kind: 'range', max: '30', min: '5', unit: 'cm' },
          { facet: length, kind: 'range', max: '300', min: '50', unit: 'mm' },
          { facet: weight, kind: 'range', max: '8', min: '1', unit: 'kg' },
          { facet: weight, kind: 'range', max: '8000', min: '1000', unit: 'g' },
        ]);
      }
    }),
  );

  suite.effect('reads no more buffers for a listing with two filtered range facets than one pass per count', () =>
    Effect.gen(function* rangeCountBuffers() {
      const fixture = yield* fixtureEffect();
      const { admin, postgres, product, unit } = fixture;
      const length = 'length';
      const weight = 'weight';
      const variant = (key: string, centimetres: number, kilograms: number) =>
        ({
          facets: [
            {
              facet: length,
              values: [
                { kind: 'number', unit: 'cm', value: String(centimetres) },
                { kind: 'number', unit: 'mm', value: String(centimetres * 10) },
              ],
            },
            {
              facet: weight,
              values: [
                { kind: 'number', unit: 'kg', value: String(kilograms) },
                { kind: 'number', unit: 'g', value: String(kilograms * 1000) },
              ],
            },
          ],
          fields: [],
          key,
          metrics: [{ key: price, value: { kind: 'known', value: String(100 + kilograms) } }],
        }) as const;
      const ops = generationOps(fixture, postgres.projectionStore, generationOne);
      yield* ops.begin('1');
      yield* ops.activate(
        yield* ops.stage(
          Array.from({ length: 300 }, (_, index) =>
            product(`p${String(index)}`, `Product ${String(index)}`, {
              members: [0, 1, 2].map((offset) =>
                variant(
                  `p${String(index)}-${String(offset)}`,
                  1 + ((index * 7 + offset * 13) % 97),
                  1 + ((index + offset) % 23),
                ),
              ),
            }),
          ),
        ),
      );
      const [scopeRow] = yield* admin.unsafe<{ scope_id: string }>(
        'select scope_id::text as scope_id from core.search_structured_scopes where tenant_id = $1::uuid',
        [unit.tenantId],
      );
      const scopeId = scopeRow?.scope_id ?? (yield* Effect.die('the generation has a structured scope'));
      const keyRows = yield* admin.unsafe<{ facet_key: string; key_id: number; unit_key: string }>(
        'select facet_key, unit_key, key_id from core.search_structured_keys where tenant_id = $1::uuid and scope_id = $2::bigint and kind = $3::smallint',
        [unit.tenantId, scopeId, STRUCTURED_KEY_KIND_NUMBER],
      );
      const numberKeyIds = new Map(
        keyRows.map((row) => [structuredFacetUnitKey(row.facet_key, row.unit_key), row.key_id]),
      );
      // The listing: length and weight filtered in cm and kg, each counted in both of its units.
      const filters = [rangeFilterOf(length, 'cm', '20'), rangeFilterOf(weight, 'kg', '5')];
      const counts = [
        rangeCountOf(length, 'cm', 0),
        rangeCountOf(length, 'mm', 0),
        rangeCountOf(weight, 'kg', 1),
        rangeCountOf(weight, 'g', 1),
      ];
      const planOf = (planCounts: CompiledStructuredQuery['counts']): StructuredSqlPlan => {
        const compiled = browseOf(planCounts, filters);
        return {
          compiled,
          exactTitle: true,
          numberKeyIds,
          prefilter: compiled.prefilter,
          scope: { scopeId, tenantId: unit.tenantId },
          termKeyIds: new Map(),
          window: { include: { matchedMembers: 0, total: false }, pageSize: 24 },
        };
      };
      // Before: the same page relations (the same doc, paths and summary lookups), every range count in a pass of its own as each count alone does; the unread rv relations are never executed.
      const full = planOf(counts);
      const beforeExpressions = counts.map((count) => structuredCountExpressions(planOf([count]))[0] ?? sql`null`);
      const before = countsStatement(structuredPageRelations(full), beforeExpressions);
      // After: each facet's two units share their filter's lifted pass, cm and mm in rv0 and kg and g in rv1.
      const after = countsStatement(structuredPageRelations(full), structuredCountExpressions(full));
      expect(after.sql).toContain('rv0 as (');
      expect(after.sql).toContain('rv1 as (');
      expect(dialect.sqlToQuery(sql`select ${structuredSqlList(beforeExpressions)}`).sql).not.toContain('rv0');
      // The same answers, column by column.
      const [beforeRow] = yield* admin.unsafe(before.sql, before.params);
      const [afterRow] = yield* admin.unsafe(after.sql, after.params);
      expect(afterRow).toEqual(beforeRow);
      const buffersOf = (statement: { readonly params: readonly unknown[]; readonly sql: string }) =>
        Effect.gen(function* explainCounts() {
          const rows = yield* admin.unsafe(
            `explain (analyze, buffers, format json) ${statement.sql}`,
            statement.params,
          );
          const [row] = yield* Schema.decodeUnknownEffect(BufferRowsSchema)(rows);
          const plan = row?.['QUERY PLAN'][0].Plan ?? (yield* Effect.die('EXPLAIN answered no plan'));
          return {
            blocks:
              plan['Shared Hit Blocks'] +
              plan['Shared Read Blocks'] +
              plan['Temp Read Blocks'] +
              plan['Temp Written Blocks'],
            rows,
          };
        });
      const beforeBuffers = yield* buffersOf(before);
      const afterBuffers = yield* buffersOf(after);
      const planText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      yield* Effect.logInfo('range counts, one pass per count (before)', yield* planText(beforeBuffers.rows));
      yield* Effect.logInfo('range counts, one pass per own bit (after)', yield* planText(afterBuffers.rows));
      expect(afterBuffers.blocks).toBeLessThanOrEqual(beforeBuffers.blocks);
    }),
  );

  suite.effect('counts a range bucket whose own members pass a matching price minimum in both stores', () =>
    Effect.gen(function* matchingMinimumBucket() {
      const fixture = yield* fixtureEffect();
      const { postgres, product, requestOf, scope } = fixture;
      const length = 'length';
      const cm = 'cm';
      const rodMember = (key: string, lengthValue: string, priceValue: string) =>
        ({
          facets: [{ facet: length, values: [{ kind: 'number', unit: cm, value: lengthValue }] }],
          fields: [],
          key,
          metrics: [{ key: price, value: { kind: 'known', value: priceValue } }],
        }) as const;
      yield* seedStores(fixture, [
        product('rod', 'Rod', { members: [rodMember('short', '10', '50'), rodMember('long', '20', '500')] }),
      ]);
      const request = requestOf({
        counts: [{ buckets: ['15'], facet: length, kind: 'range', unit: cm }],
        filters: [
          { facet: length, kind: 'range', max: { inclusive: true, value: '12' }, unit: cm },
          { kind: 'metric-range', members: 'matching', metric: price, min: { inclusive: true, value: '100' } },
        ],
      });
      yield* comparePages(fixture, request, request, 1, 0);
      // Both members together have a matching minimum of 50, so no length is counted; the upper
      // bucket alone selects the long member at 500, which passes the minimum.
      expect((yield* postgres.structuredStore.queryPage(request, scope)).counts).toEqual([
        {
          buckets: [
            { count: 0, to: '15' },
            { count: 1, from: '15' },
          ],
          facet: length,
          kind: 'range',
          unit: cm,
        },
      ]);
    }),
  );

  suite.effect('pages by matching price instead of exact SKU relevance, excluding sold-out members', () =>
    Effect.gen(function* matchingPrice() {
      const fixture = yield* fixtureEffect();
      const { lexicalOf, postgres, product, relevance, requestOf, scope } = fixture;
      yield* seedStores(fixture, [
        product('exact', 'Lampa', {
          codes: [{ kind: 'sku', state: 'current', target: 'exact', value: 'stojan' }],
          members: [pricedMember('excluded', '10', 'sold-out'), pricedMember('premium', '500')],
        }),
        product('text', 'Stojan na kolo', { members: [pricedMember('basic', '90')] }),
      ]);
      const request = requestOf({
        codes: { compatibility: 'strict', prefix: false, probes: ['stojan'] },
        filters: [filterTerm(stock, inStock)],
        lexical: lexicalOf('stojan'),
        order: relevance,
      });
      const query = (input: CoreSearchStructuredPageRequestInput) => postgres.structuredStore.queryPage(input, scope);
      const ranked = yield* query(request);
      expect(ranked.total).toBe(2);
      expect(ids(ranked)).toEqual(['exact', 'text']);
      expect(ranked.hits[0]?.protected).toBe(true);
      expect(ranked.hits[1]?.tier).toBe('direct');

      const byPrice = { ...request, order: priceOrder('asc', 'matching'), pageSize: 1 };
      const first = yield* query(byPrice);
      expect(first.total).toBe(2);
      expect(ids(first)).toEqual(['text']);
      expect(first.hits[0]?.matchedMembers).toEqual(['basic']);
      expect(first.hits[0]?.metric).toEqual({ key: price, value: '90' });
      const after = yield* Effect.fromNullishOr(first.next);
      const last = yield* query({ ...byPrice, after });
      expect(last.total).toBe(2);
      expect(ids(last)).toEqual(['exact']);
      expect(last.hits[0]?.matchedMembers).toEqual(['premium']);
      expect(last.hits[0]?.metric).toEqual({ key: price, value: '500' });
      expect(last.next).toBeUndefined();
    }),
  );

  suite.effect('agrees with the reference evaluator through the last page of every request', () =>
    Effect.gen(function* differential() {
      const fixture = yield* fixtureEffect();
      const { postgres, requestOf, scope } = fixture;
      const documents = [
        ...behaviorCorpus(fixture),
        ...seededCorpus(fixture, 1599),
        ...segmentedCorpus(fixture),
        ...reorderedCorpus(fixture),
      ];
      yield* seedStores(fixture, documents);
      const query = (request: CoreSearchStructuredPageRequestInput) =>
        postgres.structuredStore.queryPage(request, scope);
      const expected = behaviorRequests(fixture);
      const firstPages = [
        expected.coherence,
        expected.crossMember,
        expected.pin,
        ...(['all', 'matching'] as const).flatMap((members) => [
          requestOf({ filters: [filterTerm(stock, inStock)], order: priceOrder('asc', members) }),
          requestOf({ filters: [filterTerm(color, blue)], order: priceOrder('asc', members) }),
        ]),
        ...(['asc', 'desc'] as const).map((direction) =>
          requestOf({ order: priceOrder(direction, 'all'), pageSize: 5 }),
        ),
        ...seededRequests(fixture, 261_599),
        ...reorderedRequests(fixture),
      ];
      yield* Effect.all(
        firstPages.map((request, index) => comparePages(fixture, request, request, documents.length + 1, index)),
      );
      expect(ids(yield* query(expected.crossMember))).not.toContain('coherent-two');
      // Variant a's inflection ranks the Product first where morphology outranks direct; the
      // whole word on Variant b is its reason under every order, as under the Core order.
      const statedVariants = (priorities: readonly CoreSearchTierMechanism[]) =>
        query(
          fixture.requestOf({
            lexical: fixture.lexicalOf('stěna', { morphology: true }),
            order: { ...fixture.relevance, priorities },
          }),
        ).pipe(Effect.map(statedVariantsHit));
      const core = yield* statedVariants(CORE_SEARCH_TIER_MECHANISMS);
      expect(core?.tier).toBe('direct');
      expect(core?.slots).toMatchObject([{ mechanism: 'direct', roles: ['variant-label'] }]);
      for (const priorities of reorderedPriorities) {
        const reordered = yield* statedVariants(priorities);
        expect(reordered?.tier).toBe(
          priorities.indexOf('morphology') < priorities.indexOf('direct') ? 'morphology' : 'direct',
        );
        expect(reordered?.slots, priorities.join(' > ')).toEqual(core?.slots);
      }
      // The segmented product is stored as segments and found through them.
      const [segments] = yield* fixture.admin.unsafe<{ count: number }>(
        'select count(*)::integer as count from core.search_structured_text_segments where tenant_id = $1::uuid',
        [fixture.unit.tenantId],
      );
      expect(segments?.count).toBeGreaterThan(2);
    }),
  );
  suite.effect('proves prospective counts and metric policies on isolation fixtures', () =>
    Effect.gen(function* businessFixtures() {
      const fixture = yield* fixtureEffect();
      const { postgres, scope } = fixture;
      const ops = generationOps(fixture, postgres.projectionStore, generationOne);
      yield* ops.begin('1');
      const staged = yield* ops.stage(behaviorCorpus(fixture));
      yield* ops.activate(staged);
      const { coherence, crossMember, pin } = behaviorRequests(fixture);
      const page = yield* postgres.structuredStore.queryPage(coherence, scope);
      expect(page.counts).toEqual([
        {
          facet: size,
          kind: 'terms',
          values: [
            { count: 2, value: 'l' },
            { count: 2, value: 's' },
            { count: 1, value: 'm' },
          ],
        },
      ]);
      expect(ids(yield* postgres.structuredStore.queryPage(crossMember, scope))).toEqual(['coherent-one']);
      if (pin.order.kind === 'relevance') {
        const baseline = { ...pin, order: { ...pin.order, adjustments: [] } };
        expect(ids(yield* postgres.structuredStore.queryPage(baseline, scope))).toEqual([exactId, directId, pinId]);
      }
      expect(ids(yield* postgres.structuredStore.queryPage(pin, scope))).toEqual([exactId, pinId, directId]);
      yield* Effect.all([checkMetric(fixture, 'all'), checkMetric(fixture, 'matching')]);
      yield* Effect.all([checkUnknownLast(fixture, 'asc'), checkUnknownLast(fixture, 'desc')]);
    }),
  );
});
