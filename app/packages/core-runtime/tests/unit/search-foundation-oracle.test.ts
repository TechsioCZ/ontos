import { Effect, Option, Result, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ListAccessConditionSchema } from '../../src/access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../src/access/decision/list-access.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import {
  admitCoreSearchStaffUnit,
  allCoreSearchEntryDecisions,
  coreSearchEntryUniformity,
  coreSearchStaffAuthorizationDigest,
  coreSearchStaffEffectiveAuthorization,
  CoreSearchStaffEntryWriteSchema,
  CoreSearchStaffEpochCommandSchema,
  coreSearchStaffLegalEntityFits,
  decideCoreSearchEntryTerms,
  evaluateCoreSearchSegmentedQuery,
  joinCoreSearchSlots,
  joinCoreSearchVectorSegments,
  layoutCoreSearchFieldValues,
  segmentCoreSearchFacetValues,
  segmentCoreSearchFields,
  segmentCoreSearchVector,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitDeclaration,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
} from '../../src/search/foundation/contracts.ts';
import { CoreSearchStaffNotProvisioned } from '../../src/search/foundation/staff-not-provisioned.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionHitSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../../src/search/projection.ts';
import type { CoreSearchStructuredBinding } from '../../src/search/projection.ts';
import { buildStructuredIndexDocument } from '../../src/search/structured/build.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  compareCoreSearchText,
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredCursorAfter,
  CoreSearchStructuredCursorSchema,
  coreSearchStructuredDocumentViolation,
  CoreSearchStructuredDocumentSchema,
  CoreSearchStructuredPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import { evaluateStructuredPage } from '../../src/search/structured/evaluate.ts';
import { makeInMemoryCoreSearchStaffCorpus } from '../../src/search/structured/in-memory.ts';
import type {
  InMemoryCoreSearchStaffCorpus,
  InMemoryCoreSearchStaffCorpusInput,
} from '../../src/search/structured/in-memory.ts';
import { STRUCTURED_SEGMENT_POSITIONS, structuredValueKey } from '../../src/search/structured/model.ts';
import type {
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  TsQueryLexemeNode,
  TsQueryNode,
} from '../../src/search/structured/model.ts';
import { evaluateTsQuery, simplifyTsQuery } from '../../src/search/structured/tsquery.ts';

/*
 * The foundation oracle over the unified staff corpus: the real builder, compiler and evaluator
 * behind the visibility of the caller. Every expectation is a fact about the answer a caller gets.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const firstEntity = '30000000-0000-4000-8000-000000000001';
const secondEntity = '30000000-0000-4000-8000-000000000002';
const me = '40000000-0000-4000-8000-000000000008';
/** Identifiers with hex letters: their uppercase spelling is another, noncanonical spelling. */
const letteredEntity = '3000000a-0000-4000-8000-00000000000b';
const letteredPrincipal = '4000000c-0000-4000-8000-00000000000d';
const colleague = '40000000-0000-4000-8000-000000000009';
const SECONDARY = 'secondary';
const BODY = 'body';
const COLOR = 'color';
const SIZE = 'size';
const BRAND = 'brand';
const CATEGORY = 'category';
const TERMS = 'terms';
const RED = 'red';
const SMALL = 'S';
const MEDIUM = 'M';
const KRATKA = 'Kratka';
const EVA = 'Eva Kratka';
const NOVAK = 'Jan Novák';
const VARIANT_A_COLOR = 'variant-a-color';
const MODRA = 'modrá';
const MODRA_QUERY = 'modra';
const SHARED_ID = 'shared-id';
const PARTY_NOVAK = 'party-novak';
const JACKET_CODE = 'JK-1';

const principalOf = (tenant: string) =>
  ({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:core-search-foundation-oracle-test',
    authMethod: 'session',
    principalId: me,
    tenantId: tenant,
  }) as const;
const correlationId = 'core-search-foundation-oracle-test';
/** A tenant-wide scope: no established legal entity. */
const scopeOf = (tenant: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)(principalOf(tenant)),
  correlationId,
});
/** A company-scoped scope of the corpus tenant: the legal entity is established. */
const companyScopeOf = (legalEntityId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({ ...principalOf(tenantId), legalEntityId }),
  correlationId,
});
const scope = scopeOf(tenantId);
/** A canonical row handle no entry of any corpus here has. */
const UNKNOWN_ROW_ID = '00000000-0000-4000-8000-000000000000';
/** The largest PostgreSQL bigint, and one more. */
const BIGINT_MAX = '9223372036854775807';
const BIGINT_OVER = '9223372036854775808';

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: SECONDARY, typo: true, weightClass: 'B' },
    { key: BODY, typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: 'ontos-search',
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const bindingOf = (lexical: typeof LexicalScopeSchema.Encoded): CoreSearchStructuredBinding => {
  const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexical);
  return { fingerprint: profileFingerprint, lexicalScope, profile, slicePin: coreSearchStableJson(lexicalScope) };
};
const binding = bindingOf(lexicalScopeInput);
const corpusInput = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId,
};
const corpus = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput);

const party: CoreSearchStaffUnitInput = {
  moduleId: 'party-registry',
  resourceType: 'party-registry.party',
  writerModuleKey: 'party-registry',
};
const catalog: CoreSearchStaffUnitInput = {
  moduleId: 'catalog',
  resourceType: 'catalog.product',
  writerModuleKey: 'catalog',
};
const projects: CoreSearchStaffUnitInput = {
  moduleId: 'projects',
  resourceType: 'projects.project',
  writerModuleKey: 'projects',
};

const supported: CoreSearchStaffUnitDeclaration = {
  dimensions: ['assigned', 'legal-entity', 'record-key'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  legalEntityScope: 'required',
  searchable: true,
};
const admitted = (unit: CoreSearchStaffUnitInput): CoreSearchStaffUnitRegistration => ({
  declaration: supported,
  unit,
});

const condition = Schema.decodeSync(ListAccessConditionSchema);
const everyRow: ListAccessPredicate = { groups: [] };
const assignedToMe: ListAccessPredicate = {
  groups: [
    { clauses: [{ conditions: [condition({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } })] }] },
  ],
};
const grant = (
  unit: CoreSearchStaffUnitInput,
  predicate: ListAccessPredicate,
  hidden: Partial<Pick<CoreSearchStaffAuthorizedUnit, 'hiddenTitle' | 'hiddenWeightClasses'>> = {},
): CoreSearchStaffAuthorizedUnit => ({
  hiddenTitle: hidden.hiddenTitle ?? false,
  hiddenWeightClasses: hidden.hiddenWeightClasses ?? [],
  legalEntityIds: [firstEntity],
  predicate,
  tenantWide: false,
  unit,
});
const assignedTo = (principalId: string): ListAccessPredicate => ({
  groups: [
    { clauses: [{ conditions: [condition({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId } })] }] },
  ],
});
/** Another, noncanonical spelling of an identifier with hex letters. */
const upper = (id: string): string => id.toUpperCase();
const authorization: CoreSearchStaffAuthorization = {
  units: [grant(party, assignedToMe), grant(catalog, everyRow)],
};

const corpusOf = (overrides: Partial<InMemoryCoreSearchStaffCorpusInput> = {}) =>
  makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus,
    units: [admitted(party), admitted(catalog), admitted(projects)],
    ...overrides,
  });
const makeCorpus = corpusOf();

const writerOf = (store: InMemoryCoreSearchStaffCorpus, unit: CoreSearchStaffUnitInput) =>
  store.writer(unit.writerModuleKey);
const begin = (store: InMemoryCoreSearchStaffCorpus, unit: CoreSearchStaffUnitInput) =>
  writerOf(store, unit).changeEpoch({ kind: 'begin', unit }, scope);
const flip = (store: InMemoryCoreSearchStaffCorpus, unit: CoreSearchStaffUnitInput, from: string, to: string) =>
  writerOf(store, unit).changeEpoch({ expectedEpoch: from, kind: 'flip', nextEpoch: to, unit }, scope);

/** Opens and serves epoch 1 of every unit. */
const serveFirstEpochs = (store: InMemoryCoreSearchStaffCorpus) =>
  Effect.forEach(
    [party, catalog, projects],
    (unit) => begin(store, unit).pipe(Effect.andThen(flip(store, unit, '0', '1'))),
    { discard: true },
  );

interface EntrySpec {
  readonly assigned?: string;
  readonly legalEntityId?: string;
  readonly rebuildEpoch?: string;
  readonly structured?: Partial<CoreSearchStructuredDocumentInput>;
  readonly title: string;
  readonly unit: CoreSearchStaffUnitInput;
  readonly version?: string;
}
const listAccessOf = (resourceId: string, assigned: string | undefined) =>
  assigned === undefined
    ? { recordKey: resourceId, teamIds: [] }
    : { assigned: { _tag: 'Principal', principalId: assigned } as const, recordKey: resourceId, teamIds: [] };
const upsert = (resourceId: string, spec: EntrySpec): CoreSearchStaffEntryWriteInput => {
  const write = {
    columns: {
      legalEntityId: spec.legalEntityId ?? firstEntity,
      listAccess: listAccessOf(resourceId, spec.assigned),
      unit: spec.unit,
    },
    kind: 'upsert',
    resourceId,
    structured: {
      codes: [],
      facets: [],
      fields: [{ role: 'title', text: spec.title }],
      members: [],
      metrics: [],
      ...spec.structured,
    },
    title: spec.title,
    version: spec.version ?? '1',
  } as const;
  return spec.rebuildEpoch === undefined ? write : { ...write, rebuildEpoch: spec.rebuildEpoch };
};
const tombstone = (
  resourceId: string,
  unit: CoreSearchStaffUnitInput,
  version: string,
): CoreSearchStaffEntryWriteInput => ({
  kind: 'tombstone',
  resourceId,
  unit,
  version,
});
const unitOfWrite = (write: CoreSearchStaffEntryWriteInput): CoreSearchStaffUnitInput =>
  write.kind === 'upsert' ? write.columns.unit : write.unit;
const writeOne = (store: InMemoryCoreSearchStaffCorpus, write: CoreSearchStaffEntryWriteInput) =>
  writerOf(store, unitOfWrite(write)).write(write, scope);
const writeAll = (store: InMemoryCoreSearchStaffCorpus, writes: readonly CoreSearchStaffEntryWriteInput[]) =>
  Effect.forEach(writes, (write) => writeOne(store, write), { discard: true });

const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
const lexicalOf = (query: string, typo = false) => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return {
    query,
    request: {
      policy: {
        morphology: { kind: 'disabled' },
        prefix: false,
        synonyms: false,
        typo: typo ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
      },
      rules: [],
      scope: lexicalScopeInput,
      slots: [slot(first, 0), ...rest.map((text, index) => slot(text, index + 1))],
    } satisfies LexicalRequestInput,
  };
};
const request = (
  overrides: Partial<CoreSearchStructuredPageRequestInput> = {},
): CoreSearchStructuredPageRequestInput => ({
  binding: 'staff-oracle',
  counts: [],
  filters: [],
  include: { matchedMembers: 50, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
  ...overrides,
});
const relevance = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
} as const;
/** The page after `page` under the same request, or null on the last page. */
const following = (
  store: InMemoryCoreSearchStaffCorpus,
  base: CoreSearchStructuredPageRequestInput,
  page: CoreSearchStructuredPage,
  under: CoreSearchStaffAuthorization,
) => (page.next === undefined ? Effect.succeed(null) : store.queryPage({ ...base, after: page.next }, under, scope));

