import { Effect, Option, Result, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ListAccessConditionSchema } from '../../src/access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../src/access/decision/list-access.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { AccessDeclarationSchema, AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import {
  admitCoreSearchStaffRegistration,
  admitCoreSearchStaffUnit,
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffAuthorizationDigest,
  coreSearchStaffEffectiveAuthorization,
  CoreSearchStaffEntryWriteSchema,
  CoreSearchStaffEpochCommandSchema,
  coreSearchStaffLegalEntityFits,
  coreSearchStaffRegistrationFingerprint,
  evaluateCoreSearchSegmentedQuery,
  joinCoreSearchSlots,
  joinCoreSearchVectorSegments,
  layoutCoreSearchFieldValues,
  segmentCoreSearchFacetValues,
  segmentCoreSearchVector,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffListRead,
  CoreSearchStaffRebuildTarget,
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
import {
  STRUCTURED_MAX_PHRASE_POSITIONS,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_MAX_VECTOR_BYTES,
  STRUCTURED_SEGMENT_OVERLAP_POSITIONS,
  STRUCTURED_SEGMENT_POSITIONS,
  structuredPositionalSpan,
} from '../../src/search/structured/model.ts';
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

const NAME_FIELD = 'name';
const NOTE_FIELD = 'note';
const DESCRIPTION_FIELD = 'description';
const notesGate = Schema.decodeSync(AccessFieldGroupSchema)({
  fieldClass: 'notes',
  fields: [NOTE_FIELD],
  key: 'oracle.unit.read-notes',
  kind: 'field_read',
  modes: ['run'],
  placement: { group: 'oracle', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
});
/** The governed LIST read of a unit: its title field ungated, the notes gated by `notesGate`. */
const listReadOf = (
  unit: CoreSearchStaffUnitInput,
  gated: Partial<Record<string, string>> = {},
): CoreSearchStaffListRead => ({
  accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
    key: `${unit.moduleId}.staff.list`,
    kind: 'read',
    modes: ['run'],
    placement: { group: 'oracle', level: 'basic' },
    risk: 'routine',
    selectors: [],
  }),
  accessFieldGroups: [notesGate],
  fieldGates: [NAME_FIELD, NOTE_FIELD, DESCRIPTION_FIELD].map((field) => {
    const gate = gated[field];
    return { field, gates: gate === undefined ? [] : [gate] };
  }),
  readKey: `${unit.moduleId}.staff.list`,
});
/** The scope the units of this oracle declare: tenant-scoped content, optional stock, required otherwise. */
const declarationOf = (unit: CoreSearchStaffUnitInput): CoreSearchStaffUnitDeclaration => {
  if (unit.moduleId === contents.moduleId) {
    return tenantScoped;
  }
  return unit.moduleId === stocks.moduleId ? optionalScoped : supported;
};
/** The registration of a unit: the note in body (C), the description in secondary (B). */
const registrationOf = (
  unit: CoreSearchStaffUnitInput,
  declaration: CoreSearchStaffUnitDeclaration = declarationOf(unit),
): CoreSearchStaffUnitRegistration => ({
  declaration,
  fields: { body: [NOTE_FIELD], identifiers: [], secondary: [DESCRIPTION_FIELD], title: NAME_FIELD },
  listRead: listReadOf(unit, { [NOTE_FIELD]: notesGate.key }),
  unit,
});
const admitted = (unit: CoreSearchStaffUnitInput): CoreSearchStaffUnitRegistration => registrationOf(unit);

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
  registration: CoreSearchStaffUnitRegistration = registrationOf(unit),
): CoreSearchStaffAuthorizedUnit => ({
  hiddenTitle: hidden.hiddenTitle ?? false,
  hiddenWeightClasses: hidden.hiddenWeightClasses ?? [],
  legalEntityIds: [firstEntity],
  predicate,
  registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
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
/** The building epoch `begin` returned; epoch tokens are opaque, so a test never computes one. */
const buildingOf = ({ buildingEpoch }: CoreSearchStaffEpochState): string =>
  buildingEpoch ?? CORE_SEARCH_STAFF_NO_EPOCH;
/** Opens a build of the unit and flips to it by the tokens `begin` returned: the new serving epoch. */
const serve = (store: InMemoryCoreSearchStaffCorpus, unit: CoreSearchStaffUnitInput) =>
  begin(store, unit).pipe(
    Effect.flatMap((state) => flip(store, unit, state.servingEpoch, buildingOf(state))),
    Effect.map(({ servingEpoch }) => servingEpoch),
  );

/** Opens and serves a first epoch of every unit. */
const serveFirstEpochs = (store: InMemoryCoreSearchStaffCorpus) =>
  Effect.forEach([party, catalog, projects], (unit) => serve(store, unit), { discard: true });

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
/** A tombstone naming the owner of the resource: the first company by default, null for the tenant. */
const tombstone = (
  resourceId: string,
  unit: CoreSearchStaffUnitInput,
  version: string,
  legalEntityId: string | null = firstEntity,
): CoreSearchStaffEntryWriteInput =>
  legalEntityId === null
    ? { kind: 'tombstone', resourceId, unit, version }
    : { kind: 'tombstone', legalEntityId, resourceId, unit, version };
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

  it.effect('a value on every path holds on every path, a value on no path nowhere', () =>
    Effect.gen(function* entryFirst() {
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

/** The structured content of a record with one current identifier code. */
const identifier = (resourceId: string, kind: string, value: string) => ({
  codes: [{ kind, state: 'current' as const, target: resourceId, value }],
});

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
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const alone = yield* staffReads(store, authorization);
      yield* writeAll(store, hiddenEntries);
      // An epoch that has not flipped serves nothing, however strong its match.
      const building = buildingOf(yield* begin(store, catalog));
      yield* writeAll(store, [upsert('catalog-next-epoch', { rebuildEpoch: building, title: KRATKA, unit: catalog })]);
      const [typo, text, browse] = alone;
      expect([titles(typo), typo.total]).toStrictEqual([[EVA], 2]);
      expect(titles(text)).toStrictEqual([EVA, 'Kratka kniha']);
      expect([browse.counts, browse.total]).toStrictEqual([
        [{ facet: CATEGORY, kind: TERMS, values: [{ count: 1, value: 'books' }] }],
        3,
      ]);
      // The whole pages, basis and cursor included, are identical.
      expect(yield* staffReads(store, authorization)).toStrictEqual(alone);
    }),
  );

  it.effect('finds an identifier by its prefix while it is typed, never one the caller may not see', () =>
    Effect.gen(function* identifierPrefix() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        upsert('party-vat', {
          assigned: me,
          structured: identifier('party-vat', 'vat-id', 'CZ12345678'),
          title: NOVAK,
          unit: party,
        }),
        // An order number is found by itself, not through its title.
        upsert('party-order', {
          assigned: me,
          structured: identifier('party-order', 'order-id', 'kvx2025-0001'),
          title: EVA,
          unit: party,
        }),
        // Hidden by the row predicate and by the selected company: their identifiers start the same way.
        upsert('party-colleague-vat', {
          assigned: colleague,
          structured: identifier('party-colleague-vat', 'vat-id', 'CZ12399999'),
          title: 'Kolega',
          unit: party,
        }),
        upsert('party-other-entity-vat', {
          assigned: me,
          legalEntityId: secondEntity,
          structured: identifier('party-other-entity-vat', 'vat-id', 'CZ12300000'),
          title: 'Jinde',
          unit: party,
        }),
      ]);
      const byCode = (probe: string, prefix = true) =>
        store.queryPage(
          request({ codes: { compatibility: 'strict', prefix, probes: [probe] }, order: relevance }),
          authorization,
          scope,
        );
      const vat = yield* byCode('cz123');
      expect([
        titles(vat),
        vat.total,
        vat.hits[0]?.codePrefix,
        vat.hits[0]?.protected,
        vat.hits[0]?.tier,
      ]).toStrictEqual([[NOVAK], 1, true, false, undefined]);
      expect(vat.hits[0]?.codeMatches).toStrictEqual([{ kind: 'vat-id', state: 'current', target: 'party-vat' }]);
      // Mixed case and up to the dash of a code.
      expect(titles(yield* byCode('KVX20'))).toStrictEqual([EVA]);
      expect(titles(yield* byCode('KVX2025-'))).toStrictEqual([EVA]);
      // The whole code is an exact match: protected, with no prefix flag.
      const exact = yield* byCode('kvx2025-0001');
      expect([titles(exact), exact.hits[0]?.protected, exact.hits[0]?.codePrefix]).toStrictEqual([
        [EVA],
        true,
        undefined,
      ]);
      // Hidden records never match, however their identifiers start; nor does a probe of one character.
      expect(titles(yield* byCode('CZ1239'))).toStrictEqual([]);
      expect(titles(yield* byCode('CZ1230'))).toStrictEqual([]);
      expect(titles(yield* byCode('c'))).toStrictEqual([]);
      // Without prefix lookup only the whole identifier matches.
      expect(titles(yield* byCode('cz123', false))).toStrictEqual([]);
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
      const crowded = yield* makeCorpus;
      yield* serveFirstEpochs(crowded);
      yield* writeAll(crowded, visibleEntries);
      const inFirst = companyScopeOf(firstEntity);
      const alone = yield* staffReads(crowded, authorization, inFirst);
      yield* writeAll(crowded, [...secondOnly, firstProject]);
      expect(coreSearchStaffEffectiveAuthorization(both, inFirst)).toStrictEqual(authorization);
      expect(coreSearchStaffEffectiveAuthorization(both, companyScopeOf(letteredEntity))).toStrictEqual({ units: [] });
      // Hits, totals, typo result, facets and the cursor basis are those of the first company alone.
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
      // A rebuild of the party unit: the new epoch holds Eva only, and the flip retires the old one at once.
      const state = yield* begin(store, party);
      const building = buildingOf(state);
      expect([building === state.servingEpoch, state.servingEpoch === CORE_SEARCH_STAFF_NO_EPOCH]).toStrictEqual([
        false,
        false,
      ]);
      yield* writeAll(store, [
        upsert('party-kratka', { assigned: me, rebuildEpoch: building, title: EVA, unit: party }),
      ]);
      expect((yield* search).total).toBe(1);
      expect(isInvalid(yield* hiddenFailure(flip(store, party, building, building)))).toBe(true);
      yield* flip(store, party, state.servingEpoch, building);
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
      const state = yield* begin(store, catalog);
      yield* writeAll(store, [
        upsert('project-new', { title: 'Aaa projekt', unit: projects }),
        upsert('party-new-colleague', { assigned: colleague, title: 'Aaa kolega', unit: party }),
        upsert('catalog-building', { rebuildEpoch: buildingOf(state), title: 'Aaa kniha', unit: catalog }),
      ]);
      const continued = yield* following(store, base, first, authorization);
      expect(titles(continued)).toStrictEqual([NOVAK]);
      expect(continued).toStrictEqual(second);
      yield* flip(store, catalog, state.servingEpoch, buildingOf(state));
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
      yield* serve(store, projects);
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
          registrationOf(warehouse, regional),
          registrationOf(ledger, { ...regional, exactLookup: true }),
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
      yield* serve(store, catalog);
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

const scopedCorpus = corpusOf({
  units: [admitted(party), admitted(catalog), admitted(projects), admitted(contents), admitted(stocks)],
});
/** Opens and serves a first epoch of every unit of `scopedCorpus`. */
const serveScopedEpochs = (store: InMemoryCoreSearchStaffCorpus) =>
  Effect.forEach([party, catalog, projects, contents, stocks], (unit) => serve(store, unit), { discard: true });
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
        const crowded = yield* scopedCorpus;
        yield* serveScopedEpochs(crowded);
        yield* writeAll(crowded, visible);
        const alone = yield* staffReads(crowded, mixed, inFirst);
        yield* writeAll(crowded, hidden);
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
/**
 * Serves a first epoch with Novák visible and opens a build of the party unit: the store, the
 * backfill of a Novák version into that build, and the flip to it, by the tokens `begin` returned.
 */
const rebuilding = Effect.gen(function* rebuildingParty() {
  const store = yield* makeCorpus;
  yield* serveFirstEpochs(store);
  yield* writeAll(store, [novak('1')]);
  const state = yield* begin(store, party);
  const building = buildingOf(state);
  expect(building === state.servingEpoch || state.servingEpoch === CORE_SEARCH_STAFF_NO_EPOCH).toBe(false);
  return {
    backfill: (version: string) =>
      upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch: building, title: NOVAK, unit: party, version }),
    building,
    flipParty: flip(store, party, state.servingEpoch, building),
    serving: state.servingEpoch,
    store,
  };
});

