import { Effect } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import { judgeAll } from '../bench/search-foundation/measure.mts';
import type { AttemptOutcome, AttemptRecord } from '../bench/search-foundation/measure.mts';
import { probeRoutes } from '../bench/search-foundation/probe.mts';
import { buildCapacitySchedule } from '../bench/search-foundation/schedule.mts';
import { decodeCapacityQuestion } from '../bench/search-foundation/manifest.mts';
import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';

const LISTING = 'storefront.listing';
const STAFF = 'staff.full';
const ORDINARY = 'ordinary';

/** One question of a class, asked by the owner or the storefront. */
const questionOf = (capacityClass: typeof LISTING | typeof STAFF): CapacityQuestion =>
  capacityClass === STAFF
    ? { account: 'owner', class: STAFF, cohort: ORDINARY, expect: {}, id: 'staff', request: { query: 'nov' } }
    : {
        class: LISTING,
        cohort: ORDINARY,
        expect: { state: 'results' },
        id: 'listing',
        request: { locale: 'cs-CZ', query: 'nov' },
      };

/** The mixed-phase verdict of the storefront listing class. */
const listingVerdict = (records: readonly AttemptRecord[]) =>
  judgeAll(records).find(({ capacityClass, phase }) => capacityClass === LISTING && phase === 'mixed');

const attempts = (count: number, outcomeOf: (index: number) => AttemptOutcome): readonly AttemptRecord[] =>
  Array.from({ length: count }, (_, index) => ({
    capacityClass: LISTING,
    cohort: ORDINARY,
    elapsedMs: 100 + (index % 50),
    outcome: outcomeOf(index),
    phase: 'mixed',
    questionId: `q-${String(index)}`,
    route: '/commerce-storefront-api-api/storefront/v1/product-searches',
    sequence: index,
    window: index % 3,
  }));

describe('search capacity verdicts', () => {
  it('fails a rare slow operator open even when the class, windows and cohort have fast p99s', () => {
    const records = attempts(300, () => ({ kind: 'answered' })).map((record, index) => ({
      ...record,
      capacityClass: 'operator' as const,
      elapsedMs: index === 0 ? 1000 : 100,
      route: index === 0 ? '/shell-super-app-api/shell/resource' : 'commerce-search /reads/search-projection-status',
    }));
    const verdict = judgeAll(records).find(({ capacityClass }) => capacityClass === 'operator');
    expect(verdict?.overall.p99).toBe(100);
    expect(verdict?.windows.every(({ pass }) => pass)).toBe(true);
    expect(verdict?.cohorts.every(({ pass }) => pass)).toBe(true);
    expect(verdict?.routes.filter(({ pass }) => !pass).map(({ route }) => route)).toEqual([
      '/shell-super-app-api/shell/resource',
    ]);
    expect(verdict?.pass).toBe(false);
  });

  it('compares unrounded percentiles against inclusive D24 and staff limits and the strict operator limit', () => {
    for (const [capacityClass, elapsedMs, pass] of [
      [LISTING, 800, true],
      [LISTING, 800.01, false],
      ['storefront.full', 800, true],
      ['storefront.full', 800.01, false],
      ['storefront.suggestions', 300, true],
      ['storefront.suggestions', 300.01, false],
      [STAFF, 800, true],
      [STAFF, 800.01, false],
      ['staff.suggestions', 300, true],
      ['staff.suggestions', 300.01, false],
      ['operator', 999.99, true],
      ['operator', 1000, false],
    ] as const) {
      const records = attempts(3, () => ({ kind: 'answered' })).map((record) => ({
        ...record,
        capacityClass,
        elapsedMs,
      }));
      const verdict = judgeAll(records).find((entry) => entry.capacityClass === capacityClass);
      expect(verdict?.overall.p95).toBe(elapsedMs);
      expect(verdict?.overall.p99).toBe(elapsedMs);
      expect(verdict?.pass).toBe(pass);
    }
  });

  it('fails a class with one wrong answer in 3,000 even though its p99 is far inside the bound', () => {
    const records = attempts(3000, (index) =>
      index === 1234 ? { kind: 'wrong-answer', reason: '1 required Products missing' } : { kind: 'answered' },
    );
    const verdict = listingVerdict(records);
    expect(verdict?.overall.p99).toBeLessThan(800);
    expect(verdict?.overall.failures.correctness).toBe(1);
    expect(verdict?.pass).toBe(false);
  });

  it('counts refusals, timeouts and resets apart and passes a class with none of them', () => {
    const failing = attempts(30, (index) => {
      if (index === 0) {
        return { kind: 'refused', status: 429 };
      }
      if (index === 1) {
        return { kind: 'reset', reason: 'RequestError' };
      }
      return index === 2 ? { kind: 'timeout' } : { kind: 'answered' };
    });
    const failed = listingVerdict(failing);
    expect(failed?.overall.failures).toEqual({ correctness: 0, non2xx: 1, otherTransport: 0, resets: 1, timeouts: 1 });
    const passed = listingVerdict(attempts(30, () => ({ kind: 'answered' })));
    expect(passed?.pass).toBe(true);
  });

  it('fails a class no question asked instead of leaving it out', () => {
    const unasked = judgeAll(attempts(30, () => ({ kind: 'answered' }))).find(
      ({ capacityClass }) => capacityClass === STAFF,
    );
    expect(unasked?.overall.attempts).toBe(0);
    expect(unasked?.pass).toBe(false);
  });
});