const titles = (page: CoreSearchStructuredPage | null): readonly string[] =>
  page?.hits.map(({ document }) => document.title) ?? [];
const refs = (page: CoreSearchStructuredPage | null): readonly string[] =>
  page?.hits.map(({ document }) => `${document.ref.moduleId}/${document.ref.resourceId}`) ?? [];

const isInvalid = Schema.is(CoreSearchProjectionInvalid);
const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);
const isUnavailable = Schema.is(CoreSearchProjectionUnavailable);
const lexeme = (text: string): TsQueryLexemeNode => ({ kind: 'lexeme', prefix: false, text });
const source = (fact: string, grants: { readonly display?: boolean; readonly match?: boolean } = {}) => ({
  fact,
  grants: { display: grants.display ?? true, match: grants.match ?? true },
  locale: 'cs',
  revision: '3',
});
/** The occurrence decision of the first slot over its first matched role. */
const decision = (page: CoreSearchStructuredPage, hit = 0) => page.hits[hit]?.slots?.[0]?.occurrences?.[0];
type MemberInput = CoreSearchStructuredDocumentInput['members'][number];
type FacetValues = MemberInput['facets'][number]['values'];
const termValues = ([first, ...rest]: readonly [string, ...string[]]): FacetValues => [
  { kind: 'term', value: first },
  ...rest.map((value) => ({ kind: 'term', value }) as const),
];

const variant = (key: string, color: string, size: string): MemberInput => ({
  facets: [
    { facet: COLOR, values: [{ kind: 'term', value: color }] },
    { facet: SIZE, values: [{ kind: 'term', value: size }] },
  ],
  fields: [{ role: SECONDARY, text: color }],
  key,
  metrics: [],
});
const shirt = upsert('p-shirt', {
  structured: {
    facets: [{ facet: BRAND, values: [{ kind: 'term', value: 'ontos' }] }],
    members: [variant('a', RED, SMALL), variant('b', 'blue', MEDIUM)],
  },
  title: 'Tričko',
  unit: catalog,
});

const jacketStructured: Partial<CoreSearchStructuredDocumentInput> = {
  codes: [{ kind: 'sku', source: source('sku-fact'), state: 'current', target: 'p-jacket', value: JACKET_CODE }],
  fields: [
    { role: 'title', source: source('title-fact'), text: 'Kožená bunda' },
    { role: BODY, source: source('care-fact'), text: 'Kožená bunda vyžaduje péči' },
  ],
  members: [
    {
      facets: [{ facet: SIZE, values: [{ kind: 'term', value: SMALL }] }],
      fields: [{ role: SECONDARY, source: source(VARIANT_A_COLOR), text: MODRA }],
      key: 'a',
      metrics: [],
    },
    {
      facets: [{ facet: SIZE, values: [{ kind: 'term', value: MEDIUM }] }],
      fields: [{ role: SECONDARY, source: source('variant-b-color'), text: MODRA }],
      key: 'b',
      metrics: [],
    },
  ],
};
const jacket = upsert('p-jacket', { structured: jacketStructured, title: 'Kožená bunda', unit: catalog });

/** 64 distinct term values of one facet. */
const sixtyFourValues = (facet: number): FacetValues =>
  termValues([`value-${facet}-0`, ...Array.from({ length: 63 }, (_, value) => `value-${facet}-${value + 1}`)]);
const categoryOf = (index: number) => `category-${String(index).padStart(3, '0')}`;
const hiddenFailure = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);

const violation = (structured: Partial<CoreSearchStructuredDocumentInput>) =>
  coreSearchStructuredDocumentViolation(
    Schema.decodeUnknownSync(CoreSearchStructuredDocumentSchema)({
      codes: [],
      facets: [],
      fields: [],
      members: [],
      metrics: [],
      ...structured,
    }),
    profile,
  );

describe('member-path coherence', () => {
  it.effect('red on member A and M on member B is not a red/M hit', () =>
    Effect.gen(function* coherence() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [shirt]);
      const filtered = (color: string, size: string) =>
        store.queryPage(
          request({
            filters: [
              { facet: COLOR, kind: TERMS, values: [color] },
              { facet: SIZE, kind: TERMS, values: [size] },
            ],
          }),
          authorization,
          scope,
        );
      const split = yield* filtered(RED, MEDIUM);
      const coherent = yield* filtered(RED, SMALL);
      // Text and filter on one path too: "red" is the text of member A, M the size of member B.
      const textAndFilter = yield* store.queryPage(
        request({ filters: [{ facet: SIZE, kind: TERMS, values: [MEDIUM] }], lexical: lexicalOf(RED) }),
        authorization,
        scope,
      );
      expect([split.total, split.hits]).toStrictEqual([0, []]);
      expect([coherent.total, coherent.hits.map(({ matchedMembers }) => matchedMembers)]).toStrictEqual([1, [['a']]]);
      expect([textAndFilter.total, textAndFilter.hits]).toStrictEqual([0, []]);
    }),
  );

  it.effect('an entry-level decision is taken only where it equals the member-path answer', () =>
    Effect.gen(function* entryFirst() {
      const members = [
        {
          valueKeys: [
            structuredValueKey(BRAND, 'ontos'),
            structuredValueKey(COLOR, RED),
            structuredValueKey(SIZE, SMALL),
          ],
        },
        {
          valueKeys: [
            structuredValueKey(BRAND, 'ontos'),
            structuredValueKey(COLOR, 'blue'),
            structuredValueKey(SIZE, MEDIUM),
          ],
        },
      ];
      const uniformity = coreSearchEntryUniformity(members);
      const decide = (facet: string, value: string) =>
        decideCoreSearchEntryTerms(uniformity, [structuredValueKey(facet, value)]);
      expect([decide(BRAND, 'ontos'), decide(COLOR, RED), decide(COLOR, 'green')]).toStrictEqual([
        'every-path',
        'member-paths',
        'no-path',
      ]);
      expect(allCoreSearchEntryDecisions([decide(COLOR, RED), decide(SIZE, MEDIUM)])).toBe('member-paths');
      expect(allCoreSearchEntryDecisions([decide(BRAND, 'ontos'), decide(COLOR, 'green')])).toBe('no-path');
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [shirt]);
      const filtered = (facet: string, value: string) =>
        store.queryPage(request({ filters: [{ facet, kind: TERMS, values: [value] }] }), authorization, scope);
      // every-path: every member is a matched path; no-path: no hit.
      expect((yield* filtered(BRAND, 'ontos')).hits.map(({ matchedMembers }) => matchedMembers)).toStrictEqual([
        ['a', 'b'],
      ]);
      expect((yield* filtered(COLOR, 'green')).total).toBe(0);
    }),
  );
});

describe('exact totals and prospective facets', () => {
  it.effect('are taken over the whole authorized population and never narrowed by the cursor', () =>
    Effect.gen(function* totals() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      const product = (id: string, category: string) =>
        upsert(id, {
          structured: { facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: category }] }] },
          title: `Produkt ${id}`,
          unit: catalog,
        });
      yield* writeAll(store, [
        product('p-1', 'shoes'),
        product('p-2', 'shoes'),
        product('p-3', 'shirts'),
        product('p-4', 'shirts'),
        product('p-5', 'hats'),
      ]);
      const filtered = request({
        counts: [{ facet: CATEGORY, kind: TERMS, limit: 10 }],
        filters: [{ facet: CATEGORY, kind: TERMS, values: ['shoes', 'shirts'] }],
        pageSize: 2,
      });
      const first = yield* store.queryPage(filtered, authorization, scope);
      const second = yield* following(store, filtered, first, authorization);
      const expectedCounts = [
        {
          facet: CATEGORY,
          kind: TERMS,
          // Prospective: the count of a value is the total once it joins the selection of its facet.
          values: [
            { count: 5, value: 'hats' },
            { count: 4, value: 'shirts' },
            { count: 4, value: 'shoes' },
          ],
        },
      ];
      expect([first.total, second?.total]).toStrictEqual([4, 4]);
      expect([first.counts, second?.counts]).toStrictEqual([expectedCounts, expectedCounts]);
      expect([...titles(first), ...titles(second)]).toStrictEqual([
        'Produkt p-1',
        'Produkt p-2',
        'Produkt p-3',
        'Produkt p-4',
      ]);
    }),
  );
});

const visibleEntries = [
  upsert(PARTY_NOVAK, { assigned: me, title: NOVAK, unit: party }),
  upsert('party-kratka', { assigned: me, title: EVA, unit: party }),
  upsert('catalog-kratka', {
    structured: { facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: 'books' }] }] },
    title: 'Kratka kniha',
    unit: catalog,
  }),
];
const typoNeighbours = ['kratke', 'kratki', 'kratko', 'kratku', 'kratkv', 'kratkz'];
const staffReads = (
  store: InMemoryCoreSearchStaffCorpus,
  under: CoreSearchStaffAuthorization,
  readScope: OperationalScope = scope,
) =>
  Effect.all(
    [
      store.queryPage(request({ lexical: lexicalOf('kratky', true), pageSize: 1 }), under, readScope),
      store.queryPage(
        request({ counts: [{ facet: CATEGORY, kind: TERMS, limit: 10 }], lexical: lexicalOf('kratka') }),
        under,
        readScope,
      ),
      store.queryPage(request({ counts: [{ facet: CATEGORY, kind: TERMS, limit: 10 }] }), under, readScope),
    ],
    { concurrency: 1 },
  );