/** Version 2 of Novák under another title, its name fact shown or not. */
const named = (title: string, display: boolean): EntrySpec => ({
  assigned: me,
  structured: { fields: [{ role: 'title', source: source('name-fact', { display }), text: title }] },
  title,
  unit: party,
  version: '2',
});

describe('owner writes and unit epochs', () => {
  it.effect('a live tombstone reaches the building epoch, so the flip does not restore the row', () =>
    Effect.gen(function* tombstoneAcrossFlip() {
      const { backfill, flipParty, store } = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, '2'))).toStrictEqual({ applied: true });
      yield* flipParty;
      expect((yield* searchNovak(store)).total).toBe(0);
    }),
  );

  it.effect('a live reassignment reaches the building epoch, so the flip does not restore the row', () =>
    Effect.gen(function* reassignmentAcrossFlip() {
      const { backfill, flipParty, store } = yield* rebuilding;
      yield* writeOne(store, backfill('1'));
      yield* writeOne(store, novak('2', colleague));
      yield* flipParty;
      expect((yield* searchNovak(store)).total).toBe(0);
    }),
  );

  it.effect('a backfill never replaces a newer tombstone, and live writes after the flip apply', () =>
    Effect.gen(function* backfillBehindTombstone() {
      const { backfill, flipParty, store } = yield* rebuilding;
      // The tombstone is stored in the building epoch although that epoch holds no entry yet.
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, '5'))).toStrictEqual({ applied: true });
      expect(yield* writeOne(store, backfill('4'))).toStrictEqual({ applied: false });
      yield* flipParty;
      expect((yield* searchNovak(store)).total).toBe(0);
      expect(yield* writeOne(store, novak('6'))).toStrictEqual({ applied: true });
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
    }),
  );

  it.effect('a backfill must name the building epoch, and a unit without epochs takes nothing', () =>
    Effect.gen(function* backfillEpoch() {
      const { serving, store } = yield* rebuilding;
      const naming = (rebuildEpoch: string) =>
        hiddenFailure(writeOne(store, upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch, title: NOVAK, unit: party })));
      // The serving epoch and an epoch nobody builds are both refused.
      expect((yield* Effect.all([naming(serving), naming(BIGINT_MAX)])).map(isInvalid)).toStrictEqual([true, true]);
      const fresh = yield* makeCorpus;
      expect(yield* writeOne(fresh, novak('1'))).toStrictEqual({ applied: false });
      expect(yield* writeOne(fresh, tombstone(PARTY_NOVAK, party, '2'))).toStrictEqual({ applied: false });
    }),
  );

  it.effect('a live write is judged by every target before any changes; a conflict leaves both', () =>
    Effect.gen(function* conflictingLiveWrite() {
      const { building, flipParty, store } = yield* rebuilding;
      const younger = 'Jan Novák mladší';
      const backfilled = upsert(PARTY_NOVAK, { ...named(younger, true), rebuildEpoch: building });
      expect(yield* writeOne(store, backfilled)).toStrictEqual({ applied: true });
      // Version 2 in the building epoch differs from both: by a third title, and by its DISPLAY grant alone.
      const refused = yield* Effect.forEach(
        [upsert(PARTY_NOVAK, named('Jan Novák starší', true)), upsert(PARTY_NOVAK, named(younger, false))],
        (write) => hiddenFailure(writeOne(store, write)),
      );
      expect(refused.map(isInvalid)).toStrictEqual([true, true]);
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
      yield* flipParty;
      expect(titles(yield* searchNovak(store))).toStrictEqual([younger]);
    }),
  );

  it.effect('an equal live replay over two equal targets applies nothing and changes no hit', () =>
    Effect.gen(function* equalReplay() {
      const { backfill, flipParty, store } = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      const before = yield* searchNovak(store);
      expect(yield* writeOne(store, novak('1'))).toStrictEqual({ applied: false });
      expect(yield* searchNovak(store)).toStrictEqual(before);
      yield* flipParty;
      // The served entry is now the one of the new epoch: the same hit under that entry's own row handle.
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
      const { backfill, flipParty, store } = yield* rebuilding;
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(isInvalid(yield* hiddenFailure(writeOne(store, tombstone(PARTY_NOVAK, party, BIGINT_OVER))))).toBe(true);
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
      // Had either epoch taken the tombstone, the next owner write would be older than it there.
      expect(yield* writeOne(store, novak('2'))).toStrictEqual({ applied: true });
      yield* flipParty;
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
      const { backfill, building, flipParty, serving, store } = yield* rebuilding;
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
          writer.changeEpoch({ expectedEpoch: serving, kind: 'flip', nextEpoch: building, unit: party }, ownCompany),
        ),
        // A backfill writes every company of the unit: even of the company's own resource, never company-scoped.
        hiddenFailure(writer.write(backfill('1'), ownCompany)),
      ]);
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true, true, true, true]);
      expect(yield* writeOne(store, backfill('1'))).toStrictEqual({ applied: true });
      expect(yield* writer.write(novak('2'), ownCompany)).toStrictEqual({ applied: true });
      // A tenant-wide scope may reassign the entry; its former company can no longer replace it.
      expect(yield* writer.write(inSecond('3'), scope)).toStrictEqual({ applied: true });
      expect(isInvalid(yield* hiddenFailure(writer.write(tombstone(PARTY_NOVAK, party, '4'), ownCompany)))).toBe(true);
      yield* flipParty;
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
      // A build is open, so only the writer check can refuse the foreign flip of it.
      const state = yield* own.changeEpoch({ kind: 'begin', unit: party }, scope);
      const opened = {
        expectedEpoch: state.servingEpoch,
        kind: 'flip',
        nextEpoch: buildingOf(state),
        unit: party,
      } as const;
      const read = store.queryPage(request(), authorization, scope);
      const before = yield* read;
      const foreign = store.writer('catalog');
      const refused = yield* Effect.all([
        hiddenFailure(foreign.changeEpoch(opened, scope)),
        hiddenFailure(foreign.write(novak('2', colleague), scope)),
        hiddenFailure(foreign.write(tombstone(PARTY_NOVAK, party, '2'), scope)),
        hiddenFailure(foreign.changeEpoch({ kind: 'begin', unit: party }, scope)),
      ]);
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true, true]);
      expect(yield* read).toStrictEqual(before);
      expect(yield* own.write(novak('2', colleague), scope)).toStrictEqual({ applied: true });
      expect(yield* own.write(tombstone('party-kratka', party, '2'), scope)).toStrictEqual({ applied: true });
      expect(yield* own.changeEpoch(opened, scope)).toStrictEqual({ servingEpoch: buildingOf(state) });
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
 * The same entries in their next version; every party entry also carries the six typo neighbours
 * in the secondary (B) role, and Novák the exact term repeated, placed before his visible note.
 * Unmasked, the neighbours (in four entries) would outrank the visible term (in three) for every
 * typo slot.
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
        version: '2',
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
      // One store, before and after the hidden text is written: the epochs, and so the cursors, are the same.
      const crowded = yield* makeCorpus;
      yield* serveFirstEpochs(crowded);
      yield* writeAll(crowded, grantEntries);
      const alone = yield* staffReads(crowded, hidesSecondary);
      const notes = yield* noteReads(crowded, hidesSecondary);
      yield* writeAll(crowded, withHiddenText);
      const [typo] = alone;
      expect([titles(typo), typo.total]).toStrictEqual([[EVA], 2]);
      // Unmasked statistics would give every typo slot to the hidden neighbours.
      expect((yield* staffReads(crowded, authorization))[0].total).toBe(4);
      expect(yield* staffReads(crowded, hidesSecondary)).toStrictEqual(alone);
      // The visible note's evidence is stated inside its own role: hidden text before it changes nothing.
      const [note] = notes;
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
      expect(yield* noteReads(crowded, hidesSecondary)).toStrictEqual(notes);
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
        request({ codes: { compatibility: 'strict', prefix: false, probes: ['P-7'] } }),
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
      const code = yield* read({ codes: { compatibility: 'strict', prefix: false, probes: [JACKET_CODE] } });
      // Member A and member B each say "modrá" from another fact: two reasons.
      expect(decision(blue)).toStrictEqual({
        kind: 'ambiguous',
        occurrences: [
          expect.objectContaining({ fact: VARIANT_A_COLOR }),
          expect.objectContaining({ fact: 'variant-b-color' }),
        ],
      });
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
        request({ codes: { compatibility: 'strict', prefix: false, probes: [JACKET_CODE] } }),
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
        request({ codes: { compatibility: 'strict', prefix: false, probes: ['GL-1'] } }),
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
        { kind: 'ambiguous', occurrences: [expect.any(Object), expect.any(Object)] },
        { kind: 'ambiguous', occurrences: [expect.any(Object), expect.any(Object)] },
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
        { kind: 'ambiguous', occurrences: [expect.any(Object), expect.any(Object)] },
        { kind: 'ambiguous', occurrences: [expect.any(Object), expect.any(Object)] },
      ]);
    }),
  );
});

