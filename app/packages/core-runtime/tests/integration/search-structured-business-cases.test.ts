import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { makeInMemoryCoreSearchProjectionStore } from '../../src/search/projection.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import type { CoreSearchProjectionRegistration } from '../../src/search/projection.ts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredSlotEvidence,
  LexicalTierMechanism,
} from '../../src/search/structured/contracts.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';
import type { BusinessCase, BusinessFact } from '../support/search-structured-oracle.ts';
import { evaluateBusinessCase } from '../support/search-structured-oracle.ts';
import type { StructuredFixture } from '../support/structured-fixtures.ts';
import {
  generationOne,
  generationOps,
  generationTwo,
  price,
  priceOrder,
  structuredFixture,
  structuredTestLayer,
} from '../support/structured-fixtures.ts';

type Request = CoreSearchStructuredPageRequestInput;
const red = 'red';
const blue = 'blue';
const medium = 'm';
const large = 'l';
const category = 'category';
const color = 'color';
const size = 'size';
const width = 'width';
const cm = 'cm';
const gtinValue = '04006381333931';
const historicalSku = 'SKU-000';
const availability = 'availability';
const available = 'available';
const sku = 'sku';
const firstSku = 'SKU-001';
const secondSku = 'SKU-002';
const current = 'current';
const title = 'title';
const direct = 'direct';
const morphology = 'morphology';
const synonym = 'synonym';
const typo = 'typo';
const exactTitle = 'exact_title';
const historicalCode = 'historical_code';
const chairId = 'chair';
const chairInflected = 'zidlemi';
const idsOf = ({ hits }: { readonly hits: readonly { readonly id: string }[] }) => hits.map(({ id }) => id);
const byId = (left: { readonly id: string }, right: { readonly id: string }) =>
  left.id < right.id ? -1 : Number(left.id > right.id);
const variant = (id: string, hue: string, fit: string, amount: number, inStock = true) => ({
  available: inStock,
  color: hue,
  id,
  price: amount,
  size: fit,
});
const code = (member: string, value: string) => ({ kind: sku, member, state: current, target: member, value }) as const;
const termValue = (value: string) => ({ kind: 'term' as const, value });
const facet = (key: string, [first, ...rest]: readonly [string, ...string[]]) => ({
  facet: key,
  values: [termValue(first), ...rest.map(termValue)] as const,
});
const metric = (amount: number | null) => ({
  key: price,
  value: amount === null ? { kind: 'unknown' as const } : { kind: 'known' as const, value: String(amount) },
});
const freight = 'freight';
const english = 'en';
const englishProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: english,
  metrics: [price, freight],
  roles: [{ key: title, typo: true, weightClass: 'A' }],
});
const englishFingerprint = coreSearchStructuredProfileFingerprint(englishProfile);
const englishRegistrations = (registrations: readonly CoreSearchProjectionRegistration[]) =>
  registrations.map((registration) => {
    const { structured } = registration;
    if (structured === undefined) {
      return registration;
    }
    return {
      ...registration,
      structured: {
        lexicalScope: (unit: Parameters<typeof structured.lexicalScope>[0]) => {
          const scope = structured.lexicalScope(unit);
          return scope === undefined
            ? undefined
            : Schema.decodeSync(LexicalScopeSchema)({ ...scope, actualLanguage: english });
        },
        profile: () => englishProfile,
      },
    };
  });
const acquireFixture = (language: 'cs' | 'en' = 'cs') => {
  const registrationsFor = (registrations: readonly CoreSearchProjectionRegistration[]) =>
    language === english ? englishRegistrations(registrations) : registrations;
  return structuredFixture({
    makeCoreSearchProjectionStoreLive: (registrations) =>
      makeCoreSearchProjectionStoreLive(registrationsFor(registrations)),
    makeCoreSearchStructuredStoreLive: (registrations) =>
      makeCoreSearchStructuredStoreLive(registrationsFor(registrations)),
    makeInMemoryCoreSearchProjectionStore: (registrations?: readonly CoreSearchProjectionRegistration[]) =>
      makeInMemoryCoreSearchProjectionStore(registrationsFor(registrations ?? [])),
    makeInMemoryCoreSearchStructuredSearch: (registrations) =>
      makeInMemoryCoreSearchStructuredSearch(registrationsFor(registrations)),
    makeTestDatabaseFromClient,
  }).pipe(
    Effect.map((fixture) =>
      language === english
        ? {
            ...fixture,
            requestOf: (overrides?: Partial<Request>) =>
              fixture.requestOf({ ...overrides, profileFingerprint: englishFingerprint }),
          }
        : fixture,
    ),
  );
};
const acquire = (language?: 'cs' | 'en') => installSearchTestAuthority().pipe(Effect.andThen(acquireFixture(language)));
type StagedFact = BusinessFact & { readonly productFacets?: readonly ReturnType<typeof facet>[] };
const prepareGeneration = (fixture: StructuredFixture, facts: readonly StagedFact[], replace = false) =>
  Effect.gen(function* stageFacts() {
    const {
      context,
      postgres: { projectionStore },
      unit,
    } = fixture;
    const generationKey = replace ? generationTwo : generationOne;
    const ops = generationOps(fixture, projectionStore, generationKey, {
      active: replace ? '1' : '0',
      invalidation: '0',
    });
    yield* ops.begin(replace ? '2' : '1');
    const documents = facts.map((fact) =>
      fixture.product(fact.id, fact.title, {
        codes: fact.codes ?? [],
        facets: [
          ...(fact.productFacets ?? []),
          ...(fact.categories === undefined ? [] : [facet(category, fact.categories)]),
          ...(fact.members?.some((member) => member.available) === true
            ? [facet('product-availability', [available])]
            : []),
        ],
        members: (fact.members ?? []).map((member) => ({
          facets: [
            facet(color, [member.color]),
            facet(size, [member.size]),
            ...(member.width === undefined
              ? []
              : [
                  {
                    facet: width,
                    values: [
                      { kind: 'number' as const, unit: member.width.unit, value: String(member.width.value) },
                    ] as const,
                  },
                ]),
            facet(availability, [member.available ? available : 'unavailable']),
          ],
          fields: [],
          key: member.id,
          metrics: [metric(member.price)],
        })),
        metrics: fact.price === undefined ? [] : [metric(fact.price)],
      }),
    );
    const batchSize = 250;
    const progress = yield* Effect.forEach(
      Array.from({ length: Math.ceil(documents.length / batchSize) }, (_, index) => index),
      (page) =>
        projectionStore.rebuildGeneration(
          {
            ...unit,
            documents: documents.slice(page * batchSize, (page + 1) * batchSize),
            generationKey,
            kind: 'stage',
            page,
          },
          context,
        ),
    );
    const final = progress.at(-1);
    return { activate: final === undefined ? Effect.void : ops.activate(final).pipe(Effect.asVoid) };
  });

