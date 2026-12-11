import { CatalogSearchCandidateSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Exit, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { searchCostScriptedBackend } from '../../packages/core-runtime/tests/support/search-cost-recorder.ts';

import {
  SEARCH_WORST_CASE_CODES,
  SEARCH_WORST_CASE_COMPATIBILITY_ROLE,
  SEARCH_WORST_CASE_LOCALES,
  SEARCH_WORST_CASE_MEMBERS,
  SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE,
  SEARCH_WORST_CASE_WIDE_FACET_VALUES,
  searchWorstCaseFact,
} from '../../packages/core-runtime/tests/support/search-worst-case-fixture.ts';
import type { SearchWorstCaseProduct } from '../../packages/core-runtime/tests/support/search-worst-case-fixture.ts';
import {
  SearchStatementCountersUnavailable,
  reconcileSearchStatementsWith,
  searchCostClient,
  searchCostDispatches,
  searchStatementCounters,
  searchStatementSnapshot,
} from '../integration/support/search-cost-recorder.mts';
import type {
  SearchRoleCount,
  SearchRoleDispatches,
  SearchStatementInfo,
  SearchStatementRow,
  SearchStatementSnapshots,
} from '../integration/support/search-cost-recorder.mts';
import {
  searchWorstCaseCatalogCandidate,
  searchWorstCaseCatalogRow,
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
} from '../integration/support/search-worst-case-fixture.mts';

const corpus = searchWorstCaseCorpus({ heavyProducts: 2, lightProducts: 1 });
const present = <Value,>(value: Value | undefined): Value => value ?? expect.unreachable('Expected a fixture value');
const [antiCorrelated, nonuniform, light] = corpus.products;
const heavy = [present(antiCorrelated), present(nonuniform)];
const CZECH = 'cs';
const isCandidate = Schema.is(CatalogSearchCandidateSchema);

describe('the worst-case fixture in Catalog owner terms', () => {
  it.effect('every heavy kind and the last light Product decode as Catalog candidates', () =>
    Effect.gen(function* decodeCandidates() {
      for (const locale of SEARCH_WORST_CASE_LOCALES) {
        for (const product of heavy) {
          const candidate = yield* searchWorstCaseCatalogCandidate(corpus, product, locale);
          expect(isCandidate(candidate)).toBe(true);
          expect(candidate.variants).toHaveLength(SEARCH_WORST_CASE_MEMBERS);
          expect(candidate.variants.flatMap(({ codes }) => codes)).toHaveLength(SEARCH_WORST_CASE_CODES);
        }
        const lastLight = yield* searchWorstCaseCatalogCandidate(corpus, present(light), locale);
        expect(isCandidate(lastLight)).toBe(true);
      }
    }),
  );

  it.effect('a Product-level attribute is one Product value that every Variant inherits', () =>
    Effect.gen(function* inheritedAttribute() {
      for (const product of heavy) {
        const candidate = yield* searchWorstCaseCatalogCandidate(corpus, product, CZECH);
        expect(candidate.productValues).toHaveLength(1);
        const value = present(candidate.productValues[0]);
        expect(value.sourceLevel).toBe('PRODUCT');
        const attribute = present(
          product.attributes.find(({ role }) => role === SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE),
        );
        expect(value.value).toEqual({
          kind: 'TEXT',
          language: { kind: 'EXACT', locale: CZECH },
          text: attribute.text.cs,
        });
        const inherited = candidate.variants.map(({ effectiveValues }) =>
          coreSearchStableJson(effectiveValues.filter(({ sourceLevel }) => sourceLevel === 'PRODUCT')),
        );
        /* Same definition, definition revision, source revision and value on all 1,000 Variants. */
        expect(inherited).toHaveLength(SEARCH_WORST_CASE_MEMBERS);
        expect([...new Set(inherited)]).toEqual([coreSearchStableJson([value])]);
      }
    }),
  );

  it.effect('each Catalog compatibility value is one Core member value with the same label', () =>
    Effect.gen(function* compatibilityLabels() {
      for (const locale of SEARCH_WORST_CASE_LOCALES) {
        const product = present(nonuniform);
        const candidate = yield* searchWorstCaseCatalogCandidate(corpus, product, locale);
        const catalogLabels = present(candidate.variants[0]).effectiveValues.flatMap(({ value }) =>
          value.kind === 'CONTROLLED' ? [value.label?.text] : [],
        );
        expect(catalogLabels).toHaveLength(SEARCH_WORST_CASE_WIDE_FACET_VALUES);
        const member = present(searchWorstCaseDocument(corpus, product, locale).members[0]);
        const coreLabels = member.fields.flatMap(({ role, source, text }) =>
          role === SEARCH_WORST_CASE_COMPATIBILITY_ROLE ? [{ fact: source?.fact, text }] : [],
        );
        expect(coreLabels.map(({ text }) => text)).toEqual(catalogLabels);
        expect(coreLabels.map(({ fact }) => fact)).toEqual(
          present(product.members[0]).compatibility.map((value) => searchWorstCaseFact.controlled(value)),
        );
      }
    }),
  );

  it.effect('an empty, a single and 80 compatibility values agree between Catalog and Core', () =>
    Effect.gen(function* pairedCompatibility() {
      const product = present(nonuniform);
      const [first, ...rest] = product.members;
      const bare: SearchWorstCaseProduct = { ...product, members: [{ ...present(first), compatibility: [] }, ...rest] };
      const subjects = [
        { expected: 0, subject: bare },
        { expected: 1, subject: present(light) },
        { expected: SEARCH_WORST_CASE_WIDE_FACET_VALUES, subject: product },
      ];
      for (const locale of SEARCH_WORST_CASE_LOCALES) {
        for (const { expected, subject } of subjects) {
          const candidate = yield* searchWorstCaseCatalogCandidate(corpus, subject, locale);
          const catalogLabels = present(candidate.variants[0]).effectiveValues.flatMap(({ value }) =>
            value.kind === 'CONTROLLED' ? [value.label?.text] : [],
          );
          const member = present(searchWorstCaseDocument(corpus, subject, locale).members[0]);
          const coreLabels = member.fields.flatMap(({ role, text }) =>
            role === SEARCH_WORST_CASE_COMPATIBILITY_ROLE ? [text] : [],
          );
          const compatibility = member.facets.filter(({ facet }) => facet === 'compatibility');
          const coreTerms = compatibility.flatMap(({ values }) =>
            values.map((value) => (value.kind === 'term' ? value.value : undefined)),
          );
          expect(catalogLabels).toHaveLength(expected);
          expect(coreLabels).toEqual(catalogLabels);
          expect(coreTerms).toEqual(present(subject.members[0]).compatibility);
          expect(coreTerms).toHaveLength(expected);
          expect(compatibility).toHaveLength(expected > 0 ? 1 : 0);
        }
      }
    }),
  );

  it.effect('a code is indexed in Core by its LOOKUP use while Catalog keeps lexical MATCH apart', () =>
    Effect.gen(function* codeGrants() {
      const product = present(nonuniform);
      const candidate = yield* searchWorstCaseCatalogCandidate(corpus, product, CZECH);
      const catalogUses = new Map(present(candidate.variants[0]).codes.map((code) => [code._tag, code.uses]));
      expect(catalogUses.get('CURRENT_SKU')).toEqual(['DISPLAY', 'LOOKUP', 'MATCH']);
      expect(catalogUses.get('HISTORICAL_SKU')).toEqual(['LOOKUP']);
      expect(catalogUses.get('CONFIRMED_GTIN')).toEqual(['DISPLAY', 'LOOKUP']);
      const { codes } = searchWorstCaseDocument(corpus, product, CZECH);
      expect(codes).toHaveLength(SEARCH_WORST_CASE_CODES);
      const coreGrants = new Map(codes.map(({ kind, source, state }) => [`${kind}/${state}`, source?.grants]));
      expect(Object.fromEntries(coreGrants)).toEqual({
        'gtin/current': { display: true, match: true },
        'sku/current': { display: true, match: true },
        'sku/historical': { display: false, match: true },
      });
    }),
  );

  it('the digests are content-addressed', () => {
    const product = present(light);
    const [first, ...rest] = product.members;
    const changed: SearchWorstCaseProduct = {
      ...product,
      members: [
        {
          ...present(first),
          codes: present(first).codes.map((code) =>
            code.kind === 'sku' && code.state === 'current' ? { ...code, value: 'WL-CHANGED' } : code,
          ),
        },
        ...rest,
      ],
    };
    const row = searchWorstCaseCatalogRow(corpus, product, CZECH);
    const again = searchWorstCaseCatalogRow(corpus, product, CZECH);
    const other = searchWorstCaseCatalogRow(corpus, changed, CZECH);
    expect([again.docDigest, again.vector]).toEqual([row.docDigest, row.vector]);
    expect(other.vector.codes.digest).not.toBe(row.vector.codes.digest);
    expect(other.docDigest).not.toBe(row.docDigest);
    expect(other.vector.brand.digest).toBe(row.vector.brand.digest);
    expect(other.vector.packages.digest).toBe(row.vector.packages.digest);
    expect(other.vector.publicFields.digest).toBe(row.vector.publicFields.digest);
    const described: SearchWorstCaseProduct = {
      ...product,
      members: [
        {
          ...present(first),
          description: { ...present(first).description, cs: `${present(first).description.cs} změněno` },
        },
        ...rest,
      ],
    };
    const redescribed = searchWorstCaseCatalogRow(corpus, described, CZECH);
    expect(redescribed.docDigest).not.toBe(row.docDigest);
    expect(redescribed.vector.members.digest).not.toBe(row.vector.members.digest);
    expect(redescribed.vector.publicFields.digest).toBe(row.vector.publicFields.digest);
  });
});

const READER = 'search_reader';
const OWNER = 'catalog_owner';
const SINCE = '2026-12-01 00:00:00+00';
const INFO: SearchStatementInfo = { dealloc: 0, reset: SINCE };
const PAGE_READ = '/* search-test page.read */ select $1';

const entry = (role: string, queryid: string, statement: string, calls: number, rows = 0): SearchStatementRow => ({
  calls,
  queryid,
  role,
  rows,
  since: SINCE,
  statement,
  toplevel: true,
});
const READER_CONTROLS = [
  'BEGIN',
  'START TRANSACTION READ ONLY',
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'SAVEPOINT s1',
  'RELEASE SAVEPOINT s1',
  'ROLLBACK TO SAVEPOINT s1',
  'ROLLBACK WORK TO SAVEPOINT s1',
  '/* search-test tx */ COMMIT',
] as const;
const before: readonly SearchStatementRow[] = [
  ...READER_CONTROLS.map((statement, index) => entry(READER, `r${index}`, statement, 1)),
  entry(READER, 'r-page', PAGE_READ, 5, 50),
  entry(OWNER, 'o-begin', 'BEGIN', 1),
  entry(OWNER, 'o-commit', 'COMMIT', 1),
  entry(OWNER, 'o-fence', '/* catalog-source fence */ select 1', 1, 1),
];
const after: readonly SearchStatementRow[] = [
  ...READER_CONTROLS.map((statement, index) => entry(READER, `r${index}`, statement, 2)),
  entry(READER, 'r-page', PAGE_READ, 8, 80),
  entry(READER, 'r-count', '/* search-test count */ select count(*)', 2, 2),
  entry(OWNER, 'o-begin', 'BEGIN', 2),
  entry(OWNER, 'o-commit', 'COMMIT', 2),
  entry(OWNER, 'o-fence', '/* catalog-source fence */ select 1', 2, 3),
];
/** The completed top-level calls of each role between two row sets: what a matching dispatch tally reports. */
const completedCalls = (
  first: readonly SearchStatementRow[],
  second: readonly SearchStatementRow[],
): readonly SearchRoleCount[] => {
  const prior = new Map(first.map(({ calls, queryid }) => [queryid, calls]));
  const calls = new Map([
    [OWNER, 0],
    [READER, 0],
  ]);
  for (const { calls: total, queryid, role } of second) {
    calls.set(role, (calls.get(role) ?? 0) + total - (prior.get(queryid) ?? 0));
  }
  return [...calls].map(([role, count]) => ({ count, role }));
};
/** Rows that ran once each between an empty first snapshot and the second, every cycle dispatched by the reader. */
const ranOnce = (statements: readonly string[]) =>
  searchStatementCounters(
    searchStatementSnapshot([], INFO),
    searchStatementSnapshot(
      statements.map((statement, index) => entry(READER, `c${index}`, statement, 1)),
      INFO,
    ),
    [{ count: statements.length, role: READER }],
  );
const countersBetween = (
  first: readonly SearchStatementRow[],
  second: readonly SearchStatementRow[],
  secondInfo: SearchStatementInfo = INFO,
  dispatched: readonly SearchRoleCount[] = completedCalls(first, second),
) =>
  searchStatementCounters(
    searchStatementSnapshot(first, INFO),
    searchStatementSnapshot(second, secondInfo),
    dispatched,
  );
const withRow = (rows: readonly SearchStatementRow[], queryid: string, change: Partial<SearchStatementRow>) =>
  rows.map((row) => (row.queryid === queryid ? { ...row, ...change } : row));
const reasonOf = (counters: ReturnType<typeof countersBetween>) =>
  Result.isFailure(counters) ? counters.failure : undefined;

const REJECTED = 'search-test rejected';
const SYNTAX_ERROR = '42601';
const BACKEND_LOGIN = 'search_cost_test';
const BACKEND_OPTIONS = { database: BACKEND_LOGIN, ssl: false, username: BACKEND_LOGIN } as const;
/** The server's counters, scripted: `first` for the read before the interval, `second` for the read after it. */
const serverCounters = (
  first: readonly SearchStatementRow[],
  second: readonly SearchStatementRow[],
): SearchStatementSnapshots => {
  const reads = [first, second];
  return () => Effect.sync(() => searchStatementSnapshot(reads.shift() ?? second, INFO));
};

describe('pg_stat_statements reconciliation counters', () => {
  it('counts round trips, transactions, commits and rollbacks per role', () => {
    const counters = countersBetween(before, after);
    expect(counters).toEqual(
      Result.succeed({
        commits: [
          { count: 1, role: OWNER },
          { count: 3, role: READER },
        ],
        rollbacks: [
          { count: 0, role: OWNER },
          { count: 2, role: READER },
        ],
        roundTrips: [
          { count: 3, role: OWNER },
          { count: 16, role: READER },
        ],
        statements: [
          { calls: 1, family: 'catalog-source fence', role: OWNER, rows: 2 },
          { calls: 2, family: 'search-test count', role: READER, rows: 2 },
          { calls: 3, family: 'search-test page.read', role: READER, rows: 30 },
        ],
        transactions: [
          { count: 1, role: OWNER },
          { count: 2, role: READER },
        ],
      }),
    );
    const encoded = coreSearchStableJson(Result.getOrUndefined(counters) ?? null);
    expect(encoded).not.toContain('select');
    expect(encoded).not.toContain('SAVEPOINT s1');
  });

  it('reads transaction control keywords across whitespace and comments', () => {
    const savepoint = present(Result.getOrUndefined(ranOnce(['ROLLBACK /* checkpoint */ TO SAVEPOINT s1'])));
    expect([savepoint.rollbacks, savepoint.roundTrips]).toEqual([
      [{ count: 0, role: READER }],
      [{ count: 1, role: READER }],
    ]);
    /* PostgreSQL ends a line comment at a bare carriage return too, so TO is read. */
    const carriageReturn = present(Result.getOrUndefined(ranOnce(['ROLLBACK WORK -- checkpoint\rTO SAVEPOINT s1'])));
    expect([carriageReturn.rollbacks, carriageReturn.roundTrips, carriageReturn.statements]).toEqual([
      [{ count: 0, role: READER }],
      [{ count: 1, role: READER }],
      [],
    ]);
    const noise = present(
      Result.getOrUndefined(
        ranOnce([
          'ROLLBACK /* step */ WORK -- back to the checkpoint\n TO SAVEPOINT s1',
          'rollback\n/* a /* nested */ note */transaction/**/to s1',
        ]),
      ),
    );
    expect([noise.rollbacks, noise.roundTrips, noise.statements]).toEqual([
      [{ count: 0, role: READER }],
      [{ count: 2, role: READER }],
      [],
    ]);
    const full = present(
      Result.getOrUndefined(
        ranOnce(['ROLLBACK /* to the start */ WORK', '/* search-test tx */ ROLLBACK -- TO SAVEPOINT s1']),
      ),
    );
    expect([full.rollbacks, full.roundTrips]).toEqual([[{ count: 2, role: READER }], [{ count: 2, role: READER }]]);
    const encoded = coreSearchStableJson([savepoint, carriageReturn, noise, full]);
    expect(encoded).not.toContain('checkpoint');
    expect(encoded).not.toContain('s1');
  });

  it('refuses every short count', () => {
    const short = [
      countersBetween(
        before,
        after.filter(({ queryid }) => queryid !== 'o-fence'),
      ),
      countersBetween(before, withRow(after, 'r-page', { calls: 4 })),
      countersBetween(before, withRow(after, 'r-page', { since: '2026-12-02 00:00:00+00' })),
      countersBetween(before, after, { ...INFO, dealloc: 1 }),
      countersBetween(before, after, { ...INFO, reset: '2026-12-02 00:00:00+00' }),
    ];
    for (const counters of short) {
      expect(Result.isFailure(counters)).toBe(true);
      const failure = reasonOf(counters);
      expect(failure).toBeInstanceOf(SearchStatementCountersUnavailable);
      expect(failure?.reason).not.toContain('select');
    }
  });

  it.effect('a caught server rejection the role dispatched in the interval makes reconciliation unavailable', () =>
    Effect.gen(function* reconcileObservedIntervals() {
      const backend = yield* searchCostScriptedBackend({
        refuse: (text) => (text.includes(REJECTED) ? SYNTAX_ERROR : undefined),
      });
      const reader = searchCostDispatches();
      const client = yield* searchCostClient(BACKEND_OPTIONS, backend.connect, reader);
      /* The owner role has a client of its own that stays idle throughout. */
      const roles: readonly [SearchRoleDispatches, ...SearchRoleDispatches[]] = [
        { dispatches: searchCostDispatches(), role: OWNER },
        { dispatches: reader, role: READER },
      ];
      /* A syntax error is dispatched but never completes: the server's counters do not move. */
      const rejected = yield* Effect.flip(
        reconcileSearchStatementsWith(
          serverCounters(before, before),
          roles,
          Effect.ignore(client.unsafe(`/* ${REJECTED} */ selec 1`)),
        ),
      );
      expect(backend.cycles).toHaveLength(1);
      expect(reader.cycles).toBe(1);
      expect(rejected).toBeInstanceOf(SearchStatementCountersUnavailable);
      expect(rejected.reason).toBe('The completed statements of a role disagree with its dispatched query cycles');
      /* The control: one statement dispatched and completed in the interval reconciles. */
      const completed = yield* reconcileSearchStatementsWith(
        serverCounters(before, withRow(before, 'r-page', { calls: 6, rows: 60 })),
        roles,
        client.unsafe(PAGE_READ, [1]),
      );
      expect(Exit.isSuccess(completed.exit)).toBe(true);
      expect(backend.cycles).toHaveLength(2);
      expect(completed.counters.roundTrips).toEqual([
        { count: 0, role: OWNER },
        { count: 1, role: READER },
      ]);
      expect(completed.counters.statements).toEqual([
        { calls: 1, family: 'search-test page.read', role: READER, rows: 10 },
      ]);
      /* An actually idle interval reconciles with zero for every role, listed rather than omitted. */
      const idle = yield* reconcileSearchStatementsWith(serverCounters(before, before), roles, Effect.void);
      expect(backend.cycles).toHaveLength(2);
      expect(idle.counters.roundTrips).toEqual([
        { count: 0, role: OWNER },
        { count: 0, role: READER },
      ]);
      expect(idle.counters.statements).toEqual([]);
    }).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  it('every role that ran statements needs exactly one dispatch tally', () => {
    const uncovered = countersBetween(before, after, INFO, [{ count: 16, role: READER }]);
    expect(reasonOf(uncovered)?.reason).toBe('A role ran statements without a dispatch tally');
    const twice = countersBetween(before, after, INFO, [
      { count: 3, role: OWNER },
      { count: 16, role: READER },
      { count: 0, role: READER },
    ]);
    expect(reasonOf(twice)?.reason).toBe('A role has more than one dispatch tally');
  });
});