/* Module reconciliation, registration fingerprints and epoch tokens ---------------------------- */

const fingerprintOf = (registration: CoreSearchStaffUnitRegistration) =>
  coreSearchStaffRegistrationFingerprint(registration, profileFingerprint);
/** The logical rebuild work of a registration, without the incarnation the store allocated. */
const rebuildOf = (registration: CoreSearchStaffUnitRegistration) => ({
  registrationFingerprint: fingerprintOf(registration),
  unit: registration.unit,
});
const workOf = (targets: readonly CoreSearchStaffRebuildTarget[]) =>
  targets.map((target) => Struct.omit(target, ['incarnation']));
const partyModule = (registrations: readonly CoreSearchStaffUnitRegistration[]) => ({
  moduleKey: party.moduleId,
  registrations,
});
/** The party registration after the gated note moved from body (C) to secondary (B), company scope unchanged. */
const movedNote: CoreSearchStaffUnitRegistration = {
  ...registrationOf(party),
  fields: { body: [DESCRIPTION_FIELD], identifiers: [], secondary: [NOTE_FIELD], title: NAME_FIELD },
};
const regionalDeclaration: CoreSearchStaffUnitDeclaration = {
  ...supported,
  dimensions: [...supported.dimensions, 'region'],
};
const SECRET = 'tajemstvi';
/** Novák with the secret note in `role`. */
const noteSpec = (role: string): EntrySpec => ({
  assigned: me,
  structured: {
    fields: [
      { role: 'title', text: NOVAK },
      { role, text: SECRET },
    ],
  },
  title: NOVAK,
  unit: party,
});
const noteOf = (role: string) => upsert(PARTY_NOVAK, noteSpec(role));
/** The page of a read as a caller gets it, without the cursor that binds the authorization. */
const answerOf = (page: CoreSearchStructuredPage) => [page.hits, page.total, page.counts];
const backfillNovak = (rebuildEpoch: string) =>
  upsert(PARTY_NOVAK, { assigned: me, rebuildEpoch, title: NOVAK, unit: party });