const stage = (fixture: StructuredFixture, facts: readonly StagedFact[]) =>
  Effect.gen(function* stageAndActivate() {
    const { activate } = yield* prepareGeneration(fixture, facts);
    yield* activate;
  });

const assertRuntimeIsolation = ({ runtime, unit }: StructuredFixture) =>
  runtime.withTransaction(
    Effect.gen(function* checkForcedPolicies() {
      yield* runtime.unsafe("select set_config('ontos.tenant_id', $1::text, true)", [unit.tenantId]);
      // Staff definer routines own the entry/member/code tables. The runtime has active
      // tenant RLS there; only the scope and member-posting tables also FORCE the owner.
      const policies = yield* runtime.unsafe<{ active: boolean; forced: boolean; name: string; role: string }>(
        `select current_user as role, relname as name, row_security_active(oid) as active, relforcerowsecurity as forced
         from pg_class where oid in ('core.search_structured_scopes'::regclass,
           'core.search_structured_entries'::regclass, 'core.search_structured_members'::regclass,
           'core.search_structured_codes'::regclass, 'core.search_structured_member_postings'::regclass)`,
      );
      expect(policies).toHaveLength(5);
      for (const policy of policies) {
        expect(policy).toMatchObject({ active: true, role: 'ontos_runtime' });
        if (policy.name === 'search_structured_scopes' || policy.name === 'search_structured_member_postings') {
          expect(policy.forced).toBe(true);
        }
      }
      const visible = yield* runtime.unsafe<{ tenant: string }>(
        'select distinct tenant_id::text as tenant from core.search_structured_scopes',
      );
      expect(visible).toEqual([{ tenant: unit.tenantId }]);
    }),
  );

const terms = (key: string, values?: readonly string[]): Request['filters'] => {
  const [first, ...rest] = values ?? [];
  return first === undefined ? [] : [{ facet: key, kind: 'terms', values: [first, ...rest] }];
};
const bound = (value: number) => ({ inclusive: true, value: String(value) });
const metricRange = (test: BusinessCase): Request['filters'] => {
  if (test.range === undefined) {
    return [];
  }
  const { max, min } = test.range;
  const filter = { kind: 'metric-range' as const, members: test.policy ?? ('matching' as const), metric: price };
  return [
    Object.assign(
      filter,
      max === undefined ? undefined : { max: bound(max) },
      min === undefined ? undefined : { min: bound(min) },
    ),
  ];
};
const widthRange = (range: NonNullable<BusinessCase['selection']>['width']): Request['filters'] =>
  range === undefined ? [] : [{ facet: width, kind: 'range', min: bound(range.min), unit: range.unit }];
const filtersFor = (test: BusinessCase): Request['filters'] => [
  ...terms(category, test.selection?.categories),
  ...terms(color, test.selection?.colors),
  ...terms(size, test.selection?.sizes),
  ...terms(
    test.policy === 'all' ? 'product-availability' : availability,
    test.selection?.available === true ? [available] : [],
  ),
  ...metricRange(test),
  ...widthRange(test.selection?.width),
];

const knownPrice = (value: string | undefined) => (value === undefined ? null : Number(value));
const priceMeaning = (amount: CoreSearchStructuredHit['metric']) =>
  amount === undefined ? undefined : knownPrice(amount.value);

/** A relevance case probing one code exactly and by its prefix. */
const prefixed = (probe: string, compatibility: 'broad' | 'strict' = 'strict') =>
  ({ codes: { compatibility, prefix: true, probe }, order: 'relevance' }) as const;

const hitMeaning = ({
  codeMatches,
  codePrefix,
  document,
  matchedMembers,
  metric: amount,
  protected: protectedHit,
  slots,
  tier,
}: CoreSearchStructuredHit) => ({
  codeMatches,
  codePrefix,
  id: document.ref.resourceId,
  matchedMembers,
  price: priceMeaning(amount),
  protected: protectedHit,
  slots,
  tier,
});

const assertPageRefs = (
  { scope, unit }: StructuredFixture,
  hits: readonly CoreSearchStructuredHit[],
  expectedPage: readonly { readonly id: string }[],
  label: string,
) => {
  expect(
    hits.map(({ document }) => document.ref),
    label,
  ).toEqual(
    expectedPage.map(({ id }) => ({
      moduleId: unit.moduleId,
      resourceId: id,
      resourceType: unit.resourceType,
      tenantId: scope.tenantId,
    })),
  );
};