describe('staff visibility', () => {
  /** Arbitrarily strong matches the caller may not see, each hidden by another rule. */
  const hiddenEntries = [
    // Another legal entity: an exact title match.
    upsert('party-other-entity', { assigned: me, legalEntityId: secondEntity, title: KRATKA, unit: party }),
    // Assigned to a colleague: the row predicate denies it.
    upsert('party-colleague', { assigned: colleague, title: 'Kratka kratka kratka', unit: party }),
    // A registered unit outside the authorized unit set.
    upsert('project-kratka', { title: KRATKA, unit: projects }),
    // Six typo neighbours of the query term, frequent enough to take every typo slot.
    ...typoNeighbours.flatMap((term) =>
      Array.from({ length: 8 }, (_, copy) =>
        upsert(`catalog-hidden-${term}-${copy}`, {
          legalEntityId: secondEntity,
          structured: { facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: 'hidden' }] }] },
          title: `${term} ${copy}`,
          unit: catalog,
        }),
      ),
    ),
  ];

  it.effect('is applied before matching, typo statistics, ordering, counting and limiting', () =>
    Effect.gen(function* nonInference() {
      const open = yield* makeCorpus;
      yield* serveFirstEpochs(open);
      yield* writeAll(open, visibleEntries);
      const crowded = yield* makeCorpus;
      yield* serveFirstEpochs(crowded);
      yield* writeAll(crowded, [...hiddenEntries, ...visibleEntries]);
      // An epoch that has not flipped serves nothing, however strong its match.
      expect(yield* begin(crowded, catalog)).toStrictEqual({ buildingEpoch: '2', servingEpoch: '1' });
      yield* writeAll(crowded, [upsert('catalog-next-epoch', { rebuildEpoch: '2', title: KRATKA, unit: catalog })]);
      const [typo, text, browse] = yield* staffReads(open, authorization);
      expect([titles(typo), typo.total]).toStrictEqual([[EVA], 2]);
      expect(titles(text)).toStrictEqual([EVA, 'Kratka kniha']);
      expect([browse.counts, browse.total]).toStrictEqual([
        [{ facet: CATEGORY, kind: TERMS, values: [{ count: 1, value: 'books' }] }],
        3,
      ]);
      // The whole pages, basis and cursor included, are identical.
      expect(yield* staffReads(crowded, authorization)).toStrictEqual([typo, text, browse]);
    }),
  );

  it.effect('is the intersection of the authorization with the selected company', () =>
    Effect.gen(function* selectedCompany() {
      const inBoth = (entry: CoreSearchStaffAuthorizedUnit): CoreSearchStaffAuthorizedUnit => ({
        ...entry,
        legalEntityIds: [secondEntity, firstEntity],
      });
      // Party and catalog in both companies, projects in the second company alone.
      const both: CoreSearchStaffAuthorization = {
        units: [...authorization.units.map(inBoth), { ...grant(projects, everyRow), legalEntityIds: [secondEntity] }],
      };
      const secondOnly = [
        upsert('party-second', { assigned: me, legalEntityId: secondEntity, title: KRATKA, unit: party }),
        upsert('project-second', { legalEntityId: secondEntity, title: KRATKA, unit: projects }),
        ...typoNeighbours.map((term) =>
          upsert(`catalog-second-${term}`, {
            legalEntityId: secondEntity,
            structured: { facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: 'second' }] }] },
            title: term,
            unit: catalog,
          }),
        ),
      ];
      // A project of the first company: the second company's project grant never admits it.
      const firstProject = upsert('project-first', { title: KRATKA, unit: projects });
      const open = yield* makeCorpus;
      yield* serveFirstEpochs(open);
      yield* writeAll(open, visibleEntries);
      const crowded = yield* makeCorpus;
      yield* serveFirstEpochs(crowded);
      yield* writeAll(crowded, [...secondOnly, firstProject, ...visibleEntries]);
      const inFirst = companyScopeOf(firstEntity);
      expect(coreSearchStaffEffectiveAuthorization(both, inFirst)).toStrictEqual(authorization);
      expect(coreSearchStaffEffectiveAuthorization(both, companyScopeOf(letteredEntity))).toStrictEqual({ units: [] });
      // Hits, totals, typo result, facets and the cursor basis are those of the first company alone.
      const alone = yield* staffReads(open, authorization, inFirst);
      expect(yield* staffReads(crowded, both, inFirst)).toStrictEqual(alone);
      expect(alone.map(titles)).toStrictEqual([[EVA], [EVA, 'Kratka kniha'], [EVA, NOVAK, 'Kratka kniha']]);
      // Tenant-wide, both companies are visible; the first company's project stays invisible.
      const everywhere = refs(yield* crowded.queryPage(request({ pageSize: 100 }), both, scope));
      expect(
        [
          'party-registry/party-second',
          'projects/project-second',
          'projects/project-first',
          'catalog/catalog-kratka',
        ].map((ref) => everywhere.includes(ref)),
      ).toStrictEqual([true, true, false, true]);
      expect(everywhere.length).toBe(visibleEntries.length + secondOnly.length);
    }),
  );

  it.effect('staff identifiers are canonical lowercase UUIDs; another spelling names nothing', () =>
    Effect.gen(function* canonicalIdentifiers() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      const lettered = (title: string, version: string) =>
        upsert('party-lettered', {
          assigned: letteredPrincipal,
          legalEntityId: letteredEntity,
          title,
          unit: party,
          version,
        });
      yield* writeAll(store, [lettered(KRATKA, '1')]);
      const next = lettered(EVA, '2');
      const respelledPrincipal = { _tag: 'Principal', principalId: upper(letteredPrincipal) } as const;
      const respelledAgent = { _tag: 'Agent', agentId: upper(letteredPrincipal) } as const;
      const refused =
        next.kind === 'upsert'
          ? yield* Effect.forEach(
              [
                { ...next, columns: { ...next.columns, legalEntityId: upper(letteredEntity) } },
                {
                  ...next,
                  columns: {
                    ...next.columns,
                    listAccess: { ...next.columns.listAccess, assigned: respelledPrincipal },
                  },
                },
                {
                  ...next,
                  columns: { ...next.columns, listAccess: { ...next.columns.listAccess, entrusted: respelledAgent } },
                },
                {
                  ...next,
                  columns: {
                    ...next.columns,
                    listAccess: { ...next.columns.listAccess, teamIds: [upper(letteredPrincipal)] },
                  },
                },
              ],
              (write) => hiddenFailure(writeOne(store, write)),
            )
          : [];
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true, true]);
      const authorizedAs = (legalEntityId: string, principalId: string): CoreSearchStaffAuthorization => ({
        units: [{ ...grant(party, assignedTo(principalId)), legalEntityIds: [legalEntityId] }],
      });
      const read = (under: CoreSearchStaffAuthorization, readScope: OperationalScope) =>
        store.queryPage(request(), under, readScope).pipe(Effect.map(titles));
      const canonical = authorizedAs(letteredEntity, letteredPrincipal);
      // The stored row is unchanged, and only canonical operands name it.
      expect(
        yield* Effect.all([
          read(canonical, scope),
          read(canonical, companyScopeOf(letteredEntity)),
          read(authorizedAs(upper(letteredEntity), letteredPrincipal), scope),
          read(canonical, companyScopeOf(upper(letteredEntity))),
          read(authorizedAs(letteredEntity, upper(letteredPrincipal)), scope),
        ]),
      ).toStrictEqual([[KRATKA], [KRATKA], [], [], []]);
      // A respelled legal entity is no legal entity: with a canonical one beside it, that one still admits.
      expect(
        coreSearchStaffEffectiveAuthorization(
          { units: [{ ...grant(party, everyRow), legalEntityIds: [upper(letteredEntity), letteredEntity] }] },
          scope,
        ),
      ).toStrictEqual({ units: [{ ...grant(party, everyRow), legalEntityIds: [letteredEntity] }] });
    }),
  );

  it.effect('follows a revocation, a reassignment and an epoch flip in the same step', () =>
    Effect.gen(function* revocation() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const search = store.queryPage(request({ lexical: lexicalOf('novak') }), authorization, scope);
      expect(titles(yield* search)).toStrictEqual([NOVAK]);
      yield* writeAll(store, [upsert(PARTY_NOVAK, { assigned: colleague, title: NOVAK, unit: party, version: '2' })]);
      expect((yield* search).total).toBe(0);
      yield* writeAll(store, [upsert(PARTY_NOVAK, { assigned: me, title: NOVAK, unit: party, version: '3' })]);
      expect((yield* search).total).toBe(1);
      // A rebuild of the party unit: epoch 2 holds Eva only, and the flip retires epoch 1 at once.
      expect(yield* begin(store, party)).toStrictEqual({ buildingEpoch: '2', servingEpoch: '1' });
      yield* writeAll(store, [upsert('party-kratka', { assigned: me, rebuildEpoch: '2', title: EVA, unit: party })]);
      expect((yield* search).total).toBe(1);
      expect(isInvalid(yield* hiddenFailure(flip(store, party, '2', '2')))).toBe(true);
      yield* flip(store, party, '1', '2');
      expect((yield* search).total).toBe(0);
    }),
  );

  it.effect('binds the authorization into the cursor', () =>
    Effect.gen(function* boundCursor() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const base = request({ pageSize: 1 });
      const first = yield* store.queryPage(base, authorization, scope);
      expect(first.next).toBeDefined();
      const narrower: CoreSearchStaffAuthorization = { units: authorization.units.slice(0, 1) };
      expect(isInvalid(yield* hiddenFailure(following(store, base, first, narrower)))).toBe(true);
      expect(titles(yield* following(store, base, first, authorization))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('a continuation survives hidden writes and stops at a flip of an authorized unit', () =>
    Effect.gen(function* survivingCursor() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const base = request({ pageSize: 1 });
      const first = yield* store.queryPage(base, authorization, scope);
      const second = yield* following(store, base, first, authorization);
      expect(yield* begin(store, catalog)).toStrictEqual({ buildingEpoch: '2', servingEpoch: '1' });
      yield* writeAll(store, [
        upsert('project-new', { title: 'Aaa projekt', unit: projects }),
        upsert('party-new-colleague', { assigned: colleague, title: 'Aaa kolega', unit: party }),
        upsert('catalog-building', { rebuildEpoch: '2', title: 'Aaa kniha', unit: catalog }),
      ]);
      const continued = yield* following(store, base, first, authorization);
      expect(titles(continued)).toStrictEqual([NOVAK]);
      expect(continued).toStrictEqual(second);
      yield* flip(store, catalog, '1', '2');
      expect(isInvalid(yield* hiddenFailure(following(store, base, first, authorization)))).toBe(true);
    }),
  );

  it.effect('a grant of a legal entity storage refuses binds nothing into the cursor', () =>
    Effect.gen(function* impossibleEntity() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      // Lowercase hex, but version nibble 9: no stored legal entity can carry it.
      const impossible = '3000000a-0000-9000-8000-00000000000b';
      const stored = upsert('project-impossible', { legalEntityId: impossible, title: KRATKA, unit: projects });
      expect(isInvalid(yield* hiddenFailure(writeOne(store, stored)))).toBe(true);
      const withImpossible: CoreSearchStaffAuthorization = {
        units: [...authorization.units, { ...grant(projects, everyRow), legalEntityIds: [impossible] }],
      };
      expect(coreSearchStaffEffectiveAuthorization(withImpossible, scope)).toStrictEqual(authorization);
      const base = request({ pageSize: 1 });
      const first = yield* store.queryPage(base, withImpossible, scope);
      // The page, its basis and its cursor are those without the impossible grant.
      expect(first).toStrictEqual(yield* store.queryPage(base, authorization, scope));
      // A flip of the unit only the impossible grant names leaves the continuation valid.
      expect(yield* begin(store, projects)).toStrictEqual({ buildingEpoch: '2', servingEpoch: '1' });
      yield* flip(store, projects, '1', '2');
      expect(titles(yield* following(store, base, first, withImpossible))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('serves only admitted units', () =>
    Effect.gen(function* admission() {
      const warehouse: CoreSearchStaffUnitInput = {
        moduleId: 'warehouse',
        resourceType: 'warehouse.bin',
        writerModuleKey: 'warehouse',
      };
      const ledger: CoreSearchStaffUnitInput = {
        moduleId: 'ledger',
        resourceType: 'ledger.entry',
        writerModuleKey: 'ledger',
      };
      const regional = { ...supported, dimensions: [...supported.dimensions, 'region'] };
      expect(admitCoreSearchStaffUnit(regional).kind).toBe('blocked');
      expect(admitCoreSearchStaffUnit({ ...regional, exactLookup: true }).kind).toBe('exact-lookup-only');
      const store = yield* corpusOf({
        units: [
          { declaration: regional, unit: warehouse },
          { declaration: { ...regional, exactLookup: true }, unit: ledger },
          admitted(catalog),
        ],
      });
      const refused = yield* Effect.forEach([warehouse, ledger], (unit) =>
        Effect.all([
          hiddenFailure(begin(store, unit)),
          hiddenFailure(writeOne(store, upsert('blocked-row', { title: KRATKA, unit }))),
        ]),
      );
      // Core provisions only admitted units: a write or epoch command of any other is the typed refusal.
      expect(refused.flat().map(isNotProvisioned)).toStrictEqual([true, true, true, true]);
      yield* begin(store, catalog);
      yield* flip(store, catalog, '0', '1');
      yield* writeAll(store, [upsert('catalog-row', { title: KRATKA, unit: catalog })]);
      const blockedOnly = yield* store.queryPage(
        request(),
        { units: [grant(warehouse, everyRow), grant(ledger, everyRow)] },
        scope,
      );
      expect([blockedOnly.hits, blockedOnly.total]).toStrictEqual([[], 0]);
      expect(titles(yield* store.queryPage(request(), { units: [grant(catalog, everyRow)] }, scope))).toStrictEqual([
        KRATKA,
      ]);
    }),
  );

  it.effect('binds every read to the ontos-search scope of the corpus tenant', () =>
    Effect.gen(function* tenantBound() {
      const foreignTenant = yield* hiddenFailure(
        corpusOf({ binding: bindingOf({ ...lexicalScopeInput, tenantId: otherTenantId }) }),
      );
      const commerce = yield* hiddenFailure(
        corpusOf({
          binding: bindingOf({ actualLanguage: 'cs', consumer: 'commerce-search', storefrontId: 'shop-1', tenantId }),
        }),
      );
      expect([isInvalid(foreignTenant), isInvalid(commerce)]).toStrictEqual([true, true]);
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const browse = yield* Effect.result(store.queryPage(request(), authorization, scopeOf(otherTenantId)));
      expect(Result.isFailure(browse) && isUnavailable(browse.failure)).toBe(true);
      expect(Result.isSuccess(browse)).toBe(false);
    }),
  );
});

/* Tenant-scoped and optional units (F-8) ------------------------------------------------------ */

/** A tenant-scoped unit: its owner's staff LIST read forbids a company, so no entry names one. */
const contents: CoreSearchStaffUnitInput = {
  moduleId: 'content',
  resourceType: 'content.content',
  writerModuleKey: 'content',
};
/** An optional unit: a record names its company when it has one. */
const stocks: CoreSearchStaffUnitInput = {
  moduleId: 'inventory',
  resourceType: 'inventory.stock',
  writerModuleKey: 'inventory',
};
const tenantScoped: CoreSearchStaffUnitDeclaration = {
  dimensions: ['assigned', 'record-key'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  legalEntityScope: 'forbidden',
  searchable: true,
};
const optionalScoped: CoreSearchStaffUnitDeclaration = { ...supported, legalEntityScope: 'optional' };
const scopedCorpus = corpusOf({
  units: [
    admitted(party),
    admitted(catalog),
    admitted(projects),
    { declaration: tenantScoped, unit: contents },
    { declaration: optionalScoped, unit: stocks },
  ],
});
/** Opens and serves epoch 1 of every unit of `scopedCorpus`. */
const serveScopedEpochs = (store: InMemoryCoreSearchStaffCorpus) =>
  Effect.forEach(
    [party, catalog, projects, contents, stocks],
    (unit) => begin(store, unit).pipe(Effect.andThen(flip(store, unit, '0', '1'))),
    { discard: true },
  );
/** The write without a legal entity: an entry of a record without a company. */
const withoutCompany = (write: CoreSearchStaffEntryWriteInput): CoreSearchStaffEntryWriteInput =>
  write.kind === 'upsert' ? { ...write, columns: Struct.omit(write.columns, ['legalEntityId']) } : write;
/** A LIST decision taken in the tenant context: it admits the entries without a company. */
const tenantGrant = (
  unit: CoreSearchStaffUnitInput,
  predicate: ListAccessPredicate,
): CoreSearchStaffAuthorizedUnit => ({
  ...grant(unit, predicate),
  legalEntityIds: [],
  tenantWide: true,
});

describe('tenant-scoped and optional units', () => {
  it('an entry fits its unit company scope: required names one, forbidden none, optional either', () => {
    expect([
      coreSearchStaffLegalEntityFits('required', firstEntity),
      coreSearchStaffLegalEntityFits('required'),
      coreSearchStaffLegalEntityFits('forbidden', firstEntity),
      coreSearchStaffLegalEntityFits('forbidden'),
      coreSearchStaffLegalEntityFits('optional', firstEntity),
      coreSearchStaffLegalEntityFits('optional'),
    ]).toStrictEqual([true, false, false, true, true, true]);
  });

  it.effect(
    'a write whose legal entity contradicts its unit is refused; an unprovisioned unit is not provisioned',
    () =>
      Effect.gen(function* contradiction() {
        const store = yield* scopedCorpus;
        yield* serveScopedEpochs(store);
        const refused = yield* Effect.all([
          hiddenFailure(writeOne(store, upsert('content-first', { title: KRATKA, unit: contents }))),
          hiddenFailure(
            writeOne(store, withoutCompany(upsert('party-nobody', { assigned: me, title: KRATKA, unit: party }))),
          ),
        ]);
        expect(refused.map(isInvalid)).toStrictEqual([true, true]);
        // A company-scoped transaction writes and replaces an entry without a company; never another company's.
        const inFirst = companyScopeOf(firstEntity);
        const tenantContent = withoutCompany(upsert('content-tenant', { title: KRATKA, unit: contents }));
        expect(yield* writerOf(store, contents).write(tenantContent, inFirst)).toStrictEqual({ applied: true });
        expect(
          yield* writerOf(store, stocks).write(
            withoutCompany(upsert('stock-null', { title: KRATKA, unit: stocks })),
            inFirst,
          ),
        ).toStrictEqual({ applied: true });
        expect(
          yield* writerOf(store, stocks).write(upsert('stock-first', { title: KRATKA, unit: stocks }), inFirst),
        ).toStrictEqual({ applied: true });
        expect(
          isInvalid(
            yield* hiddenFailure(
              writerOf(store, stocks).write(
                upsert('stock-second', { legalEntityId: secondEntity, title: KRATKA, unit: stocks }),
                inFirst,
              ),
            ),
          ),
        ).toBe(true);
        const unprovisioned = yield* makeCorpus;
        const notYet = yield* Effect.all([
          hiddenFailure(writeOne(unprovisioned, tenantContent)),
          hiddenFailure(begin(unprovisioned, contents)),
        ]);
        expect(notYet.map(isNotProvisioned)).toStrictEqual([true, true]);
      }),
  );

  it.effect('a tenant-scoped entry is visible exactly under a tenant-wide decision, from any company', () =>
    Effect.gen(function* tenantScopedVisibility() {
      const store = yield* scopedCorpus;
      yield* serveScopedEpochs(store);
      yield* writeAll(store, [withoutCompany(upsert('content-kratka', { title: KRATKA, unit: contents }))]);
      const tenantWide: CoreSearchStaffAuthorization = { units: [tenantGrant(contents, everyRow)] };
      const companyOnly: CoreSearchStaffAuthorization = { units: [grant(contents, everyRow)] };
      const read = (under: CoreSearchStaffAuthorization, readScope: OperationalScope) =>
        store.queryPage(request(), under, readScope).pipe(Effect.map(titles));
      expect(
        yield* Effect.all([
          read(tenantWide, scope),
          read(tenantWide, companyScopeOf(firstEntity)),
          read(tenantWide, companyScopeOf(secondEntity)),
          read(companyOnly, scope),
          read(companyOnly, companyScopeOf(firstEntity)),
        ]),
      ).toStrictEqual([[KRATKA], [KRATKA], [KRATKA], [], []]);
      // A company selection keeps a tenant-wide decision, without granting it any company.
      expect(coreSearchStaffEffectiveAuthorization(tenantWide, companyScopeOf(firstEntity))).toStrictEqual(tenantWide);
      expect(coreSearchStaffEffectiveAuthorization(companyOnly, companyScopeOf(secondEntity))).toStrictEqual({
        units: [],
      });
    }),
  );

  it.effect(
    'a company-selected read sees its company and tenant-wide entries; hidden strong matches change nothing',
    () =>
      Effect.gen(function* mixedNonInference() {
        // Selected company: the first. Stocks are admitted tenant-wide and in both companies; contents
        // only by a company decision, which never admits an entry without a company.
        const mixed: CoreSearchStaffAuthorization = {
          units: [
            ...authorization.units,
            tenantGrant(stocks, everyRow),
            { ...grant(stocks, everyRow), legalEntityIds: [firstEntity, secondEntity] },
            grant(contents, everyRow),
          ],
        };
        const visible = [
          ...visibleEntries,
          withoutCompany(upsert('stock-null', { title: 'Kratka sklad', unit: stocks })),
          upsert('stock-first', { title: 'Kratka regal', unit: stocks }),
        ];
        const hidden = [
          // Another company's entry of an optional unit: an exact title match.
          upsert('stock-second', { legalEntityId: secondEntity, title: KRATKA, unit: stocks }),
          // A tenant-scoped entry whose unit the caller is admitted to only per company.
          withoutCompany(upsert('content-kratka', { title: KRATKA, unit: contents })),
          // Typo neighbours of the query term in another company, frequent enough to take every typo slot.
          ...typoNeighbours.flatMap((term) =>
            Array.from({ length: 8 }, (_, copy) =>
              upsert(`stock-hidden-${term}-${copy}`, {
                legalEntityId: secondEntity,
                structured: { facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: 'hidden' }] }] },
                title: `${term} ${copy}`,
                unit: stocks,
              }),
            ),
          ),
        ];
        const inFirst = companyScopeOf(firstEntity);
        const open = yield* scopedCorpus;
        yield* serveScopedEpochs(open);
        yield* writeAll(open, visible);
        const crowded = yield* scopedCorpus;
        yield* serveScopedEpochs(crowded);
        yield* writeAll(crowded, [...hidden, ...visible]);
        const alone = yield* staffReads(open, mixed, inFirst);
        // The whole pages, basis and cursor included, are identical.
        expect(yield* staffReads(crowded, mixed, inFirst)).toStrictEqual(alone);
        const browsed = refs(yield* crowded.queryPage(request({ pageSize: 100 }), mixed, inFirst));
        expect(
          ['inventory/stock-null', 'inventory/stock-first', 'inventory/stock-second', 'content/content-kratka'].map(
            (ref) => browsed.includes(ref),
          ),
        ).toStrictEqual([true, true, false, false]);
        expect(browsed.length).toBe(visible.length);
      }),
  );
});