const CODE_FIELD = 'code';
/** A field read group governing the given result paths of the party LIST read. */
const fieldGroupOf = (key: string, fields: readonly [string, ...string[]]) =>
  Schema.decodeSync(AccessFieldGroupSchema)({
    fieldClass: 'notes',
    fields,
    key,
    kind: 'field_read',
    modes: ['run'],
    placement: { group: 'oracle', level: 'extended' },
    risk: 'sensitive',
    selectors: [],
  });

describe('module reconciliation of staff units', () => {
  it('admits only a registration whose LIST read represents every mapped field', () => {
    const registration = admitted(party);
    const { listRead } = registration;
    const withGates = (fieldGates: CoreSearchStaffListRead['fieldGates']): CoreSearchStaffUnitRegistration =>
      listRead === undefined ? registration : { ...registration, listRead: { ...listRead, fieldGates } };
    const kinds = [
      registration,
      Struct.omit(registration, ['listRead']),
      withGates(listRead?.fieldGates.slice(1) ?? []),
      { ...registration, fields: { ...registration.fields, identifiers: [NOTE_FIELD] } },
      { ...Struct.omit(registration, ['listRead']), declaration: { ...supported, exactLookup: true } },
      // The note is protected by its field read group: an empty gate set does not attest it away.
      withGates([NAME_FIELD, NOTE_FIELD, DESCRIPTION_FIELD].map((field) => ({ field, gates: [] }))),
    ].map((candidate: CoreSearchStaffUnitRegistration) => admitCoreSearchStaffRegistration(candidate).kind);
    expect(kinds).toStrictEqual(['indexed', 'blocked', 'blocked', 'blocked', 'exact-lookup-only', 'blocked']);
    expect(fingerprintOf(movedNote)).not.toBe(fingerprintOf(registration));
  });

  it('decides an exact-only unit once: what Core provisions is what the Shell reports', () => {
    const exactOnly = { ...supported, exactLookup: true, searchable: false };
    const withoutRecords = Struct.omit(registrationOf(party, exactOnly), ['listRead']);
    expect([
      admitCoreSearchStaffRegistration(withoutRecords),
      admitCoreSearchStaffRegistration({ ...withoutRecords, declaration: { ...exactOnly, exactLookup: false } }),
      admitCoreSearchStaffRegistration(registrationOf(party, exactOnly)),
    ]).toStrictEqual([
      { kind: 'exact-lookup-only', reason: 'the unit is not searchable, only read exactly by reference' },
      { kind: 'nothing-to-search' },
      { kind: 'exact-lookup-only', reason: 'the unit is not searchable, only read exactly by reference' },
    ]);
  });

  it('a protected identifier whose gate is omitted is no indexed admission, nor one whose gate is named', () => {
    const codeGate = fieldGroupOf('oracle.unit.read-code', [CODE_FIELD]);
    const withCode = (gates: readonly string[]): CoreSearchStaffUnitRegistration => {
      const registration = admitted(party);
      const listRead = listReadOf(party, { [NOTE_FIELD]: notesGate.key });
      return {
        ...registration,
        fields: { ...registration.fields, identifiers: [CODE_FIELD] },
        listRead: {
          ...listRead,
          accessFieldGroups: [notesGate, codeGate],
          fieldGates: [...listRead.fieldGates, { field: CODE_FIELD, gates }],
        },
      };
    };
    expect([
      admitCoreSearchStaffRegistration(withCode([])),
      admitCoreSearchStaffRegistration(withCode([codeGate.key])),
    ]).toStrictEqual([
      { kind: 'blocked', reason: 'a field read group of the list read governs a mapped field whose gates omit it' },
      { kind: 'blocked', reason: 'field gates differ within one weight class or gate an identifier' },
    ]);
    // A group governing a path inside the mapped field protects the field as well.
    const nested = fieldGroupOf('oracle.unit.read-code-detail', [`${CODE_FIELD}.detail`]);
    const unguarded = withCode([]);
    expect(
      unguarded.listRead === undefined
        ? undefined
        : admitCoreSearchStaffRegistration({
            ...unguarded,
            listRead: { ...unguarded.listRead, accessFieldGroups: [notesGate, nested] },
          }).kind,
    ).toBe('blocked');
  });

  it('ignores the order of every unordered set of a registration, and only of those', () => {
    const listRead = listReadOf(party, { [NOTE_FIELD]: notesGate.key });
    const registration: CoreSearchStaffUnitRegistration = { ...admitted(party), listRead };
    const widerGate = fieldGroupOf(notesGate.key, [NOTE_FIELD, 'remark']);
    const withRead = (read: CoreSearchStaffListRead): CoreSearchStaffUnitRegistration => ({
      ...registration,
      listRead: read,
    });
    const selecting = (selectors: CoreSearchStaffListRead['accessDeclaration']['selectors']) =>
      withRead({ ...listRead, accessDeclaration: { ...listRead.accessDeclaration, selectors } });
    const governing = (fields: readonly [string, ...string[]]) =>
      withRead({ ...listRead, accessFieldGroups: [{ ...widerGate, fields }] });
    expect([
      fingerprintOf(withRead({ ...listRead, fieldGates: listRead.fieldGates.toReversed() })),
      fingerprintOf(selecting(['team', 'assigned'])),
      fingerprintOf(governing(['remark', NOTE_FIELD])),
      fingerprintOf({
        ...registration,
        declaration: { ...registration.declaration, dimensions: registration.declaration.dimensions.toReversed() },
      }),
    ]).toStrictEqual([
      fingerprintOf(registration),
      fingerprintOf(selecting(['assigned', 'team'])),
      fingerprintOf(governing([NOTE_FIELD, 'remark'])),
      fingerprintOf(registration),
    ]);
    // The fields of one role lay out positions: their order is part of the registration.
    const twoBodies = { ...registration, fields: { ...registration.fields, body: [NOTE_FIELD, 'remark'] } };
    expect(fingerprintOf({ ...twoBodies, fields: { ...twoBodies.fields, body: ['remark', NOTE_FIELD] } })).not.toBe(
      fingerprintOf(twoBodies),
    );
  });

  it.effect('keeps identical registrations with their epochs and never touches another module', () =>
    Effect.gen(function* identical() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, visibleEntries);
      const before = yield* staffReads(store, authorization);
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual([]);
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual([]);
      // The same registration with its unordered sets in another order keeps the unit and its serving epoch.
      const registration = admitted(party);
      const reordered =
        registration.listRead === undefined
          ? registration
          : {
              ...registration,
              declaration: { ...registration.declaration, dimensions: supported.dimensions.toReversed() },
              listRead: { ...registration.listRead, fieldGates: registration.listRead.fieldGates.toReversed() },
            };
      expect(yield* store.provision(partyModule([reordered]))).toStrictEqual([]);
      expect(yield* staffReads(store, authorization)).toStrictEqual(before);
      // A registration of another module is refused and changes nothing.
      const foreign = yield* hiddenFailure(store.provision(partyModule([admitted(catalog)])));
      expect(isInvalid(foreign)).toBe(true);
      expect(yield* staffReads(store, authorization)).toStrictEqual(before);
    }),
  );

  it.effect('withdraws a unit no longer indexed; readmitted, it needs a fresh epoch', () =>
    Effect.forEach(
      [
        [registrationOf(party, regionalDeclaration)],
        [registrationOf(party, { ...regionalDeclaration, exactLookup: true })],
        [],
      ],
      (registrations) =>
        Effect.gen(function* withdrawn() {
          const store = yield* makeCorpus;
          yield* serveFirstEpochs(store);
          yield* writeAll(store, visibleEntries);
          const staleWriter = writerOf(store, party);
          const kratka = request({ lexical: lexicalOf('kratka') });
          expect(refs(yield* store.queryPage(kratka, authorization, scope))).toStrictEqual([
            'party-registry/party-kratka',
            'catalog/catalog-kratka',
          ]);
          expect(yield* store.provision(partyModule(registrations))).toStrictEqual([]);
          // No stale hit of the withdrawn unit; the catalog unit of another module still serves.
          const page = yield* store.queryPage(kratka, authorization, scope);
          expect([refs(page), page.unavailableUnits]).toStrictEqual([['catalog/catalog-kratka'], [party]]);
          const refused = yield* Effect.all([
            hiddenFailure(staleWriter.write(novak('5'), scope)),
            hiddenFailure(writeOne(store, novak('5'))),
            hiddenFailure(begin(store, party)),
          ]);
          expect(refused.map(isNotProvisioned)).toStrictEqual([true, true, true]);
          // Readmitted: a new incarnation without an epoch and without the old entries.
          expect(workOf(yield* store.provision(partyModule([admitted(party)])))).toStrictEqual([
            rebuildOf(admitted(party)),
          ]);
          expect(yield* writeOne(store, novak('6'))).toStrictEqual({ applied: false });
          expect((yield* searchNovak(store)).total).toBe(0);
          const state = yield* begin(store, party);
          expect(state.servingEpoch).toBe(CORE_SEARCH_STAFF_NO_EPOCH);
          yield* writeOne(store, backfillNovak(buildingOf(state)));
          yield* flip(store, party, state.servingEpoch, buildingOf(state));
          expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
        }),
      { discard: true },
    ),
  );

  it.effect('a changed mapping serves neither the old epoch nor the rebuilt one to an old authorization', () =>
    Effect.gen(function* changedMapping() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [noteOf(BODY), ...visibleEntries.slice(2)]);
      const staleWriter = writerOf(store, party);
      const counted = { counts: [{ facet: CATEGORY, kind: TERMS, limit: 10 }] } as const;
      const secret = request({ ...counted, lexical: lexicalOf(SECRET) });
      const misspelled = request({ ...counted, lexical: lexicalOf('tajemstvy', true) });
      const under = (registration: CoreSearchStaffUnitRegistration, hidden: readonly ('B' | 'C')[]) => ({
        units: [grant(party, assignedToMe, { hiddenWeightClasses: hidden }, registration), grant(catalog, everyRow)],
      });
      const reads = (registration: CoreSearchStaffUnitRegistration, hidden: readonly ('B' | 'C')[]) =>
        Effect.forEach([secret, misspelled], (read) =>
          store.queryPage(read, under(registration, hidden), scope).pipe(Effect.map(answerOf)),
        );
      const withoutParty = yield* Effect.forEach([secret, misspelled], (read) =>
        store.queryPage(read, { units: [grant(catalog, everyRow)] }, scope).pipe(Effect.map(answerOf)),
      );
      // Under the old mapping the note is body text: a caller granted it finds it, one denied it does not.
      expect([
        (yield* store.queryPage(secret, under(admitted(party), []), scope)).total,
        (yield* store.queryPage(secret, under(admitted(party), ['C']), scope)).total,
      ]).toStrictEqual([1, 0]);
      const [target] = yield* store.provision(partyModule([movedNote]));
      expect(target === undefined ? [] : workOf([target])).toStrictEqual([rebuildOf(movedNote)]);
      // The old epoch holds the note as body text, which the new mapping does not hide: it serves nobody.
      const unserved = [
        ...(yield* reads(admitted(party), ['C'])),
        ...(yield* reads(movedNote, ['B'])),
        ...(yield* reads(movedNote, [])),
      ];
      expect(unserved).toStrictEqual([...withoutParty, ...withoutParty, ...withoutParty]);
      // Nor is the old incarnation written; the unchanged catalog registration keeps serving.
      expect(isNotProvisioned(yield* hiddenFailure(staleWriter.write(noteOf(SECONDARY), scope)))).toBe(true);
      expect(
        titles(yield* store.queryPage(request({ lexical: lexicalOf('kratka') }), authorization, scope)),
      ).toStrictEqual(['Kratka kniha']);
      // Rebuilt under the new mapping, the note is secondary text (B) and serves.
      const writer = store.writer(party.writerModuleKey);
      const state = yield* writer.changeEpoch({ kind: 'begin', unit: party }, scope);
      yield* writer.write(upsert(PARTY_NOVAK, { ...noteSpec(SECONDARY), rebuildEpoch: buildingOf(state) }), scope);
      yield* flip(store, party, state.servingEpoch, buildingOf(state));
      expect((yield* reads(movedNote, [])).map(([, total]) => total)).toStrictEqual([1, 1]);
      expect(yield* reads(movedNote, ['B'])).toStrictEqual(withoutParty);
      // A decision of the old registration hid only C: it gets no hit, count, suggestion or reason of it.
      expect(yield* reads(admitted(party), ['C'])).toStrictEqual(withoutParty);
      expect(yield* reads(admitted(party), [])).toStrictEqual(withoutParty);
    }),
  );

  it.effect('reuses an interrupted first-build epoch until it starts serving', () =>
    Effect.gen(function* resumesFirstBuild() {
      const store = yield* makeCorpus;
      const writer = writerOf(store, party);
      const beginFirst = writer.changeEpoch({ kind: 'begin-first', unit: party }, scope);
      const opened = yield* beginFirst;
      const epoch = buildingOf(opened);
      expect(yield* writer.write(backfillNovak(epoch), scope)).toEqual({ applied: true });
      expect(yield* beginFirst).toEqual(opened);
      expect(yield* writer.write(backfillNovak(epoch), scope)).toEqual({ applied: false });
      yield* flip(store, party, opened.servingEpoch, epoch);
      expect(yield* beginFirst).toEqual({ servingEpoch: epoch });
    }),
  );

  it.effect('an epoch token of an old incarnation never names the new one', () =>
    Effect.gen(function* staleTokens() {
      const store = yield* makeCorpus;
      const oldWriter = writerOf(store, party);
      const old = yield* oldWriter.changeEpoch({ kind: 'begin', unit: party }, scope);
      const oldEpoch = buildingOf(old);
      expect(yield* oldWriter.write(backfillNovak(oldEpoch), scope)).toStrictEqual({ applied: true });
      yield* store.provision(partyModule([movedNote]));
      const next = yield* begin(store, party);
      const newEpoch = buildingOf(next);
      expect(newEpoch).not.toBe(oldEpoch);
      // The old build's delayed backfill and flip are refused, through either writer.
      const refused = yield* Effect.all([
        hiddenFailure(writeOne(store, backfillNovak(oldEpoch))),
        hiddenFailure(flip(store, party, next.servingEpoch, oldEpoch)),
        hiddenFailure(oldWriter.write(backfillNovak(newEpoch), scope)),
        hiddenFailure(
          oldWriter.changeEpoch(
            { expectedEpoch: next.servingEpoch, kind: 'flip', nextEpoch: newEpoch, unit: party },
            scope,
          ),
        ),
      ]);
      expect([
        isInvalid(refused[0]),
        isInvalid(refused[1]),
        isNotProvisioned(refused[2]),
        isNotProvisioned(refused[3]),
      ]).toStrictEqual([true, true, true, true]);
      // The new build is not disturbed and publishes.
      expect(yield* writeOne(store, backfillNovak(newEpoch))).toStrictEqual({ applied: true });
      expect(yield* flip(store, party, next.servingEpoch, newEpoch)).toStrictEqual({ servingEpoch: newEpoch });
      const moved = { units: [grant(party, assignedToMe, {}, movedNote)] };
      expect(titles(yield* store.queryPage(request({ lexical: lexicalOf('novak') }), moved, scope))).toStrictEqual([
        NOVAK,
      ]);
    }),
  );

  it.effect('an epoch token of another corpus generation never names a build', () =>
    Effect.gen(function* otherGeneration() {
      const previous = yield* makeCorpus;
      const previousEpoch = buildingOf(yield* begin(previous, party));
      // The next generation of the corpus: the same unit under the same registration, built anew.
      const current = yield* makeCorpus;
      const state = yield* begin(current, party);
      expect(buildingOf(state)).not.toBe(previousEpoch);
      expect(isInvalid(yield* hiddenFailure(writeOne(current, backfillNovak(previousEpoch))))).toBe(true);
      expect(isInvalid(yield* hiddenFailure(flip(current, party, state.servingEpoch, previousEpoch)))).toBe(true);
      expect(yield* writeOne(current, backfillNovak(buildingOf(state)))).toStrictEqual({ applied: true });
    }),
  );

  it.effect('names every admitted unit without a serving epoch, once, until it serves', () =>
    Effect.gen(function* rebuildWork() {
      const store = yield* corpusOf({ units: [] });
      const pending = yield* store.provision(partyModule([admitted(party)]));
      expect(workOf(pending)).toStrictEqual([rebuildOf(admitted(party))]);
      // Repeated, the same work: one unit under one registration and incarnation, nothing new.
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual(pending);
      // A unit still building is unserved, so a repair finds it again.
      const state = yield* begin(store, party);
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual(pending);
      // A live write to the unserved unit is not an error: it stores nothing it could serve.
      expect(yield* writeOne(store, novak('1'))).toStrictEqual({ applied: true });
      yield* flip(store, party, state.servingEpoch, buildingOf(state));
      // Serving under the same registration: no initial rebuild.
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual([]);
      // Withdrawn and readmitted under the identical registration: new work for a new incarnation.
      expect(yield* store.provision(partyModule([]))).toStrictEqual([]);
      const readmitted = yield* store.provision(partyModule([admitted(party)]));
      expect(workOf(readmitted)).toStrictEqual(workOf(pending));
      expect(readmitted.map(({ incarnation }) => incarnation)).not.toStrictEqual(
        pending.map(({ incarnation }) => incarnation),
      );
      expect(yield* store.provision(partyModule([admitted(party)]))).toStrictEqual(readmitted);
    }),
  );
});