const assertCase = (
  fixture: StructuredFixture,
  facts: readonly BusinessFact[],
  label: string,
  test: BusinessCase,
  lexical?: Request['lexical'],
  pageSize = 1,
) =>
  Effect.gen(function* compareBusinessCase() {
    const { postgres, relevance, requestOf, scope } = fixture;
    const order =
      test.order === 'relevance'
        ? {
            ...relevance,
            adjustments: test.pin === undefined ? [] : [{ kind: 'pin' as const, order: 0, resourceId: test.pin }],
            priorities: test.priorities ?? relevance.priorities,
          }
        : undefined;
    const baseRequest = requestOf({
      counts:
        test.countSizes === undefined
          ? []
          : [{ facet: size, kind: 'terms', limit: test.countSizes.length, values: test.countSizes }],
      filters: filtersFor(test),
      order:
        order ??
        (test.order === 'asc' || test.order === 'desc'
          ? priceOrder(test.order, test.policy ?? 'matching')
          : { kind: 'name' }),
      pageSize,
    });
    const codes =
      test.codes === undefined
        ? undefined
        : {
            codes: {
              compatibility: test.codes.compatibility,
              prefix: test.codes.prefix ?? false,
              probes: [test.codes.probe] as const,
            },
          };
    const request = Object.assign(baseRequest, codes, lexical === undefined ? undefined : { lexical });
    const expected = evaluateBusinessCase(facts, { ...test, matchedMembers: request.include.matchedMembers });
    const collect = (
      after: Request['after'],
      offset: number,
    ): Effect.Effect<
      readonly ReturnType<typeof hitMeaning>[],
      Effect.Error<ReturnType<typeof postgres.structuredStore.queryPage>>
    > =>
      Effect.gen(function* collectPage() {
        const page = yield* postgres.structuredStore.queryPage(
          after === undefined ? request : { ...request, after },
          scope,
        );
        expect(page.total, label).toBe(expected.total);
        expect(page.counts, label).toEqual(
          expected.counts === undefined ? [] : [{ facet: size, kind: 'terms', values: expected.counts }],
        );
        const end = offset + pageSize;
        const expectedPage = expected.hits.slice(offset, end);
        assertPageRefs(fixture, page.hits, expectedPage, label);
        const hits = page.hits.map(hitMeaning);
        expect(hits, label).toEqual(expectedPage);
        expect(page.next !== undefined, label).toBe(end < expected.total);
        return page.next === undefined ? hits : [...hits, ...(yield* collect(page.next, end))];
      });
    const hits = yield* collect(undefined, 0);
    expect(hits, label).toEqual(expected.hits);
    return { ...expected, hits };
  });

const fit = 'fit';
const metricGroup = 'pricing';
const redId = 'red-selection';
const blueId = 'blue-selection';
const matrixFacts: readonly BusinessFact[] = [
  {
    categories: [fit, 'fit/shirts'],
    id: 'm-red',
    members: [{ ...variant('mr', red, medium, 150), width: { unit: cm, value: 10 } }],
    title: 'A',
  },
  {
    categories: [fit, 'fit/shirts'],
    id: 'l-red',
    members: [{ ...variant('lr', red, large, 200), width: { unit: 'mm', value: 100 } }],
    title: 'B',
  },
  { categories: [fit, 'fit/shirts'], id: 'm-blue', members: [variant('mb', blue, medium, 300)], title: 'C' },
  {
    categories: [metricGroup],
    codes: [
      code(redId, firstSku),
      code(blueId, secondSku),
      { kind: 'gtin', member: redId, state: current, target: 'red-package-option', value: gtinValue },
      { kind: sku, state: 'historical', target: 'retired-original', value: historicalSku },
    ],
    id: 'two-selections',
    members: [variant(redId, red, large, 100), variant(blueId, blue, medium, 500, false)],
    title: 'Two selections',
  },
  { categories: [metricGroup], id: 'known-a', price: 250, title: 'Zulu known' },
  { categories: [metricGroup], id: 'known-b', price: 250, title: 'Alpha known' },
  { categories: [metricGroup], id: 'unknown-a', price: null, title: 'Zulu unknown' },
  { categories: [metricGroup], id: 'unknown-b', price: null, title: 'Alpha unknown' },
];

const holder = 'Držák';
const wallHolder = 'Držák na stěnu';
const tvHolder = 'Držák televizorů';
const chair = 'Židle';
const wall = 'Stěna';
const desk = 'Dětský stůl';
const phone = 'phone';
const tvQuery = 'TV držák';
const ruleRef = 'rule-tv';
const revision = '1';
const pin = 'plain-holder';
const lexicalFacts: readonly BusinessFact[] = [
  { id: pin, title: holder },
  { id: 'wall-holder', title: wallHolder },
  { id: 'tv-holder', title: tvHolder },
  { id: chairId, title: chair },
  { id: 'wall', title: wall },
  { id: 'desk', title: desk },
  { id: 'pillow', title: 'Dětský polštář' },
  { id: 'wood', title: 'dřevo' },
  { id: phone, title: phone },
  {
    codes: [{ kind: sku, state: current, target: 'code-target', value: 'AB-12' }],
    id: 'code-product',
    title: 'Code product',
  },
];
/** A word prefix is a `direct` slot whose evidence names the role it needed the prefix on. */
const wordPrefix = 'prefix';
const slotEvidence = (mechanism: LexicalTierMechanism | typeof wordPrefix): CoreSearchStructuredSlotEvidence => {
  if (mechanism === wordPrefix) {
    return { mechanism: direct, prefixRoles: [title], roles: [title] };
  }
  const evidence = { mechanism, roles: [title] };
  return mechanism === synonym ? { ...evidence, synonym: { ruleRef, ruleRevision: revision } } : evidence;
};
const judgment = (
  id: string,
  tier: LexicalTierMechanism | typeof exactTitle,
  ...mechanisms: readonly Parameters<typeof slotEvidence>[0][]
) => ({
  exactTitle: tier === exactTitle,
  id,
  lexical: tier === exactTitle ? direct : tier,
  slots: mechanisms.map(slotEvidence),
});

const policyCombinations = [
  ['strict', 'matching'],
  ['strict', 'all'],
  ['broad', 'matching'],
  ['broad', 'all'],
] as const;
const checkCombination = (
  fixture: StructuredFixture,
  compatibility: NonNullable<BusinessCase['codes']>['compatibility'],
  policy: NonNullable<BusinessCase['policy']>,
) =>
  Effect.gen(function* combination() {
    const codes = { compatibility, probe: firstSku };
    const selection = { colors: [blue] };
    yield* assertCase(fixture, matrixFacts, `${compatibility}/${policy}: blue and exact red`, {
      codes,
      order: 'asc',
      policy,
      selection,
    });
    yield* assertCase(fixture, matrixFacts, `${compatibility}/${policy}: no blue L`, {
      codes,
      policy,
      selection: { ...selection, sizes: [large] },
    });
    yield* assertCase(fixture, matrixFacts, `${policy}: blue minimum`, { order: 'asc', policy, selection });
    yield* assertCase(fixture, matrixFacts, `${policy}: blue, available, maximum 200`, {
      policy,
      range: { max: 200 },
      selection: { ...selection, available: true },
    });
    yield* assertCase(fixture, matrixFacts, `${policy}: minimum precedes lower bound`, {
      policy,
      range: { min: 200 },
      selection: { categories: [metricGroup] },
    });
  });