const searchNovak = (store: InMemoryCoreSearchStaffCorpus) =>
  store.queryPage(request({ lexical: lexicalOf('novak') }), authorization, scope);
const novak = (version: string, assigned = me) => upsert(PARTY_NOVAK, { assigned, title: NOVAK, unit: party, version });
/** Serves epoch 1 with Novák visible, opens epoch 2 and backfills Novák version 1 into it. */
const rebuilding = Effect.gen(function* rebuildingParty() {
  const store = yield* makeCorpus;
  yield* serveFirstEpochs(store);
  yield* writeAll(store, [novak('1')]);
  const state = yield* begin(store, party);
  expect(state).toStrictEqual({ buildingEpoch: '2', servingEpoch: '1' });
  return store;
});
const backfill = (version: string) =>
  upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch: '2', title: NOVAK, unit: party, version });

describe('owner writes and unit epochs', () => {
  it.effect('a live tombstone reaches the building epoch, so the flip does not restore the row', () =>
    Effect.gen(function* tombstoneAcrossFlip() {
      const store = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, '2'))).toStrictEqual({ applied: true });
      yield* flip(store, party, '1', '2');
      expect((yield* searchNovak(store)).total).toBe(0);
    }),
  );

  it.effect('a live reassignment reaches the building epoch, so the flip does not restore the row', () =>
    Effect.gen(function* reassignmentAcrossFlip() {
      const store = yield* rebuilding;
      yield* writeOne(store, backfill('1'));
      yield* writeOne(store, novak('2', colleague));
      yield* flip(store, party, '1', '2');
      expect((yield* searchNovak(store)).total).toBe(0);
    }),
  );

  it.effect('a backfill never replaces a newer tombstone, and live writes after the flip apply', () =>
    Effect.gen(function* backfillBehindTombstone() {
      const store = yield* rebuilding;
      // The tombstone is stored in the building epoch although that epoch holds no entry yet.
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, '5'))).toStrictEqual({ applied: true });
      expect(yield* writeOne(store, backfill('4'))).toStrictEqual({ applied: false });
      yield* flip(store, party, '1', '2');
      expect((yield* searchNovak(store)).total).toBe(0);
      expect(yield* writeOne(store, novak('6'))).toStrictEqual({ applied: true });
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('a backfill must name the building epoch, and a unit without epochs takes nothing', () =>
    Effect.gen(function* backfillEpoch() {
      const store = yield* rebuilding;
      const naming = (rebuildEpoch: string) =>
        hiddenFailure(writeOne(store, upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch, title: NOVAK, unit: party })));
      // The serving epoch and an epoch nobody builds are both refused.
      expect((yield* Effect.all([naming('1'), naming('3')])).map(isInvalid)).toStrictEqual([true, true]);
      const fresh = yield* makeCorpus;
      expect(yield* writeOne(fresh, novak('1'))).toStrictEqual({ applied: false });
      expect(yield* writeOne(fresh, tombstone(PARTY_NOVAK, party, '2'))).toStrictEqual({ applied: false });
    }),
  );

  it.effect('a live write is judged by every target before any changes; a conflict leaves both', () =>
    Effect.gen(function* conflictingLiveWrite() {
      const store = yield* rebuilding;
      const younger = 'Jan Novák mladší';
      const named = (title: string, display: boolean): EntrySpec => ({
        assigned: me,
        structured: { fields: [{ role: 'title', source: source('name-fact', { display }), text: title }] },
        title,
        unit: party,
        version: '2',
      });
      const backfilled = upsert(PARTY_NOVAK, { ...named(younger, true), rebuildEpoch: '2' });
      expect(yield* writeOne(store, backfilled)).toStrictEqual({ applied: true });
      // Version 2 in the building epoch differs from both: by a third title, and by its DISPLAY grant alone.
      const refused = yield* Effect.forEach(
        [upsert(PARTY_NOVAK, named('Jan Novák starší', true)), upsert(PARTY_NOVAK, named(younger, false))],
        (write) => hiddenFailure(writeOne(store, write)),
      );
      expect(refused.map(isInvalid)).toStrictEqual([true, true]);
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
      yield* flip(store, party, '1', '2');
      expect(titles(yield* searchNovak(store))).toStrictEqual([younger]);
    }),
  );

  it.effect('an equal live replay over two equal targets applies nothing and changes no hit', () =>
    Effect.gen(function* equalReplay() {
      const store = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      const before = yield* searchNovak(store);
      expect(yield* writeOne(store, novak('1'))).toStrictEqual({ applied: false });
      expect(yield* searchNovak(store)).toStrictEqual(before);
      yield* flip(store, party, '1', '2');
      // The served entry is now the one of epoch 2: the same hit under that entry's own row handle.
      const after = yield* searchNovak(store);
      expect(after.hits.map((hit) => Struct.omit(hit, ['key']))).toStrictEqual(
        before.hits.map((hit) => Struct.omit(hit, ['key'])),
      );
      expect(titles(before)).toStrictEqual([NOVAK]);
    }),
  );

  it('versions and epochs are positive PostgreSQL bigints; a serving epoch may be zero', () => {
    const decodeWrite = Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema);
    const decodeCommand = Schema.decodeUnknownResult(CoreSearchStaffEpochCommandSchema);
    const domain = [BIGINT_MAX, BIGINT_OVER, '0', '01', '18446744073709551616'];
    const accepted = [true, false, false, false, false];
    const decodes = (input: CoreSearchStaffEntryWriteInput) => Result.isSuccess(decodeWrite(input));
    expect(domain.map((version) => decodes(tombstone(PARTY_NOVAK, party, version)))).toStrictEqual(accepted);
    expect(domain.map((version) => decodes(novak(version)))).toStrictEqual(accepted);
    expect(
      domain.map((rebuildEpoch) =>
        decodes(upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch, title: NOVAK, unit: party })),
      ),
    ).toStrictEqual(accepted);
    const flipping = (expectedEpoch: string, nextEpoch: string) =>
      Result.isSuccess(decodeCommand({ expectedEpoch, kind: 'flip', nextEpoch, unit: party }));
    expect(domain.map((nextEpoch) => flipping('0', nextEpoch))).toStrictEqual(accepted);
    expect(domain.map((expectedEpoch) => flipping(expectedEpoch, '1'))).toStrictEqual([
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  it.effect('an out-of-domain tombstone is refused before either target epoch changes', () =>
    Effect.gen(function* oversizedTombstone() {
      const store = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(isInvalid(yield* hiddenFailure(writeOne(store, tombstone(PARTY_NOVAK, party, BIGINT_OVER))))).toBe(true);
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
      // Had either epoch taken the tombstone, the next owner write would be older than it there.
      expect(yield* writeOne(store, novak('2'))).toStrictEqual({ applied: true });
      yield* flip(store, party, '1', '2');
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, BIGINT_MAX))).toStrictEqual({ applied: true });
      expect((yield* searchNovak(store)).total).toBe(0);
    }),
  );

  it.effect('a record key or source revision storage cannot represent is refused without a change', () =>
    Effect.gen(function* unrepresentableText() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [novak('1')]);
      const next = novak('2');
      const refused =
        next.kind === 'upsert'
          ? yield* Effect.forEach(
              [
                {
                  ...next,
                  columns: {
                    ...next.columns,
                    listAccess: { ...next.columns.listAccess, recordKey: `${PARTY_NOVAK}\u0000` },
                  },
                },
                { ...next, sourceRevision: `revision-${String.fromCodePoint(0xd8_00)}` },
              ],
              (write) => hiddenFailure(writeOne(store, write)),
            )
          : [];
      expect(refused.map(isInvalid)).toStrictEqual([true, true]);
      expect(yield* writeOne(store, next)).toStrictEqual({ applied: true });
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('a company-scoped writer writes only its own legal entity and never changes an epoch', () =>
    Effect.gen(function* companyScoped() {
      const store = yield* rebuilding;
      const writer = writerOf(store, party);
      const ownCompany = companyScopeOf(firstEntity);
      const otherCompany = companyScopeOf(secondEntity);
      const inSecond = (version: string) =>
        upsert(PARTY_NOVAK, { assigned: me, legalEntityId: secondEntity, title: NOVAK, unit: party, version });
      const refused = yield* Effect.all([
        // The serving epoch holds Novák of the first company: the empty building epoch takes nothing either.
        hiddenFailure(writer.write(inSecond('2'), otherCompany)),
        hiddenFailure(writer.write(inSecond('2'), ownCompany)),
        hiddenFailure(writer.write(tombstone(PARTY_NOVAK, party, '2'), otherCompany)),
        hiddenFailure(writer.changeEpoch({ kind: 'begin', unit: party }, ownCompany)),
        hiddenFailure(
          writer.changeEpoch({ expectedEpoch: '1', kind: 'flip', nextEpoch: '2', unit: party }, ownCompany),
        ),
      ]);
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true, true, true]);
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(yield* writer.write(novak('2'), ownCompany)).toStrictEqual({ applied: true });
      // A tenant-wide scope may reassign the entry; its former company can no longer replace it.
      expect(yield* writer.write(inSecond('3'), scope)).toStrictEqual({ applied: true });
      expect(isInvalid(yield* hiddenFailure(writer.write(tombstone(PARTY_NOVAK, party, '4'), ownCompany)))).toBe(true);
      yield* flip(store, party, '1', '2');
      const inSecondCompany: CoreSearchStaffAuthorization = {
        units: [{ ...grant(party, assignedToMe), legalEntityIds: [secondEntity] }],
      };
      const search = request({ lexical: lexicalOf('novak') });
      expect((yield* store.queryPage(search, authorization, scope)).total).toBe(0);
      expect(titles(yield* store.queryPage(search, inSecondCompany, scope))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('a writer is bound to its own module key', () =>
    Effect.gen(function* boundWriter() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const own = store.writer('party-registry');
      // Epoch 2 is open, so only the writer check can refuse the foreign flip of it.
      expect(yield* own.changeEpoch({ kind: 'begin', unit: party }, scope)).toStrictEqual({
        buildingEpoch: '2',
        servingEpoch: '1',
      });
      const read = store.queryPage(request(), authorization, scope);
      const before = yield* read;
      const foreign = store.writer('catalog');
      const refused = yield* Effect.all([
        hiddenFailure(foreign.changeEpoch({ expectedEpoch: '1', kind: 'flip', nextEpoch: '2', unit: party }, scope)),
        hiddenFailure(foreign.write(novak('2', colleague), scope)),
        hiddenFailure(foreign.write(tombstone(PARTY_NOVAK, party, '2'), scope)),
        hiddenFailure(foreign.changeEpoch({ kind: 'begin', unit: party }, scope)),
      ]);
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true, true]);
      expect(yield* read).toStrictEqual(before);
      expect(yield* own.write(novak('2', colleague), scope)).toStrictEqual({ applied: true });
      expect(yield* own.write(tombstone('party-kratka', party, '2'), scope)).toStrictEqual({ applied: true });
      expect(
        yield* own.changeEpoch({ expectedEpoch: '1', kind: 'flip', nextEpoch: '2', unit: party }, scope),
      ).toStrictEqual({ servingEpoch: '2' });
    }),
  );

  it.effect('the identity of an entry is its unit and its resource id', () =>
    Effect.gen(function* unitQualified() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        upsert(SHARED_ID, { assigned: me, title: 'Sdílený záznam', unit: party }),
        upsert(SHARED_ID, { title: 'Sdílený záznam', unit: catalog }),
      ]);
      const walk = (base: CoreSearchStructuredPageRequestInput) =>
        Effect.gen(function* walkPages() {
          const first = yield* store.queryPage(base, authorization, scope);
          const second = yield* following(store, base, first, authorization);
          const third = second === null ? null : yield* following(store, base, second, authorization);
          return [refs(first), refs(second), third];
        });
      // Equal titles and resource ids: the unit key is the last tie-break, so each entry comes once.
      const once = [['catalog/shared-id'], ['party-registry/shared-id'], null];
      expect(yield* walk(request({ pageSize: 1 }))).toStrictEqual(once);
      expect(yield* walk(request({ lexical: lexicalOf('sdileny'), order: relevance, pageSize: 1 }))).toStrictEqual(
        once,
      );
      // Each entry has its own row handle; a continuation whose handle names no entry is refused.
      const paged = request({ pageSize: 1 });
      const first = yield* store.queryPage(paged, authorization, scope);
      const second = yield* following(store, paged, first, authorization);
      expect(first.hits[0]?.key.rowId).not.toBe(second?.hits[0]?.key.rowId);
      const unknownAnchor =
        first.next === undefined ? paged : { ...paged, after: { ...first.next, key: { rowId: UNKNOWN_ROW_ID } } };
      expect(isInvalid(yield* hiddenFailure(store.queryPage(unknownAnchor, authorization, scope)))).toBe(true);
      yield* writeAll(store, [upsert(SHARED_ID, { assigned: me, title: 'Změněný záznam', unit: party, version: '2' })]);
      expect(titles(yield* store.queryPage(request(), authorization, scope))).toStrictEqual([
        'Sdílený záznam',
        'Změněný záznam',
      ]);
      yield* writeAll(store, [tombstone(SHARED_ID, catalog, '2')]);
      expect(refs(yield* store.queryPage(request(), authorization, scope))).toStrictEqual(['party-registry/shared-id']);
    }),
  );

  it.effect('a public slice continuation is a row handle of the slice, never an order position', () =>
    Effect.gen(function* publicKey() {
      const publicRequest = yield* Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema)(request());
      const scopeId = '7';
      const compiled = yield* compileStructuredQuery({
        lexicalScope: binding.lexicalScope,
        lexicon: Option.getOrUndefined(Option.none<MorphologyLexicon>()),
        profile,
        request: publicRequest,
        scope,
        scopeId,
        typo: { mode: 'public', source: { lookup: () => Effect.succeed([]) } },
      });
      const revisions = { activeRevision: '1', invalidationRevision: '1', scopeId };
      const basis = { ...revisions, fingerprint: compiled.fingerprint };
      const decodeCursor = Schema.decodeUnknownResult(CoreSearchStructuredCursorSchema);
      // The former ordered key (rank, title, resource id) is no cursor key at all.
      const orderKey = { k1: 0, k2: 0, k3: 'sdileny', k4: 'Sdílený', k5: SHARED_ID };
      expect(Result.isFailure(decodeCursor({ ...basis, key: orderKey, version: 2 }))).toBe(true);
      const slice = { ...revisions, documents: [], profile, typoTerms: new Map() };
      expect(Result.isSuccess(evaluateStructuredPage(slice, compiled, publicRequest))).toBe(true);
      // An anchor that is not a row of the slice restarts the client.
      const after = yield* Schema.decodeUnknownEffect(CoreSearchStructuredCursorSchema)(
        coreSearchStructuredCursorAfter(basis, { rowId: UNKNOWN_ROW_ID }),
      );
      const unknownAnchor = evaluateStructuredPage(slice, compiled, { ...publicRequest, after });
      expect(Result.isFailure(unknownAnchor) && isInvalid(unknownAnchor.failure)).toBe(true);
    }),
  );
});