/* Company authority before version order (F-8) ------------------------------------------------- */

const ofSecond = (version: string) =>
  upsert(PARTY_NOVAK, { assigned: me, legalEntityId: secondEntity, title: NOVAK, unit: party, version });
const ofFirst = (version: string) => upsert(PARTY_NOVAK, { assigned: me, title: NOVAK, unit: party, version });
const decodesWrite = (write: CoreSearchStaffEntryWriteInput) =>
  Result.isSuccess(Schema.decodeUnknownResult(CoreSearchStaffEntryWriteSchema)(write));

describe('company authority is judged before any version', () => {
  const inFirst = companyScopeOf(firstEntity);

  it('a tombstone names the owner of its resource in the canonical identifier domain', () => {
    const decodes = decodesWrite;
    expect([
      decodes(tombstone(PARTY_NOVAK, party, '2')),
      decodes(tombstone(PARTY_NOVAK, contents, '2', null)),
      decodes(tombstone(PARTY_NOVAK, party, '2', upper(letteredEntity))),
    ]).toStrictEqual([true, true, false]);
  });

  it.effect('a tombstone fits its unit company scope and names exactly the stored owner', () =>
    Effect.gen(function* tombstoneOwner() {
      const store = yield* scopedCorpus;
      yield* serveScopedEpochs(store);
      yield* writeAll(store, [
        ofSecond('1'),
        withoutCompany(upsert('content-tenant', { title: KRATKA, unit: contents })),
      ]);
      // A build is open and holds nothing yet: the serving entry's owner decides the tombstone alone.
      yield* begin(store, party);
      const refused = yield* Effect.forEach(
        [
          tombstone(PARTY_NOVAK, party, '2', null),
          tombstone(PARTY_NOVAK, party, '2'),
          tombstone('content-tenant', contents, '2'),
        ],
        (write) => hiddenFailure(writeOne(store, write)),
      );
      expect(refused.map(isInvalid)).toStrictEqual([true, true, true]);
      expect(yield* writeOne(store, tombstone(PARTY_NOVAK, party, '2', secondEntity))).toStrictEqual({ applied: true });
      expect(yield* writeOne(store, tombstone('content-tenant', contents, '2', null))).toStrictEqual({ applied: true });
    }),
  );

  it.effect('no company takes over a resource another company owned before its deletion', () =>
    Effect.gen(function* deletedResource() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      const writer = writerOf(store, party);
      yield* writeAll(store, [ofSecond('1'), tombstone(PARTY_NOVAK, party, '2', secondEntity)]);
      // The first company names itself and a higher version: the second company's tombstone stays.
      const takeovers = yield* Effect.all([
        hiddenFailure(writer.write(ofFirst('3'), inFirst)),
        hiddenFailure(writer.write(tombstone(PARTY_NOVAK, party, '3'), inFirst)),
      ]);
      expect(takeovers.map(isInvalid)).toStrictEqual([true, true]);
      expect((yield* searchNovak(store)).total).toBe(0);
      // The second company itself, and a tenant-wide reassignment, still write it.
      expect(yield* writer.write(ofSecond('3'), companyScopeOf(secondEntity))).toStrictEqual({ applied: true });
      expect(yield* writer.write(ofFirst('4'), scope)).toStrictEqual({ applied: true });
      expect(yield* writer.write(ofFirst('5'), inFirst)).toStrictEqual({ applied: true });
      expect(titles(yield* searchNovak(store))).toStrictEqual([NOVAK]);
    }),
  );
});