it.layer(structuredTestLayer, { excludeTestServices: true })('structured PostgreSQL business cases', (suite) => {
  suite.effect('D26: carried terms agree with the reference under fixed freight and matching price filters', () =>
    Effect.gen(function* carriedMetrics() {
      const fixture = yield* acquire(english);
      const { memory, postgres, product, requestOf, scope } = fixture;
      const member = (key: string, hue: string, amount: number | null, fee: number | null) => ({
        facets: [facet(color, [hue]), facet(size, [medium])],
        fields: [],
        key,
        metrics: [metric(amount), { ...metric(fee), key: freight }],
      });
      const documents = [
        product('overlap', 'Overlap', {
          facets: [facet(size, [medium]), facet(color, [red])],
          members: [member('one', red, 100, 0), member('two', blue, 120, 10)],
        }),
        product('zero', 'Zero', { members: [member('three', red, 100, 10), member('four', blue, 0, 0)] }),
        product('unknown', 'Unknown', { members: [member('five', red, null, 0), member('six', blue, 100, 0)] }),
        product('blocked', 'Blocked', { members: [member('seven', red, 100, null)] }),
        product('alternative', 'Alternative', { members: [member('eight', blue, 100, 0)] }),
      ];
      for (const { projectionStore } of [postgres, memory]) {
        const ops = generationOps(fixture, projectionStore, generationOne);
        yield* ops.begin('1');
        yield* ops.activate(yield* ops.stage(documents));
      }
      const filters = [
        { kind: 'metric-range', max: { inclusive: true, value: '0' }, members: 'all', metric: freight },
        { kind: 'metric-range', members: 'matching', metric: price, min: { inclusive: true, value: '50' } },
      ] as const;
      for (const selection of [terms(color, [red]), []]) {
        const request = requestOf({
          counts: [
            { facet: color, kind: 'terms', limit: 3, values: [red, blue, 'absent'] },
            { facet: size, kind: 'terms', limit: 2, values: [medium, large] },
          ],
          filters: [...selection, ...filters],
        });
        const actual = yield* postgres.structuredStore.queryPage(request, scope);
        const reference = yield* memory.structuredStore.queryPage(request, scope);
        expect(actual.counts).toEqual(reference.counts);
        expect(actual.total).toBe(reference.total);
      }
    }),
  );

  suite.effect('D26: distinct prospective counts keep failures on separate member paths across pages', () =>
    Effect.gen(function* distinctTermCounts() {
      const fixture = yield* acquire();
      const green = 'green';
      const small = 's';
      yield* stage(fixture, [
        ...matrixFacts,
        {
          categories: [fit],
          id: 'another-match',
          members: [variant('first', red, medium, 100), variant('second', red, medium, 200)],
          title: 'D',
        },
        {
          categories: [metricGroup],
          id: 'shared-alternatives',
          members: [variant('rl', red, large, 100), variant('bm', blue, medium, 200)],
          productFacets: [facet(color, [green]), facet(size, [small])],
          title: 'F',
        },
        {
          categories: [metricGroup],
          id: 'fails-both',
          members: [variant('gs', green, small, 100), variant('ym', 'yellow', medium, 200)],
          productFacets: [facet(size, [small])],
          title: 'E',
        },
      ]);
      const request = fixture.requestOf({
        counts: [
          { facet: category, kind: 'terms', limit: 2, values: [fit, metricGroup] },
          { facet: color, kind: 'terms', limit: 3, values: [red, blue, green] },
          { facet: size, kind: 'terms', limit: 3, values: [medium, large, small] },
        ],
        filters: [...terms(color, [red]), ...terms(size, [medium])],
        pageSize: 1,
      });
      const first = yield* fixture.postgres.structuredStore.queryPage(request, fixture.scope);
      if (first.next === undefined) {
        throw new Error('Expected a second matching product');
      }
      const second = yield* fixture.postgres.structuredStore.queryPage(
        { ...request, after: first.next },
        fixture.scope,
      );
      assertPageRefs(fixture, [...first.hits, ...second.hits], [{ id: 'm-red' }, { id: 'another-match' }], 'red M');
      // Two-selections (red L, blue M) joins either expansion, never the base category count.
      // Shared-alternatives also joins blue and L. Its product green needs the blue M path,
      // and its product S needs the red L path: retaining only one failure bit loses a count.
      // Yellow M keeps fails-both eligible only for color. Green S fails both filters,
      // so its size bit must not make product S count; yellow is not a requested choice.
      for (const page of [first, second]) {
        expect(page.total).toBe(2);
        expect(page.counts).toEqual([
          {
            facet: category,
            kind: 'terms',
            values: [
              { count: 2, value: fit },
              { count: 0, value: metricGroup },
            ],
          },
          {
            facet: color,
            kind: 'terms',
            values: [
              { count: 2, value: red },
              { count: 5, value: blue },
              { count: 3, value: green },
            ],
          },
          {
            facet: size,
            kind: 'terms',
            values: [
              { count: 2, value: medium },
              { count: 5, value: large },
              { count: 3, value: small },
            ],
          },
        ]);
      }
    }),
  );
  suite.effect('H3-05/06 and H5-R06: add a choice, not a histogram; require one coherent member', () =>
    Effect.gen(function* prospective() {
      const fixture = yield* acquire();
      yield* stage(fixture, matrixFacts);
      const baseline = yield* assertCase(fixture, matrixFacts, 'M + red: L=2 and M=1', {
        countSizes: [large, medium],
        selection: { categories: [fit], colors: [red], sizes: [medium] },
      });
      expect(baseline.counts).toEqual([
        { count: 2, value: large },
        { count: 1, value: medium },
      ]);
      yield* assertCase(fixture, matrixFacts, 'ancestor category and coherent blue L', {
        selection: { categories: [fit], colors: [blue], sizes: [large] },
      });
      yield* assertCase(fixture, matrixFacts, 'width never compares different units', {
        selection: { categories: [fit], colors: [red, blue], width: { min: 9, unit: cm } },
      });
    }),
  );
  suite.effect('H3-08/09/10 and H5-R07: code compatibility, comparable minima, range and unknown ordering', () =>
    Effect.gen(function* policies() {
      const fixture = yield* acquire();
      yield* stage(fixture, matrixFacts);
      yield* Effect.forEach(
        policyCombinations,
        ([compatibility, policy]) => checkCombination(fixture, compatibility, policy),
        { discard: true },
      );
      yield* Effect.forEach(
        ['asc', 'desc'] as const,
        (order) =>
          Effect.gen(function* metricTies() {
            const answer = yield* assertCase(fixture, matrixFacts, `${order}: unknown last and ProductRef ties`, {
              order,
              selection: { categories: [metricGroup] },
            });
            const tiedKnown = ['known-a', 'known-b'];
            const lowest = 'two-selections';
            expect(idsOf(answer)).toEqual([
              ...(order === 'asc' ? [lowest, ...tiedKnown] : [...tiedKnown, lowest]),
              'unknown-a',
              'unknown-b',
            ]);
          }),
        { discard: true },
      );
    }),
  );
  suite.effect('H5-R01/05: preserve confirmed package and historical targets without fuzzy identity', () =>
    Effect.gen(function* exactTargets() {
      const fixture = yield* acquire();
      yield* stage(fixture, matrixFacts);
      yield* Effect.forEach(
        [gtinValue, historicalSku, '4006381333931', 'SKU-003'],
        (probe) =>
          assertCase(fixture, matrixFacts, probe, { codes: { compatibility: 'strict', probe }, order: 'relevance' }),
        { discard: true },
      );
    }),
  );
  suite.effect('H5-R12: a code is found by its prefix as it is typed, an exact code before it', () =>
    Effect.gen(function* codePrefixes() {
      const fixture = yield* acquire();
      yield* stage(fixture, matrixFacts);
      // SKU prefixes in any case and with the dash, a GTIN by its leading digits, a whole SKU exactly,
      // a retired SKU's prefix, and probes that start no code or are one character long.
      yield* Effect.forEach(
        ['sku-00', 'SKU-', 'SKU-002', '0400638', 'SKU-000', 'sku-01', 'S'],
        (probe) => assertCase(fixture, matrixFacts, `prefix ${probe}`, prefixed(probe)),
        { discard: true },
      );
      yield* assertCase(fixture, matrixFacts, 'prefix broad', prefixed('sku-0', 'broad'));
      // Member compatibility: the blue selection's own SKU, never the red one's.
      yield* assertCase(fixture, matrixFacts, 'prefix blue', { ...prefixed('SKU-00'), selection: { colors: [blue] } });
      const found = yield* assertCase(fixture, matrixFacts, 'prefix gtin', prefixed('0400638'));
      expect(found.hits.map(({ codePrefix, id }) => [id, codePrefix])).toEqual([['two-selections', true]]);
    }),
  );
  suite.effect('H2-03 / H5-R05: SQL reads do not infer facts from another admitted tenant scope', () =>
    Effect.gen(function* tenantNonInference() {
      const a = yield* acquire();
      const b = yield* acquireFixture();
      const query = 'shelf';
      const shared = 'shared-product';
      const ordinary = 'ordinary-product';
      const factsFor = (memberSize: string): readonly BusinessFact[] => [
        {
          codes: [{ kind: sku, state: current, target: shared, value: query }],
          id: shared,
          members: [variant('shared-member', red, memberSize, 100)],
          title: 'Code match',
        },
        { id: ordinary, members: [variant('ordinary-member', red, medium, 200)], title: query },
      ];
      const aFacts = factsFor(medium);
      const bFacts = factsFor(large);
      const change = (facts: readonly BusinessFact[]) =>
        facts.map((fact) => (fact.id === shared ? { ...fact, codes: [] } : fact));
      const read = (fixture: StructuredFixture, facts: readonly BusinessFact[], label: string) =>
        assertCase(
          fixture,
          facts,
          label,
          {
            codes: { compatibility: 'strict', probe: query },
            countSizes: [large, medium],
            order: 'relevance',
            selection: { colors: [red] },
            text: [judgment(ordinary, exactTitle, direct)],
          },
          fixture.lexicalOf(query),
        );
      yield* stage(a, aFacts);
      yield* stage(b, bFacts);
      expect(a.unit.tenantId).not.toBe(b.unit.tenantId);
      yield* assertRuntimeIsolation(a);
      yield* assertRuntimeIsolation(b);
      const aBefore = yield* read(a, aFacts, 'A before B changes');
      const bBefore = yield* read(b, bFacts, 'B before its change');
      const bChanged = change(bFacts);
      // Real staged/active generation overlap only: this fixture has no owner source table or CDC worker.
      const { activate: activateB } = yield* prepareGeneration(b, bChanged, true);
      expect(yield* read(b, bFacts, 'B still serves its active generation')).toEqual(bBefore);
      expect(yield* read(a, aFacts, 'A while B replacement is staged')).toEqual(aBefore);
      yield* activateB;
      const bAfter = yield* read(b, bChanged, 'B sees its own change');
      expect(idsOf(bBefore)).toEqual([shared, ordinary]);
      expect(idsOf(bAfter)).toEqual([ordinary]);
      expect(bAfter.counts).not.toEqual(bBefore.counts);
      expect(yield* read(a, aFacts, 'A after B changes')).toEqual(aBefore);

      const aChanged = change(aFacts);
      const { activate: activateA } = yield* prepareGeneration(a, aChanged, true);
      expect(yield* read(a, aFacts, 'A still serves its active generation')).toEqual(aBefore);
      expect(yield* read(b, bChanged, 'B while A replacement is staged')).toEqual(bAfter);
      yield* activateA;
      const aAfter = yield* read(a, aChanged, 'A sees its own change');
      expect(idsOf(aBefore)).toEqual([shared, ordinary]);
      expect(idsOf(aAfter)).toEqual([ordinary]);
      expect(aAfter.counts).not.toEqual(aBefore.counts);
      expect(yield* read(b, bChanged, 'B after A changes')).toEqual(bAfter);
    }),
  );
  suite.effect('H3 lexical table and H5-R01/02/03/05/08: judged targets and reasons on both page profiles', () =>
    Effect.gen(function* lexicalCases() {
      const fixture = yield* acquire();
      yield* stage(fixture, lexicalFacts);
      const { lexicalOf } = fixture;
      const enabled = { morphology: true };
      const tv = (active: boolean, foreign: boolean) => {
        const lexical = lexicalOf(tvQuery, enabled);
        const { request } = lexical;
        return {
          ...lexical,
          request: {
            ...request,
            policy: { ...request.policy, synonyms: true },
            rules: [
              {
                active,
                from: 'TV',
                kind: 'directed' as const,
                ref: ruleRef,
                revision,
                scope: foreign ? { ...request.scope, tenantId: '00000000-0000-4000-8000-000000000001' } : request.scope,
                to: ['televizor'] as const,
              },
            ],
          },
        };
      };
      const directHolders = [
        judgment(pin, exactTitle, direct),
        judgment('wall-holder', direct, direct),
        judgment('tv-holder', direct, direct),
      ];
      const cases = [
        { lexical: lexicalOf('drzak'), text: directHolders },
        // "sten" reaches "stěnu" only as a word prefix: still the direct tier, told apart in its evidence.
        { lexical: lexicalOf('sten drzak'), text: [judgment('wall-holder', direct, wordPrefix, direct)] },
        { lexical: lexicalOf(chairInflected, enabled), text: [judgment(chairId, morphology, morphology)] },
        {
          lexical: lexicalOf('stenami', enabled),
          text: [judgment('wall', morphology, morphology), judgment('wall-holder', morphology, morphology)],
        },
        {
          lexical: lexicalOf('stena', enabled),
          text: [judgment('wall', exactTitle, direct), judgment('wall-holder', morphology, morphology)],
        },
        { lexical: lexicalOf('detskeho stolu', enabled), text: [judgment('desk', morphology, morphology, morphology)] },
        { lexical: tv(true, false), text: [judgment('tv-holder', synonym, synonym, direct)] },
        { lexical: tv(false, false), text: [] },
        { lexical: tv(true, true), text: [] },
        {
          lexical: lexicalOf('drzaj', { typo: true }),
          text: [judgment(pin, typo, typo), judgment('wall-holder', typo, typo), judgment('tv-holder', typo, typo)],
        },
        { lexical: lexicalOf('drzaj'), text: [] },
        { lexical: lexicalOf(chairInflected), text: [] },
        { lexical: lexicalOf('sten drzak', { prefix: false }), text: [] },
        { lexical: lexicalOf('dřevěný', enabled), text: [] },
      ];
      yield* Effect.forEach(
        cases,
        ({ lexical, text }) =>
          Effect.forEach(
            [1, 5],
            (pageSize) =>
              assertCase(fixture, lexicalFacts, lexical.query, { order: 'relevance', text }, lexical, pageSize),
            { discard: true },
          ),
        { discard: true },
      );
      yield* assertCase(fixture, lexicalFacts, 'do not strip internal SKU punctuation', {
        codes: { compatibility: 'strict', probe: 'AB12' },
        order: 'relevance',
      });
    }),
  );
  suite.effect('Czech accents and letter case fold in both directions on the native corpus', () =>
    Effect.gen(function* accentFolding() {
      const fixture = yield* acquire();
      const facts = [
        { id: 'accented', title: 'Novák' },
        { id: 'upper', title: 'NOVAK' },
        { id: 'other', title: 'Nováček' },
      ];
      yield* stage(fixture, facts);
      const both = [judgment('accented', exactTitle, direct), judgment('upper', exactTitle, direct)];
      for (const query of ['Novak', 'novák', 'NOVÁK']) {
        for (const pageSize of [1, 5]) {
          yield* assertCase(
            fixture,
            facts,
            query,
            { order: 'relevance', text: both },
            fixture.lexicalOf(query),
            pageSize,
          );
        }
      }
    }),
  );
  suite.effect('H5-R02: lexical tiers in default and configured order', () =>
    Effect.gen(function* lexicalTiers() {
      const fixture = yield* acquire();
      const facts = [
        { id: 'exact-wall', title: wall },
        { id: 'direct-wall', title: 'Stěna panel' },
        { id: 'inflected-wall', title: 'Stěnu' },
        { id: 'synonymous-wall', title: 'Zeď' },
        { id: 'typo-wall', title: 'Stenb' },
      ];
      yield* stage(fixture, facts);
      const { query, request } = fixture.lexicalOf('stena', { morphology: true, typo: true });
      const lexical: NonNullable<Request['lexical']> = {
        query,
        request: {
          ...request,
          policy: { ...request.policy, synonyms: true },
          rules: [
            { active: true, from: query, kind: 'directed', ref: ruleRef, revision, scope: request.scope, to: ['zeď'] },
          ],
        },
      };
      const text = [
        judgment('exact-wall', exactTitle, direct),
        judgment('direct-wall', direct, direct),
        judgment('inflected-wall', morphology, morphology),
        judgment('synonymous-wall', synonym, synonym),
        judgment('typo-wall', typo, typo),
      ];
      yield* assertCase(fixture, facts, 'default tiers', { order: 'relevance', text }, lexical);
      yield* assertCase(
        fixture,
        facts,
        'configured tiers',
        { order: 'relevance', priorities: [exactTitle, historicalCode, direct, synonym, morphology, typo], text },
        lexical,
      );
    }),
  );
  suite.effect('H5-R04: scoped English typo and synonym, without Czech translation', () =>
    Effect.gen(function* englishCases() {
      const fixture = yield* acquire(english);
      const facts = [
        { id: phone, title: phone },
        { id: 'seat', title: 'Chair' },
        { id: chairId, title: chair },
      ];
      yield* stage(fixture, facts);
      const lexical = (query: string, useTypo: boolean): NonNullable<Request['lexical']> => {
        const { request } = fixture.lexicalOf(query, { typo: useTypo });
        return { query, request: { ...request, scope: { ...request.scope, actualLanguage: english } } };
      };
      const scoped = (activeLanguage: 'cs' | 'en'): NonNullable<Request['lexical']> => {
        const { query, request } = lexical('handset', false);
        return {
          query,
          request: {
            ...request,
            policy: { ...request.policy, synonyms: true },
            rules: [
              {
                active: true,
                from: query,
                kind: 'directed',
                ref: ruleRef,
                revision,
                scope: { ...request.scope, actualLanguage: activeLanguage },
                to: [phone],
              },
            ],
          },
        };
      };
      yield* assertCase(
        fixture,
        facts,
        'EN transposition',
        { order: 'relevance', text: [judgment(phone, typo, typo)] },
        lexical('phnoe', true),
      );
      yield* assertCase(
        fixture,
        facts,
        'EN scoped synonym',
        { order: 'relevance', text: [judgment(phone, synonym, synonym)] },
        scoped(english),
      );
      yield* assertCase(fixture, facts, 'CS rule does not affect EN', { order: 'relevance', text: [] }, scoped('cs'));
      yield* assertCase(
        fixture,
        facts,
        'CS query does not translate in EN',
        { order: 'relevance', text: [] },
        lexical(chairInflected, false),
      );
      yield* assertCase(
        fixture,
        facts,
        'Židle is independently searchable in EN',
        { order: 'relevance', text: [judgment(chairId, exactTitle, direct)] },
        lexical(chair, false),
      );
    }),
  );
  suite.effect('H3-05/06: split witnesses and prospective matching-selection minima', () =>
    Effect.gen(function* prospectiveWitnesses() {
      const split = yield* acquire();
      const splitFacts = [
        { id: 'split', members: [variant(redId, red, large, 100), variant(blueId, blue, medium, 300)], title: 'Split' },
      ];
      yield* stage(split, splitFacts);
      const blueOnly = { colors: [blue] };
      const largeOnly = { sizes: [large] };
      const blueAnswer = yield* assertCase(split, splitFacts, 'blue alone; adding L cannot use red L', {
        countSizes: [large],
        selection: blueOnly,
      });
      expect(blueAnswer.total).toBe(1);
      expect(blueAnswer.counts).toEqual([{ count: 0, value: large }]);
      expect((yield* assertCase(split, splitFacts, 'L alone', { selection: largeOnly })).total).toBe(1);
      expect(
        (yield* assertCase(split, splitFacts, 'blue AND L', { selection: { ...blueOnly, ...largeOnly } })).total,
      ).toBe(0);

      const both = yield* acquireFixture();
      const bothFacts = [
        {
          id: 'both-red',
          members: [variant('first', red, medium, 300), variant('second', red, large, 100)],
          title: 'Both red',
        },
      ];
      yield* stage(both, bothFacts);
      const selection = { colors: [red], sizes: [medium] };
      const distinct = yield* assertCase(both, bothFacts, 'two witnesses count as one Product', {
        countSizes: [large],
        selection,
      });
      expect(distinct.counts).toEqual([{ count: 1, value: large }]);
      const metricTest = { policy: 'matching', range: { min: 200 } } as const;
      const narrowed = yield* assertCase(both, bothFacts, 'M alone clears lower bound', {
        ...metricTest,
        countSizes: [large],
        selection,
      });
      const expanded = yield* assertCase(both, bothFacts, 'adding cheaper L drops the minimum below the bound', {
        ...metricTest,
        selection: { ...selection, sizes: [medium, large] },
      });
      expect(narrowed.total).toBe(1);
      expect(expanded.total).toBe(0);
      expect(narrowed.counts).toEqual([{ count: expanded.total, value: large }]);
    }),
  );
  suite.effect('browse: empty selections, folded name ties, and capped member evidence', () =>
    Effect.gen(function* browse() {
      const fixture = yield* acquire();
      const facts = [
        { id: 'zebra', title: 'Zebra' },
        { id: 'a-accent', title: 'Ábel' },
        { id: 'url', title: 'https://a' },
        { id: 'hyphen', title: 'https-a' },
        { id: 'www-dot', title: 'www.' },
        { id: 'www-dash', title: 'www-a' },
        {
          id: 'z-plain',
          members: Array.from({ length: 6 }, (_, index) =>
            variant(`member-${index}`, red, medium, index === 5 ? 10 : 100),
          ),
          title: 'Abel',
        },
      ];
      yield* stage(fixture, facts);
      const plain = yield* assertCase(fixture, facts, 'folded title, then original title', {});
      expect(idsOf(plain)).toEqual(['z-plain', 'a-accent', 'hyphen', 'url', 'www-dash', 'www-dot', 'zebra']);
      expect(
        yield* assertCase(fixture, facts, 'empty selections equal unrestricted browse', {
          selection: { categories: [], colors: [], sizes: [] },
        }),
      ).toEqual(plain);
      const selection = { colors: [red] };
      const restricted = yield* assertCase(fixture, facts, 'a real member is required', { selection });
      expect(idsOf(restricted)).toEqual(['z-plain']);
      const ranged = yield* assertCase(fixture, facts, 'hidden sixth witness determines minimum and range admission', {
        policy: 'matching',
        range: { max: 10 },
        selection,
      });
      expect(ranged.total).toBe(1);
      expect(ranged.hits[0]?.price).toBe(10);
      expect(ranged.hits[0]?.matchedMembers).toEqual(['member-0', 'member-1', 'member-2', 'member-3', 'member-4']);
    }),
  );
  suite.effect('exact code, title and ordinary text compete on the same query', () =>
    Effect.gen(function* codeAndText() {
      const fixture = yield* acquire();
      const query = 'panel';
      const exact = 'exact-panel';
      const lower = 'lower-panel';
      const protectedId = 'current-panel';
      const retired = 'retired-panel';
      const dual = 'dual-panel';
      const historical = [{ kind: sku, state: 'historical', target: retired, value: query }] as const;
      const facts: readonly BusinessFact[] = [
        {
          codes: [{ kind: sku, state: current, target: protectedId, value: query }],
          id: protectedId,
          title: 'Current model',
        },
        { id: exact, title: query },
        { id: lower, title: 'Display panel' },
        { codes: historical, id: retired, title: 'A legacy' },
        { codes: historical, id: dual, title: 'Z panel' },
      ];
      yield* stage(fixture, facts);
      const lexical = fixture.lexicalOf(query);
      const base = { codes: { compatibility: 'strict', probe: query }, order: 'relevance' } as const;
      // Restrict the pin comparison to its three witnesses without changing the query.
      const separate = yield* acquireFixture();
      const pinFacts = facts.slice(0, 3);
      yield* stage(separate, pinFacts);
      const pinLexical = separate.lexicalOf(query);
      const pinTest = { ...base, text: [judgment(exact, exactTitle, direct), judgment(lower, direct, direct)] };
      const unpinned = yield* assertCase(separate, pinFacts, 'protected, exact, lower', pinTest, pinLexical);
      const pinned = yield* assertCase(
        separate,
        pinFacts,
        'ordinary pin cannot cross current code',
        { ...pinTest, pin: lower },
        pinLexical,
      );
      expect(idsOf(unpinned)).toEqual([protectedId, exact, lower]);
      expect(idsOf(pinned)).toEqual([protectedId, lower, exact]);
      expect(pinned.total).toBe(unpinned.total);
      expect(pinned.hits.toSorted(byId)).toEqual(unpinned.hits.toSorted(byId));

      const tierTest = { ...pinTest, text: [...pinTest.text, judgment(dual, direct, direct)] };
      const standard = yield* assertCase(
        fixture,
        facts,
        'exact title precedes historical by default',
        tierTest,
        lexical,
      );
      const configured = yield* assertCase(
        fixture,
        facts,
        'direct outranks historical in the configured permutation',
        {
          ...tierTest,
          priorities: [exactTitle, direct, historicalCode, morphology, synonym, typo],
        },
        lexical,
      );
      const directFirst = yield* assertCase(
        fixture,
        facts,
        'the exact title also qualifies for the direct tier',
        { ...tierTest, priorities: [direct, exactTitle, historicalCode, morphology, synonym, typo] },
        lexical,
      );
      expect(idsOf(standard)).toEqual([protectedId, exact, dual, retired, lower]);
      expect(directFirst.hits.find(({ id }) => id === exact)?.tier).toBe(direct);
      expect(standard.hits.find(({ id }) => id === dual)?.tier).toBe(historicalCode);
      expect(configured.hits.find(({ id }) => id === dual)?.tier).toBe(direct);
      expect(configured.total).toBe(standard.total);
      expect(configured.hits.map(({ tier: _tier, ...hit }) => hit).toSorted(byId)).toEqual(
        standard.hits.map(({ tier: _tier, ...hit }) => hit).toSorted(byId),
      );
    }),
  );
  suite.effect('H5-R08: default five and configured two partition the same six suggestions', () =>
    Effect.gen(function* suggestionLimits() {
      const fixture = yield* acquire();
      const query = 'lamp';
      const facts = Array.from({ length: 6 }, (_, index) => ({ id: `lamp-${index}`, title: `${query} ${index}` }));
      yield* stage(fixture, facts);
      const lexical = fixture.lexicalOf(query);
      const test = { order: 'relevance', text: facts.map(({ id }) => judgment(id, direct, direct)) } as const;
      const defaultProductSuggestionLimit = 5;
      const defaults = yield* assertCase(fixture, facts, 'five then one', test, lexical, defaultProductSuggestionLimit);
      const configured = yield* assertCase(fixture, facts, 'two per page', test, lexical, 2);
      expect(idsOf(defaults)).toEqual(facts.map(({ id }) => id));
      expect(configured).toEqual(defaults);
    }),
  );
  suite.effect(
    'H5-F02: lexical candidates are exhaustive beyond ten thousand',
    () =>
      Effect.gen(function* exhaustiveLexical() {
        const fixture = yield* acquire();
        const query = 'lantern';
        const facts = Array.from({ length: 10_001 }, (_, index) => ({
          id: `lantern-${String(index).padStart(5, '0')}`,
          title: query,
        }));
        yield* stage(fixture, facts);
        const test = { order: 'relevance', text: facts.map(({ id }) => judgment(id, exactTitle, direct)) } as const;
        expect(evaluateBusinessCase(facts, test).total).toBeGreaterThan(10_000);
        const answer = yield* assertCase(
          fixture,
          facts,
          'exhaustive lexical traversal',
          test,
          fixture.lexicalOf(query),
          200,
        );
        expect(idsOf(answer).at(10_000)).toBe('lantern-10000');
      }),
    // Staging 10,001 entries and reading all of them took 115 s of the earlier 120 s on CI.
    300_000,
  );
  suite.effect('H5-R09: invalidated coverage is unavailable, not zero hits', () =>
    Effect.gen(function* coverageLost() {
      const fixture = yield* acquire();
      yield* stage(fixture, lexicalFacts);
      const { context, postgres, requestOf, scope, unit } = fixture;
      const request = requestOf({ pageSize: 1 });
      const initial = yield* postgres.structuredStore.queryPage(request, scope);
      expect(initial.total).toBe(lexicalFacts.length);
      yield* postgres.projectionStore.invalidate({ ...unit, changeKey: 'coverage-lost' }, context);
      const unavailable = yield* postgres.structuredStore.queryPage(request, scope).pipe(
        Effect.as(false),
        Effect.catchTag('CoreSearchProjectionUnavailable', () => Effect.succeed(true)),
      );
      expect(unavailable).toBe(true);
    }),
  );
});