const withNote = (write: CoreSearchStaffEntryWriteInput): CoreSearchStaffEntryWriteInput =>
  write.kind === 'upsert' && write.resourceId === PARTY_NOVAK
    ? {
        ...write,
        structured: {
          ...write.structured,
          fields: [...write.structured.fields, { role: BODY, source: source('novak-note'), text: 'poznamka o platbe' }],
        },
      }
    : write;
/** The visible entries: two more party entries, and a sourced visible body note on Novák. */
const grantEntries = [
  ...visibleEntries,
  upsert('party-svoboda', { assigned: me, title: 'Petr Svoboda', unit: party }),
  upsert('party-dvorak', { assigned: me, title: 'Jana Dvořák', unit: party }),
].map(withNote);
/**
 * The same entries; every party entry also carries the six typo neighbours in the secondary (B)
 * role, and Novák the exact term repeated, placed before his visible note. Unmasked, the
 * neighbours (in four entries) would outrank the visible term (in three) for every typo slot.
 */
const hiddenTextOf = (resourceId: string): string =>
  [...(resourceId === PARTY_NOVAK ? [KRATKA, KRATKA, KRATKA] : []), ...typoNeighbours].join(' ');
const withHiddenText = grantEntries.map((write) =>
  write.kind === 'upsert' && write.columns.unit.moduleId === party.moduleId
    ? {
        ...write,
        structured: {
          ...write.structured,
          fields: [{ role: SECONDARY, text: hiddenTextOf(write.resourceId) }, ...write.structured.fields],
        },
      }
    : write,
);
const noteReads = (store: InMemoryCoreSearchStaffCorpus, under: CoreSearchStaffAuthorization) =>
  Effect.all(
    [
      store.queryPage(request({ lexical: lexicalOf('platbe') }), under, scope),
      store.queryPage(request({ lexical: lexicalOf('platbe'), order: relevance }), under, scope),
    ],
    { concurrency: 1 },
  );