/* Logical bounds: facets are not capped by the code bound --------------------------------------- */

describe('a logical facet has no value bound of its own', () => {
  const values = Array.from({ length: 4001 }, (_, index) => `kategorie-${String(index).padStart(4, '0')}`);
  const [firstValue = '', ...restValues] = values;
  const lastValue = values.at(-1) ?? '';
  const wideFacet = { facets: [{ facet: CATEGORY, values: termValues([firstValue, ...restValues]) }] };
  const decodeDocument = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema);
  const base = { codes: [], facets: [], fields: [], members: [], metrics: [] };

  it('4,001 distinct values decode; a repeated value and 4,001 codes do not', () => {
    expect(Result.isSuccess(decodeDocument({ ...base, ...wideFacet }))).toBe(true);
    expect(violation(wideFacet)).toBeUndefined();
    expect(
      violation({ facets: [{ facet: CATEGORY, values: termValues([firstValue, ...restValues, lastValue]) }] }),
    ).toBe('Core Search structured document repeats a facet or a facet value');
    const codes = Array.from({ length: 4001 }, (_, index) => ({
      kind: 'sku',
      state: 'current',
      target: 'p-codes',
      value: `C-${index}`,
    }));
    expect(Result.isSuccess(decodeDocument({ ...base, codes }))).toBe(false);
    expect(Result.isSuccess(decodeDocument({ ...base, codes: codes.slice(1) }))).toBe(true);
  });

  it.effect('the last of 4,001 values filters and counts prospectively', () =>
    Effect.gen(function* lastValueFilters() {
      const store = yield* makeCorpus;
      yield* serveFirstEpochs(store);
      yield* writeAll(store, [
        upsert('p-wide-facet', { structured: wideFacet, title: 'Široká kategorie', unit: catalog }),
        upsert('p-narrow-facet', {
          structured: { facets: [{ facet: CATEGORY, values: termValues([firstValue]) }] },
          title: 'Úzká kategorie',
          unit: catalog,
        }),
      ]);
      const page = yield* store.queryPage(
        request({
          counts: [{ facet: CATEGORY, kind: TERMS, limit: 2, values: [lastValue, firstValue] }],
          filters: [{ facet: CATEGORY, kind: TERMS, values: [lastValue] }],
        }),
        authorization,
        scope,
      );
      expect([titles(page), page.total]).toStrictEqual([['Široká kategorie'], 1]);
      expect(page.counts).toStrictEqual([
        {
          facet: CATEGORY,
          kind: TERMS,
          // In the order the request names them; the first value joins the selection prospectively.
          values: [
            { count: 1, value: lastValue },
            { count: 2, value: firstValue },
          ],
        },
      ]);
    }),
  );
});

