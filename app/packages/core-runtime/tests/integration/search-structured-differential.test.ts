import type { StructuredFixture } from '../support/structured-fixtures.ts';
import { Effect, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { makeInMemoryCoreSearchProjectionStore } from '../../src/search/projection.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { coreSearchStructuredCursorAfter } from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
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
  inStock,
  pinId,
  priceOrder,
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
// Scope IDs and row handles are allocated by each store, so only their local identity can be compared.
const comparable = ({ basis, hits, next, ...page }: CoreSearchStructuredPage) => ({
  ...page,
  basis: { ...basis, scopeId: 'local' },
  hits: hits.map((hit) => Struct.omit(hit, ['key'])),
  next: next === undefined ? undefined : { ...Struct.omit(next, ['key']), scopeId: 'local' },
});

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

const fixtureEffect = () =>
  installSearchTestAuthority().pipe(
    Effect.andThen(
      structuredFixture({
        makeCoreSearchProjectionStoreLive,
        makeCoreSearchStructuredStoreLive,
        makeInMemoryCoreSearchProjectionStore,
        makeInMemoryCoreSearchStructuredSearch,
        makeTestDatabaseFromClient,
      }),
    ),
  );

it.layer(structuredTestLayer, { excludeTestServices: true })('structured PostgreSQL differential', (suite) => {
  suite.effect('agrees with the reference evaluator through the last page of every request', () =>
    Effect.gen(function* differential() {
      const fixture = yield* fixtureEffect();
      const { postgres, requestOf, scope } = fixture;
      const documents = [...behaviorCorpus(fixture), ...seededCorpus(fixture, 1599), ...segmentedCorpus(fixture)];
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
      ];
      yield* Effect.all(
        firstPages.map((request, index) => comparePages(fixture, request, request, documents.length + 1, index)),
      );
      expect(ids(yield* query(expected.crossMember))).not.toContain('coherent-two');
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