describe('caller field grants', () => {
  const hidesSecondary: CoreSearchStaffAuthorization = {
    units: [grant(party, assignedToMe, { hiddenWeightClasses: ['B'] }), grant(catalog, everyRow)],
  };
  it.effect('hidden weight classes do not exist for the caller', () =>
    Effect.gen(function* hiddenClasses() {
      const open = yield* makeCorpus;
      yield* serveFirstEpochs(open);
      yield* writeAll(open, grantEntries);
      const crowded = yield* makeCorpus;
      yield* serveFirstEpochs(crowded);
      yield* writeAll(crowded, withHiddenText);
      const [typo] = yield* staffReads(open, hidesSecondary);
      expect([titles(typo), typo.total]).toStrictEqual([[EVA], 2]);
      // Unmasked statistics would give every typo slot to the hidden neighbours.
      expect((yield* staffReads(crowded, authorization))[0].total).toBe(4);
      expect(yield* staffReads(crowded, hidesSecondary)).toStrictEqual(yield* staffReads(open, hidesSecondary));
      // The visible note's evidence is stated inside its own role: hidden text before it changes nothing.
      const [note] = yield* noteReads(open, hidesSecondary);
      expect(decision(note)).toStrictEqual({
        kind: 'unique',
        occurrence: {
          fact: 'novak-note',
          grants: { display: true, match: true },
          locale: 'cs',
          members: { from: 0, to: 0 },
          revision: '3',
          target: { from: 0, kind: 'field', level: 'product', role: BODY, to: 2, value: 0 },
        },
      });
      expect(yield* noteReads(crowded, hidesSecondary)).toStrictEqual(yield* noteReads(open, hidesSecondary));
      const byHiddenText = request({ lexical: lexicalOf('kratkz') });
      expect((yield* crowded.queryPage(byHiddenText, hidesSecondary, scope)).total).toBe(0);
      expect(titles(yield* crowded.queryPage(byHiddenText, authorization, scope))).toStrictEqual([
        EVA,
        NOVAK,
        'Jana Dvořák',
        'Petr Svoboda',
      ]);
      expect(admitCoreSearchStaffUnit({ ...supported, fieldGrantsInexpressible: false }).kind).toBe('indexed');
      expect(admitCoreSearchStaffUnit({ ...supported, fieldGrantsInexpressible: true }).kind).toBe('blocked');
    }),
  );

  it.effect('a hidden title takes no part in tiers, order keys or the hit', () =>
    Effect.gen(function* hiddenTitle() {
      const hidesTitle: CoreSearchStaffAuthorization = {
        units: [grant(party, assignedToMe, { hiddenTitle: true }), grant(catalog, everyRow)],
      };
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        upsert(PARTY_NOVAK, {
          assigned: me,
          structured: {
            codes: [{ kind: 'party-code', state: 'current', target: PARTY_NOVAK, value: 'P-7' }],
          },
          title: NOVAK,
          unit: party,
        }),
        upsert('catalog-kratka', { title: 'Kratka kniha', unit: catalog }),
      ]);
      const byTitle = request({ lexical: lexicalOf(NOVAK), order: relevance });
      expect((yield* store.queryPage(byTitle, authorization, scope)).hits[0]?.tier).toBe('exact_title');
      expect((yield* store.queryPage(byTitle, hidesTitle, scope)).hits[0]?.tier).toBe('direct');
      const byCode = yield* store.queryPage(
        request({ codes: { compatibility: 'strict', probes: ['P-7'] } }),
        hidesTitle,
        scope,
      );
      const [hit] = byCode.hits;
      // The hidden title is in neither the hit nor its continuation key, which is only the row handle.
      expect(hit?.document.title).toBe('');
      expect(Object.keys(hit?.key ?? {})).toStrictEqual(['rowId']);
      // The returned hit is a valid projection hit with the empty title; an owner title never is empty.
      const returned = yield* Schema.decodeUnknownEffect(CoreSearchProjectionHitSchema)(hit?.document);
      expect(returned.title).toBe('');
      const emptyOwnerTitle = Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema)(
        upsert(PARTY_NOVAK, { assigned: me, title: '', unit: party }),
      );
      expect(Result.isFailure(emptyOwnerTitle)).toBe(true);
      expect(coreSearchStaffAuthorizationDigest(hidesTitle)).not.toBe(
        coreSearchStaffAuthorizationDigest(authorization),
      );
      const base = request({ pageSize: 1 });
      const first = yield* store.queryPage(base, authorization, scope);
      expect(isInvalid(yield* hiddenFailure(following(store, base, first, hidesTitle)))).toBe(true);
    }),
  );
});

/** A one-token alphabetic word per index: `prefix` and two letters. */
const wordOf = (prefix: string, index: number) =>
  `${prefix}${String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26))}`;
/** Seventy sourced one-token values of one role. */
const manyValues = (prefix: string, role: string) =>
  Array.from({ length: 70 }, (_, index) => ({
    role,
    source: source(`${prefix}-${index}`),
    text: wordOf(prefix, index),
  }));
/*
 * The expected occurrence of value `index` of many one-token values of one role: the next value
 * starts two positions on, so value i lies at offset 2i of its role span.
 */
const productValue = (index: number) => ({
  fact: `produkt-${index}`,
  members: { from: 0, to: 1 },
  target: { from: 2 * index, kind: 'field', level: 'product', role: BODY, to: 2 * index, value: index },
});
const memberValue = (index: number) => ({
  fact: `varianta-${index}`,
  members: { from: 0, to: 0 },
  target: { from: 2 * index, kind: 'field', level: 'member', role: SECONDARY, to: 2 * index, value: index },
});

/** The logical document vector the real builder makes of a catalog entry with these product fields. */
const logicalOf = (fields: readonly { readonly role: string; readonly text: string }[]): LexemeVector => {
  const document = Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: catalog.moduleId, resourceId: 'p-phrase', resourceType: catalog.resourceType, tenantId },
    searchableText: [],
    structured: { codes: [], facets: [], fields: [...fields], members: [], metrics: [] },
    title: 'Fráze',
  });
  const lexicon = Option.getOrUndefined(Option.none<MorphologyLexicon>());
  return Result.match(buildStructuredIndexDocument({ binding, document, keyIds: new Map(), lexicon }), {
    onFailure: (): LexemeVector => new Map(),
    onSuccess: ({ full }) => full,
  });
};