describe('search capacity schedule', () => {
  it.effect('reserves the sustained listing segment for real filters with facets, never plain Product lookups', () =>
    Effect.gen(function* scheduleListings() {
      const filtered = yield* decodeCapacityQuestion({
        class: LISTING,
        cohort: ORDINARY,
        expect: {
          facets: 'present',
          requiredProductIds: ['00000000-0000-4000-8000-000000000002'],
          state: 'results',
          total: { exact: 1 },
        },
        id: 'filtered',
        request: { facets: true, filters: { categoryIds: ['00000000-0000-4000-8000-000000000001'] }, locale: 'cs-CZ' },
      });
      assert(filtered.class === LISTING);
      const schedule = buildCapacitySchedule({
        attemptsPerClass: {
          [LISTING]: 10,
          operator: 0,
          [STAFF]: 10,
          'staff.suggestions': 0,
          'storefront.full': 0,
          'storefront.suggestions': 0,
        },
        interleaveSeed: 1599,
        questions: [
          questionOf(STAFF),
          questionOf(LISTING),
          {
            ...filtered,
            id: 'empty-filter',
            request: { facets: true, filters: { brandIds: [] }, locale: 'cs', query: 'nov' },
          },
          { ...filtered, id: 'no-facets', request: { ...filtered.request, facets: false } },
          filtered,
        ],
        sustainedAttemptsPerClass: 7,
      });
      expect(schedule.windows).toHaveLength(3);
      for (const segments of schedule.windows) {
        expect(segments.map(({ attempts: asked, label }) => [label, asked.length])).toEqual([
          ['mixed', 20],
          [STAFF, 7],
          [LISTING, 7],
        ]);
        expect(new Set(segments[1]?.attempts.map(({ question: asked }) => asked.class))).toEqual(new Set([STAFF]));
        expect(segments[0]?.attempts.some(({ question }) => question.id === 'listing')).toBe(true);
        expect(new Set(segments[2]?.attempts.map(({ question }) => question.id))).toEqual(new Set(['filtered']));
      }
    }),
  );
});

describe('controlled search probe', () => {
  const answer: AttemptRecord = {
    capacityClass: STAFF,
    cohort: ORDINARY,
    elapsedMs: 1,
    outcome: { kind: 'answered' },
    phase: 'mixed',
    questionId: 'probe',
    route: '/shell-super-app-api/shell/search',
    sequence: 0,
    window: 0,
  };

  it.effect('drains only the failing batch and keeps the refusal for diagnosis', () =>
    Effect.gen(function* drainFailedProbe() {
      const asked: string[] = [];
      const ask = (route: string) =>
        Effect.sync(() => {
          asked.push(route);
          return {
            ...answer,
            outcome: route === 'resource' ? { kind: 'refused' as const, status: 503 } : { kind: 'answered' as const },
            route,
          };
        });
      const records = yield* probeRoutes(['resource', 'listing', 'full'], 2, ask, Effect.void);
      expect(asked).toEqual(['resource', 'listing']);
      expect(records[0]?.outcome).toEqual({ kind: 'refused', status: 503 });
    }),
  );

  it.effect('checks readiness between batches and rejects unsafe bounds before any contact', () =>
    Effect.gen(function* stopUnhealthyProbe() {
      const unhealthy = new Error('unhealthy');
      let checks = 0;
      let sent = 0;
      const ready = Effect.suspend(() => {
        checks += 1;
        return checks === 1 ? Effect.void : Effect.fail(unhealthy);
      });
      const ask = () =>
        Effect.sync(() => {
          sent += 1;
          return answer;
        });
      for (const limit of [0, 1.5, 6]) {
        expect(yield* Effect.flip(probeRoutes(['a'], limit, ask, ready))).toMatchObject({ inFlight: limit });
      }
      expect(checks).toBe(0);
      expect(yield* Effect.flip(probeRoutes(['a', 'b'], 1, ask, ready))).toBe(unhealthy);
      expect(sent).toBe(1);
    }),
  );
});