/* Member markers are segmented apart from the position windows ---------------------------------- */

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;
/** Stored bytes of one segment, counted as PostgreSQL stores a vector with the longest scope prefix. */
const segmentBytes = (vector: LexemeVector): number =>
  [...vector].reduce(
    (total, [text, positions]) =>
      total +
      utf8Length(text) +
      STRUCTURED_MAX_SCOPE_PREFIX_BYTES +
      (positions.length === 0 ? 0 : 3 + 2 * positions.length),
    0,
  );
/** A distinct alphabetic word of 100 letters per index. */
const longWord = (index: number) =>
  `${[3, 2, 1, 0].map((digit) => String.fromCodePoint(97 + (Math.floor(index / 26 ** digit) % 26))).join('')}${'q'.repeat(96)}`;
/** The logical short vector the real builder makes of a catalog entry with these fields and members. */
const shortOf = (structured: Partial<CoreSearchStructuredDocumentInput>): LexemeVector => {
  const document = Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: catalog.moduleId, resourceId: 'p-markers', resourceType: catalog.resourceType, tenantId },
    searchableText: [],
    structured: { codes: [], facets: [], fields: [], members: [], metrics: [], ...structured },
    title: 'Značky',
  });
  const lexicon = Option.getOrUndefined(Option.none<MorphologyLexicon>());
  return Result.match(buildStructuredIndexDocument({ binding, document, keyIds: new Map(), lexicon }), {
    onFailure: (): LexemeVector => new Map(),
    onSuccess: ({ short }) => short,
  });
};

/** A filler at every position, which ends the first window at 256 (the per-lexeme bound), and a phrase at `start`. */
const vectorWith = (start: number, length: number): LexemeVector => {
  const vector = new Map<string, LexemePosition[]>([
    ['t:f', Array.from({ length: 600 }, (_, index) => ({ position: index + 1, weight: 'C' as const }))],
  ]);
  Array.from({ length }, (_, index) => vector.set(`t:p${index}`, [{ position: start + index, weight: 'C' }]));
  return new Map([...vector].toSorted(([left], [right]) => compareCoreSearchText(left, right)));
};

/** A vector crowded by 600 positions of `t:f`, with `texts` at consecutive positions from `start`. */
const phraseVectorAt = (texts: readonly string[], start: number): LexemeVector => {
  const filler: readonly LexemePosition[] = Array.from({ length: 600 }, (_, position) => ({
    position: position + 1,
    weight: 'C',
  }));
  const positionsOf = (text: string): LexemePosition[] =>
    texts.flatMap((other, offset): LexemePosition[] =>
      other === text ? [{ position: start + offset, weight: 'A' }] : [],
    );
  return new Map(
    [['t:f', filler] as const, ...texts.map((text) => [text, positionsOf(text)] as const)].toSorted(([left], [right]) =>
      compareCoreSearchText(left, right),
    ),
  );
};