describe('segmented storage keeps logical identity', () => {
  const categories: readonly [string, ...string[]] = [
    categoryOf(0),
    ...Array.from({ length: 99 }, (_, index) => categoryOf(index + 1)),
  ];
  const deepStructured: Partial<CoreSearchStructuredDocumentInput> = {
    facets: [{ facet: CATEGORY, values: termValues(categories) }],
    members: [
      {
        facets: [],
        fields: Array.from({ length: 12 }, (_, index) => ({
          role: index % 2 === 0 ? SECONDARY : BODY,
          text: index === 11 ? 'dvanáctý atribut' : `atribut ${index}`,
        })),
        key: 'only',
        metrics: [],
      },
      { facets: [], fields: [{ role: SECONDARY, text: 'jiný' }], key: 'other', metrics: [] },
    ],
  };
  const deepProduct = upsert('p-deep', { structured: deepStructured, title: 'Hluboký produkt', unit: catalog });

  it('a document with more than 64 values in one facet and more than eight member fields is legal', () => {
    const decodeDocument = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema);
    const decodeWrite = Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema);
    expect(Result.isSuccess(decodeDocument({ codes: [], fields: [], metrics: [], ...deepStructured }))).toBe(true);
    expect(Result.isSuccess(decodeWrite(deepProduct))).toBe(true);
    const valueSegments = segmentCoreSearchFacetValues(categories);
    expect(valueSegments.map(({ firstSlot, items }) => [firstSlot, items.length])).toStrictEqual([
      [0, 64],
      [64, 36],
    ]);
    expect(joinCoreSearchSlots(valueSegments.toReversed())).toStrictEqual(categories);
    const fieldSegments = segmentCoreSearchFields(Array.from({ length: 12 }, (_, index) => index));
    expect(fieldSegments.map(({ firstSlot, items }) => [firstSlot, items])).toStrictEqual([
      [0, [0, 1, 2, 3, 4, 5, 6, 7]],
      [8, [8, 9, 10, 11]],
    ]);
  });

  it.effect('every one of more than 64 facet values and every member field takes part in search', () =>
    Effect.gen(function* segmentedValues() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [deepProduct]);
      const counted = yield* store.queryPage(
        request({ counts: [{ facet: CATEGORY, kind: TERMS, limit: 500 }] }),
        authorization,
        scope,
      );
      const late = yield* store.queryPage(
        request({ filters: [{ facet: CATEGORY, kind: TERMS, values: ['category-099'] }] }),
        authorization,
        scope,
      );
      const twelfth = yield* store.queryPage(request({ lexical: lexicalOf('dvanacty') }), authorization, scope);
      expect(counted.counts).toStrictEqual([
        { facet: CATEGORY, kind: TERMS, values: categories.map((value) => ({ count: 1, value })) },
      ]);
      expect(late.total).toBe(1);
      expect(twelfth.hits.map(({ matchedMembers }) => matchedMembers)).toStrictEqual([['only']]);
    }),
  );

  const manyStructured: Partial<CoreSearchStructuredDocumentInput> = {
    fields: [{ role: 'title', text: 'Mnoho hodnot' }, ...manyValues('produkt', BODY)],
    members: [
      { facets: [], fields: manyValues('varianta', SECONDARY), key: 'many', metrics: [] },
      { facets: [], fields: [{ role: SECONDARY, text: 'jiný' }], key: 'other', metrics: [] },
    ],
  };

  it.effect('more than 64 sourced values on the product and on a member each keep their own slot', () =>
    Effect.gen(function* manyLogicalValues() {
      const decodeDocument = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema);
      expect(Result.isSuccess(decodeDocument({ codes: [], facets: [], metrics: [], ...manyStructured }))).toBe(true);
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [upsert('p-many', { structured: manyStructured, title: 'Mnoho hodnot', unit: catalog })]);
      const read = (word: string) => store.queryPage(request({ lexical: lexicalOf(word) }), authorization, scope);
      const late = yield* Effect.forEach([68, 69], (index) =>
        Effect.all([read(wordOf('produkt', index)), read(wordOf('varianta', index))]),
      );
      expect(late.flat().map((page) => decision(page))).toMatchObject([
        { kind: 'unique', occurrence: productValue(68) },
        { kind: 'unique', occurrence: memberValue(68) },
        { kind: 'unique', occurrence: productValue(69) },
        { kind: 'unique', occurrence: memberValue(69) },
      ]);
      expect(late.flat().map(({ hits }) => hits.map(({ matchedMembers }) => matchedMembers))).toStrictEqual([
        [['many', 'other']],
        [['many']],
        [['many', 'other']],
        [['many']],
      ]);
    }),
  );

  const sharedFacets = Array.from({ length: 5 }, (_, facet) => ({
    facet: `facet-${facet}`,
    values: sixtyFourValues(facet),
  }));
  const wideMembers = (extra: boolean): readonly MemberInput[] =>
    Array.from({ length: 1000 }, (_, index) => ({
      facets:
        extra && index === 999
          ? [...sharedFacets, { facet: 'extra', values: [{ kind: 'term', value: 'last' }] } as const]
          : sharedFacets,
      fields: [],
      key: `m-${index}`,
      metrics: [],
    }));

  it.effect(
    'a document of 1,000 members with 320,000 facet values or five long fields per member is legal',
    () =>
      Effect.gen(function* noAggregateCap() {
        const decodeDocument = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema);
        const base = { codes: [], facets: [], fields: [], metrics: [] };
        expect(Result.isSuccess(decodeDocument({ ...base, members: wideMembers(false) }))).toBe(true);
        const longText = 'slovo '.repeat(166).slice(0, 995);
        const longFields = Array.from({ length: 1000 }, (_, index) => ({
          facets: [],
          fields: Array.from({ length: 5 }, () => ({ role: BODY, text: longText })),
          key: `m-${index}`,
          metrics: [],
        }));
        expect(Result.isSuccess(decodeDocument({ ...base, members: longFields }))).toBe(true);
        const store = yield* makeCorpus;
        yield* serveFirstEpochs(store);
        yield* writeAll(store, [
          upsert('p-wide', { structured: { members: [...wideMembers(true)] }, title: 'Široký produkt', unit: catalog }),
        ]);
        const page = yield* store.queryPage(
          request({
            counts: [{ facet: 'facet-0', kind: TERMS, limit: 1, values: ['value-0-0'] }],
            filters: [{ facet: 'extra', kind: TERMS, values: ['last'] }],
          }),
          authorization,
          scope,
        );
        expect(page.hits.map(({ matchedMembers }) => matchedMembers)).toStrictEqual([['m-999']]);
        expect(page.counts).toStrictEqual([
          { facet: 'facet-0', kind: TERMS, values: [{ count: 1, value: 'value-0-0' }] },
        ]);
      }),
    60_000,
  );

  it('a phrase that crosses the end of a vector segment matches as on the logical axis', () => {
    // Every filler lexeme repeats every 20 positions, so one segment holds at most 256 of them and
    // the first segment ends at position 5120.
    const phrases = [4800, 5120, 9300, 15_000].map((position, index) => ({ index, position }));
    const extra = new Map<number, string>(
      phrases.flatMap(({ index, position }): [number, string][] => [
        [position, `t:a${index}`],
        [position + 1, `t:b${index}`],
      ]),
    );
    const positions = new Map<string, LexemePosition[]>();
    const place = (text: string, position: number) => {
      positions.set(text, [...(positions.get(text) ?? []), { position, weight: 'C' }]);
    };
    for (let position = 1; position <= 20_000; position += 1) {
      place(`t:f${position % 20}`, position);
      const phraseLexeme = extra.get(position);
      if (phraseLexeme !== undefined) {
        place(phraseLexeme, position);
      }
    }
    positions.set('u:member', []);
    const logical: LexemeVector = new Map(
      [...positions].toSorted(([left], [right]) => compareCoreSearchText(left, right)),
    );
    const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
    const positional = segments.filter(({ vector }) => vector.get('u:member') === undefined);
    const lists = positional.flatMap(({ vector }) => [...vector.values()]);
    expect(positional.length).toBeGreaterThan(3);
    expect(lists.every((list) => list.length <= 256)).toBe(true);
    expect(
      lists.every((list) => list.every(({ position }) => position >= 1 && position <= STRUCTURED_SEGMENT_POSITIONS)),
    ).toBe(true);
    expect(joinCoreSearchVectorSegments(segments)).toStrictEqual(logical);
    const ends = positional.map(({ base, vector }) =>
      Math.max(...[...vector.values()].flatMap((list) => list.map(({ position }) => base + position))),
    );
    // The second phrase starts on the last position of the first segment and ends in the next one.
    expect(ends[0]).toBe(5120);
    const answers = phrases.map(({ index }) => {
      const queries: readonly TsQueryNode[] = [
        { items: [lexeme(`t:a${index}`), lexeme(`t:b${index}`)], kind: 'phrase' },
        { items: [lexeme(`t:b${index}`), lexeme(`t:a${index}`)], kind: 'phrase' },
        { items: [lexeme(`t:a${index}`), lexeme('u:member')], kind: 'and' },
      ];
      return [
        queries.map((node) => evaluateCoreSearchSegmentedQuery(node, segments)),
        queries.map((node) => evaluateTsQuery(node, logical)),
      ];
    });
    expect(answers).toStrictEqual(
      phrases.map(() => [
        [true, false, true],
        [true, false, true],
      ]),
    );
  });

  it('a phrase over a segment edge inside one value matches; over the edge of two values it does not', () => {
    // The first value repeats the second anchor so often that the segment ends on the first anchor.
    const crowd = `${'beta '.repeat(256)}alfa`;
    const owners: readonly (readonly { readonly role: string; readonly text: string }[])[] = [
      [{ role: BODY, text: `${crowd} beta` }],
      [
        { role: BODY, text: crowd },
        { role: BODY, text: 'beta gama' },
      ],
    ];
    const phrase: TsQueryNode = { items: [lexeme('t:alfa'), lexeme('t:beta')], kind: 'phrase' };
    const [within, across] = owners.map((fields) => {
      const logical = logicalOf(fields);
      const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
      return { logical, segments };
    });
    // The values of one role lie one gap apart in the owner layout; the anchors of `across` too.
    expect(owners.map((fields) => layoutCoreSearchFieldValues(fields, profile))).toStrictEqual([
      [{ from: 1, role: BODY, to: 258, value: 0 }],
      [
        { from: 1, role: BODY, to: 257, value: 0 },
        { from: 259, role: BODY, to: 260, value: 1 },
      ],
    ]);
    expect(within?.logical.get('t:alfa')).toStrictEqual([{ position: 257, weight: 'C' }]);
    expect(across?.logical.get('t:beta')?.at(-1)).toStrictEqual({ position: 259, weight: 'C' });
    // The first physical segment of `within` ends on the first anchor: the phrase crosses the cut.
    const [head] = within?.segments ?? [];
    const headEnd = Math.max(
      ...[...(head?.vector.values() ?? [])].flatMap((list) => list.map(({ position }) => position)),
    );
    expect([head?.base, headEnd]).toStrictEqual([0, 257]);
    expect(head?.vector.get('t:alfa')).toStrictEqual([{ position: 257, weight: 'C' }]);
    expect((within?.segments.length ?? 0) > 1).toBe(true);
    const built = [within, across];
    const segmented = built.map((owner) => evaluateCoreSearchSegmentedQuery(phrase, owner?.segments ?? []));
    const unsegmented = built.map((owner) => evaluateTsQuery(simplifyTsQuery(phrase), owner?.logical ?? new Map()));
    expect([segmented, unsegmented]).toStrictEqual([
      [true, false],
      [true, false],
    ]);
  });

  it('a positional operand over a positionless lexeme is undecidable in every segment', () => {
    const logical: LexemeVector = new Map([
      ['t:a', [{ position: 1, weight: 'A' }]],
      ['t:b', [{ position: 2, weight: 'A' }]],
      ['u:x', []],
    ]);
    const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
    const queries: readonly TsQueryNode[] = [
      { items: [{ items: [lexeme('t:a'), lexeme('u:x')], kind: 'or' }, lexeme('t:b')], kind: 'phrase' },
      { excluded: [lexeme('u:x')], item: lexeme('t:a'), kind: 'except' },
      { items: [lexeme('t:a'), lexeme('t:b')], kind: 'phrase' },
    ];
    expect(segments.length).toBe(2);
    expect(queries.map((node) => evaluateCoreSearchSegmentedQuery(node, segments))).toStrictEqual([false, false, true]);
    expect(queries.map((node) => evaluateTsQuery(node, logical))).toStrictEqual([false, false, true]);
  });

  it('an undecidable exclusion stays undecidable in a segment that lacks its item', () => {
    // b and c open the axis, a lies in a later segment, u is positionless.
    const logical: LexemeVector = new Map([
      ['t:a', [{ position: 9000, weight: 'A' }]],
      ['t:b', [{ position: 1, weight: 'A' }]],
      ['t:c', [{ position: 2, weight: 'A' }]],
      ['u:x', []],
    ]);
    const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
    const excluded: TsQueryNode = { excluded: [lexeme('u:x')], item: lexeme('t:a'), kind: 'except' };
    const queries: readonly TsQueryNode[] = [
      { items: [{ items: [excluded, lexeme('t:b')], kind: 'or' }, lexeme('t:c')], kind: 'phrase' },
      { items: [lexeme('t:b'), lexeme('t:c')], kind: 'phrase' },
      excluded,
    ];
    expect(segments.length).toBe(3);
    expect(queries.map((node) => evaluateCoreSearchSegmentedQuery(node, segments))).toStrictEqual([false, true, false]);
    expect(queries.map((node) => evaluateTsQuery(node, logical))).toStrictEqual([false, true, false]);
  });

  it('a sparse axis is segmented without a window for its empty stretch', () => {
    const logical: LexemeVector = new Map([
      ['t:a', [{ position: 1, weight: 'A' }]],
      ['t:z', [{ position: 1_000_000_000, weight: 'C' }]],
    ]);
    const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
    expect(segments.map(({ base, ordinal }) => [base, ordinal])).toStrictEqual([
      [0, 0],
      [999_999_999, 1],
    ]);
    expect(joinCoreSearchVectorSegments(segments)).toStrictEqual(logical);
  });

  it('prefix, weight and alternative operands answer as on the logical vector', () => {
    const logical: LexemeVector = new Map([
      ['t:aa', [{ position: 9000, weight: 'B' }]],
      ['t:ab', [{ position: 9001, weight: 'A' }]],
      ['t:b', [{ position: 1, weight: 'A' }]],
      ['t:c', [{ position: 2, weight: 'C' }]],
      ['u:x', []],
    ]);
    const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
    const prefixed: TsQueryLexemeNode = { kind: 'lexeme', prefix: true, text: 't:a' };
    const queries: readonly TsQueryNode[] = [
      { items: [prefixed, prefixed], kind: 'phrase' },
      { items: [{ ...prefixed, weights: 'A' }, lexeme('t:ab')], kind: 'phrase' },
      { items: [lexeme('t:aa'), { ...lexeme('t:ab'), weights: 'A' }], kind: 'phrase' },
      { items: [{ items: [lexeme('t:b'), lexeme('t:aa')], kind: 'or' }, lexeme('t:c')], kind: 'phrase' },
      { items: [{ items: [lexeme('t:b'), lexeme('t:aa')], kind: 'or' }, lexeme('t:ab')], kind: 'phrase' },
      { items: [lexeme('t:b'), lexeme('t:aa')], kind: 'phrase' },
      { excluded: [lexeme('t:ab')], item: { ...prefixed, weights: 'AB' }, kind: 'except' },
      { items: [{ ...lexeme('u:x'), weights: 'A' }, lexeme('t:b')], kind: 'and' },
    ];
    const expected = [true, false, true, true, true, false, true, true];
    expect(segments.length).toBe(3);
    expect(queries.map((node) => evaluateCoreSearchSegmentedQuery(node, segments))).toStrictEqual(expected);
    expect(queries.map((node) => evaluateTsQuery(node, logical))).toStrictEqual(expected);
  });
});

describe('occurrence evidence', () => {
  it.effect('is decided over all qualifying occurrences of the matched paths', () =>
    Effect.gen(function* ambiguity() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [jacket]);
      const read = (overrides: Partial<CoreSearchStructuredPageRequestInput>) =>
        store.queryPage(request(overrides), authorization, scope);
      const blue = yield* read({ lexical: lexicalOf(MODRA_QUERY) });
      const blueSmall = yield* read({
        filters: [{ facet: SIZE, kind: TERMS, values: [SMALL] }],
        lexical: lexicalOf(MODRA_QUERY),
      });
      const care = yield* read({ lexical: lexicalOf('peci') });
      const jacketText = yield* read({ lexical: lexicalOf('bunda') });
      const code = yield* read({ codes: { compatibility: 'strict', probes: [JACKET_CODE] } });
      // Member A and member B each say "modrá" from another fact: two reasons.
      expect(decision(blue)).toStrictEqual({ kind: 'ambiguous', reasons: 2 });
      // Filtered to size S, only member A is a matched path.
      expect(decision(blueSmall)).toMatchObject({ kind: 'unique', occurrence: { fact: VARIANT_A_COLOR } });
      // The care text is one product-level occurrence inherited by both paths: one reason.
      expect(decision(care)).toStrictEqual({
        kind: 'unique',
        occurrence: {
          fact: 'care-fact',
          grants: { display: true, match: true },
          locale: 'cs',
          members: { from: 0, to: 1 },
          revision: '3',
          target: { from: 0, kind: 'field', level: 'product', role: BODY, to: 3, value: 0 },
        },
      });
      // Title and body both say "bunda": one decision per matched role, each over its own occurrence.
      const [jacketSlot] = jacketText.hits[0]?.slots ?? [];
      expect(jacketSlot?.roles).toStrictEqual(['title', BODY]);
      expect(jacketSlot?.occurrences).toMatchObject([
        { kind: 'unique', occurrence: { fact: 'title-fact', target: { role: 'title' } } },
        { kind: 'unique', occurrence: { fact: 'care-fact', target: { role: BODY } } },
      ]);
      expect(code.hits[0]?.codeOccurrence).toMatchObject({ kind: 'unique', occurrence: { fact: 'sku-fact' } });
    }),
  );

  it.effect('a source that denies MATCH is never indexed; DISPLAY only decides whether a reason is shown', () =>
    Effect.gen(function* matchGrant() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      const [memberA, memberB] = jacketStructured.members ?? [];
      const deniedField: Partial<CoreSearchStructuredDocumentInput> = {
        ...jacketStructured,
        members: [
          ...(memberA === undefined ? [] : [memberA]),
          ...(memberB === undefined
            ? []
            : [
                {
                  ...memberB,
                  fields: [{ role: SECONDARY, source: source('variant-b-color', { match: false }), text: MODRA }],
                },
              ]),
        ],
      };
      const deniedCode: Partial<CoreSearchStructuredDocumentInput> = {
        ...jacketStructured,
        codes: [
          {
            kind: 'sku',
            source: source('sku-fact', { match: false }),
            state: 'current',
            target: 'p-jacket',
            value: JACKET_CODE,
          },
        ],
      };
      const denied = 'Core Search structured document indexes a value or code whose source denies MATCH';
      expect([violation(deniedField), violation(deniedCode)]).toStrictEqual([denied, denied]);
      const refused = yield* Effect.forEach([deniedField, deniedCode], (structured) =>
        hiddenFailure(writeOne(store, upsert('p-jacket', { structured, title: 'Kožená bunda', unit: catalog }))),
      );
      expect(refused.map(isInvalid)).toStrictEqual([true, true]);
      const text = yield* store.queryPage(request({ lexical: lexicalOf(MODRA_QUERY) }), authorization, scope);
      const probe = yield* store.queryPage(
        request({ codes: { compatibility: 'strict', probes: [JACKET_CODE] } }),
        authorization,
        scope,
      );
      expect([text.total, probe.total]).toStrictEqual([0, 0]);
      yield* writeAll(store, [
        upsert('p-scarf', {
          structured: {
            fields: [{ role: BODY, source: source('scarf-fact', { display: false }), text: 'zelená šála' }],
          },
          title: 'Šála',
          unit: catalog,
        }),
        // MATCH on a code authorizes its exact lookup; DISPLAY stays independent of it.
        upsert('p-glove', {
          structured: {
            codes: [
              {
                kind: 'sku',
                source: source('glove-sku', { display: false }),
                state: 'current',
                target: 'p-glove',
                value: 'GL-1',
              },
            ],
          },
          title: 'Rukavice',
          unit: catalog,
        }),
      ]);
      const green = yield* store.queryPage(request({ lexical: lexicalOf('zelena') }), authorization, scope);
      expect(decision(green)).toMatchObject({
        kind: 'unique',
        occurrence: { fact: 'scarf-fact', grants: { display: false, match: true } },
      });
      const glove = yield* store.queryPage(
        request({ codes: { compatibility: 'strict', probes: ['GL-1'] } }),
        authorization,
        scope,
      );
      expect([titles(glove), glove.hits[0]?.codeOccurrence]).toMatchObject([
        ['Rukavice'],
        { kind: 'unique', occurrence: { fact: 'glove-sku', grants: { display: false, match: true } } },
      ]);
    }),
  );

  it.effect('a different member incidence or DISPLAY grant is another reason, whatever the member order', () =>
    Effect.gen(function* memberIncidence() {
      const colorOf = (key: string, size: string, display: boolean): MemberInput => ({
        facets: [{ facet: SIZE, values: [{ kind: 'term', value: size }] }],
        fields: [{ role: SECONDARY, source: source('color-fact', { display }), text: MODRA }],
        key,
        metrics: [],
      });
      const memberA = colorOf('a', SMALL, true);
      const memberB = colorOf('b', MEDIUM, false);
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        upsert('p-ab', { structured: { members: [memberA, memberB] }, title: 'Šátek', unit: catalog }),
        upsert('p-ba', { structured: { members: [memberB, memberA] }, title: 'Šátek obrácený', unit: catalog }),
      ]);
      const both = yield* store.queryPage(request({ lexical: lexicalOf(MODRA_QUERY) }), authorization, scope);
      expect([decision(both, 0), decision(both, 1)]).toStrictEqual([
        { kind: 'ambiguous', reasons: 2 },
        { kind: 'ambiguous', reasons: 2 },
      ]);
      const onlyA = yield* store.queryPage(
        request({ filters: [{ facet: SIZE, kind: TERMS, values: [SMALL] }], lexical: lexicalOf(MODRA_QUERY) }),
        authorization,
        scope,
      );
      expect([decision(onlyA, 0), decision(onlyA, 1)]).toMatchObject([
        { kind: 'unique', occurrence: { grants: { display: true } } },
        { kind: 'unique', occurrence: { grants: { display: true } } },
      ]);
    }),
  );

  it.effect('the member incidence alone, and the DISPLAY grant alone, each make another reason', () =>
    Effect.gen(function* reasonParts() {
      const shown = source('color-fact');
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        // Same fact, revision, role and grant on two members: only the incidence differs.
        upsert('p-members', {
          structured: {
            members: ['a', 'b'].map((key) => ({
              facets: [],
              fields: [{ role: SECONDARY, source: shown, text: MODRA }],
              key,
              metrics: [],
            })),
          },
          title: 'Dva členy',
          unit: catalog,
        }),
        // Same fact, revision, role and member: only DISPLAY differs.
        upsert('p-display', {
          structured: {
            members: [
              {
                facets: [],
                fields: [
                  { role: SECONDARY, source: shown, text: MODRA },
                  { role: SECONDARY, source: source('color-fact', { display: false }), text: MODRA },
                ],
                key: 'a',
                metrics: [],
              },
            ],
          },
          title: 'Jeden člen',
          unit: catalog,
        }),
      ]);
      const both = yield* store.queryPage(request({ lexical: lexicalOf(MODRA_QUERY) }), authorization, scope);
      expect(titles(both)).toStrictEqual(['Dva členy', 'Jeden člen']);
      expect([decision(both, 0), decision(both, 1)]).toStrictEqual([
        { kind: 'ambiguous', reasons: 2 },
        { kind: 'ambiguous', reasons: 2 },
      ]);
    }),
  );
});