describe('member markers are weighted presence summaries', () => {
  it('a short vector over a vector of distinct member markers splits by bytes and joins back exactly', () => {
    // 1,000 members of ten distinct 100-letter words each: their markers alone exceed one vector.
    const members = Array.from({ length: 1000 }, (_slot, member) => ({
      facets: [],
      fields: [
        {
          role: member === 0 ? 'title' : SECONDARY,
          text: Array.from({ length: 10 }, (_, word) => longWord(member * 10 + word)).join(' '),
        },
        // The first word again on the last member, as body text: its marker keeps the best class, A.
        ...(member === 999 ? [{ role: BODY, text: `${longWord(0)} ${longWord(99_999)}` }] : []),
      ],
      key: `m-${member}`,
      metrics: [],
    }));
    // Real terms near a window edge: the first window ends on "alfa", the phrase "alfa beta" crosses it.
    const short = shortOf({ fields: [{ role: BODY, text: `${'beta '.repeat(256)}alfa beta` }], members });
    const markers = [...short.keys()].filter((text) => text.startsWith('u:'));
    expect(markers.length).toBe(10_001);
    const segments = Result.getOrElse(segmentCoreSearchVector(short), () => []);
    const markerGroups = segments.filter(({ vector }) => [...vector.keys()].every((text) => text.startsWith('u:')));
    expect(markerGroups.length).toBeGreaterThan(1);
    expect(segments.every(({ vector }) => segmentBytes(vector) <= STRUCTURED_MAX_VECTOR_BYTES)).toBe(true);
    expect(
      segments.every(({ vector }) =>
        [...vector.values()].every(
          (positions) =>
            positions.length <= 256 && positions.every(({ position }) => position <= STRUCTURED_SEGMENT_POSITIONS),
        ),
      ),
    ).toBe(true);
    expect(joinCoreSearchVectorSegments(segments)).toStrictEqual(short);
    const marker = (index: number, weights?: TsQueryLexemeNode['weights']): TsQueryNode =>
      weights === undefined ? lexeme(`u:${longWord(index)}`) : { ...lexeme(`u:${longWord(index)}`), weights };
    const queries: readonly TsQueryNode[] = [
      marker(0, 'A'),
      marker(99_999, 'A'),
      marker(99_999, 'ABC'),
      marker(9999, 'AB'),
      marker(15, 'A'),
      { items: [lexeme('t:alfa'), lexeme('t:beta')], kind: 'phrase' },
      { items: [lexeme('t:alfa'), lexeme('t:alfa')], kind: 'phrase' },
      { items: [marker(9999), { items: [lexeme('t:alfa'), lexeme('t:beta')], kind: 'phrase' }], kind: 'and' },
    ];
    const expected = [true, false, true, true, false, true, false, true];
    expect(queries.map((node) => evaluateCoreSearchSegmentedQuery(node, segments))).toStrictEqual(expected);
    expect(queries.map((node) => evaluateTsQuery(node, short))).toStrictEqual(expected);
  });

  it('a compiled span of at most the longest phrase holds in one window wherever it crosses an edge', () => {
    expect(STRUCTURED_SEGMENT_OVERLAP_POSITIONS).toBe(STRUCTURED_MAX_PHRASE_POSITIONS - 1);
    const phraseOf = (length: number): TsQueryNode => ({
      items: Array.from({ length }, (_, index) => lexeme(`t:p${index}`)),
      kind: 'phrase',
    });
    expect(
      [
        phraseOf(STRUCTURED_MAX_PHRASE_POSITIONS),
        { items: [lexeme('t:a'), phraseOf(3)], kind: 'or' } as const,
        { excluded: [lexeme('t:b')], item: lexeme('t:a'), kind: 'except' } as const,
        { kind: 'true' } as const,
      ].map(structuredPositionalSpan),
    ).toStrictEqual([STRUCTURED_MAX_PHRASE_POSITIONS, 3, 1, 0]);
    const answers = (start: number, length: number) => {
      const logical = vectorWith(start, length);
      const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
      return [evaluateCoreSearchSegmentedQuery(phraseOf(length), segments), evaluateTsQuery(phraseOf(length), logical)];
    };
    // Every start around the edge of the first window: the longest compiled span always holds.
    expect(
      Array.from({ length: 21 }, (_, index) => answers(120 + index, STRUCTURED_MAX_PHRASE_POSITIONS)),
    ).toStrictEqual(Array.from({ length: 21 }, () => [true, true]));
    // One position more is wider than the overlap: such a phrase must never be compiled.
    expect(answers(129, STRUCTURED_MAX_PHRASE_POSITIONS + 1)).toStrictEqual([false, true]);
  });

  it.effect('a really compiled query spans at most the longest phrase and holds across a window edge', () =>
    Effect.gen(function* compiledCrossing() {
      const words = ['alfa', 'beta', 'gama', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
      const query = `${words.join(' ')} kappa`;
      const lexical = {
        query,
        request: {
          ...lexicalOf(query).request,
          slots: [
            {
              alternatives: [
                { kind: 'phrase', text: words.join(' ') },
                { kind: 'token', text: 'omega' },
              ],
              id: 'slot-0',
            },
            { alternatives: [{ kind: 'token', text: 'kappa' }], id: 'slot-1' },
          ],
        } satisfies LexicalRequestInput,
      };
      const compiled = yield* compileStructuredQuery({
        lexicalScope: binding.lexicalScope,
        lexicon: Option.getOrUndefined(Option.none<MorphologyLexicon>()),
        profile,
        request: yield* Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema)(
          request({ lexical, order: relevance }),
        ),
        scope,
        scopeId: '7',
        typo: { mode: 'public', source: { lookup: () => Effect.succeed([]) } },
      });
      const nodes: readonly TsQueryNode[] = [
        ...compiled.leaves,
        ...(compiled.prefilter === undefined ? [] : [compiled.prefilter]),
        ...compiled.scoreQueries.flatMap((levels) => levels.flat()),
      ];
      const widest = Math.max(...nodes.map(structuredPositionalSpan));
      // The eight-token phrase is compiled as a phrase, and nothing compiled is wider than the overlap holds.
      expect([widest >= words.length, widest <= STRUCTURED_MAX_PHRASE_POSITIONS]).toStrictEqual([true, true]);
      const phrasesOf = (node: TsQueryNode): readonly TsQueryNode[] => {
        if (node.kind === 'phrase') {
          return [node];
        }
        return 'items' in node ? node.items.flatMap(phrasesOf) : [];
      };
      const firstLexeme = (node: TsQueryNode): string | undefined => {
        if (node.kind === 'lexeme') {
          return node.text;
        }
        if (node.kind === 'except') {
          return node.item.text;
        }
        return 'items' in node ? node.items.map(firstLexeme).find((text) => text !== undefined) : undefined;
      };
      const phrases = nodes.flatMap(phrasesOf);
      expect(phrases.length).toBeGreaterThan(0);
      // Every compiled phrase, laid out at every start around the edge of the first window.
      const answers = phrases.flatMap((phrase) =>
        Array.from({ length: 21 }, (_, index) => {
          const texts = 'items' in phrase ? phrase.items.map((item) => firstLexeme(item) ?? '') : [];
          const logical = phraseVectorAt(texts, 120 + index);
          const segments = Result.getOrElse(segmentCoreSearchVector(logical), () => []);
          return [evaluateCoreSearchSegmentedQuery(phrase, segments), evaluateTsQuery(phrase, logical)];
        }),
      );
      expect(answers).toStrictEqual(answers.map(() => [true, true]));
    }),
  );
});
