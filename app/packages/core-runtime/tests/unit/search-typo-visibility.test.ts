import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ListAccessConditionSchema } from '../../src/access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../src/access/decision/list-access.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AccessDeclarationSchema } from '../../src/authorization/access-declaration.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import {
  coreSearchStaffCallerDocument,
  CoreSearchStaffEntryColumnsSchema,
  coreSearchStaffHiddenFields,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
  coreSearchStaffVisibleDocuments,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffVisibility,
} from '../../src/search/foundation/contracts.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalPolicy, LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import { tokenizeLexicalText } from '../../src/search/lexical/text.ts';
import { CoreSearchProjectionDocumentSchema, CoreSearchProjectionUnavailable } from '../../src/search/projection.ts';
import type { CoreSearchStructuredBinding } from '../../src/search/projection.ts';
import { buildStructuredIndexDocument } from '../../src/search/structured/build.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  compareCoreSearchText,
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  CoreSearchStructuredPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import { evaluateStructuredPage } from '../../src/search/structured/evaluate.ts';
import { makeInMemoryCoreSearchStaffCorpus } from '../../src/search/structured/in-memory.ts';
import type { InMemoryCoreSearchStaffCorpus } from '../../src/search/structured/in-memory.ts';
import type {
  MorphologyLexicon,
  StructuredIndexDocument,
  TypoCandidate,
  TypoCandidateSource,
  TypoPublicCandidateSource,
  TypoStaffCandidateSource,
} from '../../src/search/structured/model.ts';
import { countTypoTerms, expandTypoTokens, typoIndexKeys } from '../../src/search/structured/typo.ts';

/*
 * A corpus with row visibility ranks typo terms on the caller-visible population only. The SQL
 * store's one visible lookup reads the whole corpus dictionary (terms of hidden entries included)
 * and joins it to the visible entries, counting each term over them; the in-memory staff corpus is
 * the oracle that never sees a hidden entry at all. Both must give the same corrections and the
 * same pages, whatever hidden entries exist.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const firstEntity = '30000000-0000-4000-8000-000000000001';
const secondEntity = '30000000-0000-4000-8000-000000000002';
const me = '40000000-0000-4000-8000-000000000008';
const colleague = '40000000-0000-4000-8000-000000000009';
/** The scope id the in-memory staff corpus salts its typo keys with. */
const STAFF_SCOPE_ID = '1';
const EPOCH = '1';
const TITLE = 'title';
const SECONDARY = 'secondary';
const BODY = 'body';
const OFFICE_QUERY = 'kancelarsky';
/** The profile has no analyzer: no read or build consults a lexicon. */
const NO_LEXICON = Option.getOrUndefined(Option.none<MorphologyLexicon>());
const SHORT_QUERY = 'kratky';

const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:core-search-typo-visibility-test',
    authMethod: 'session',
    principalId: me,
    tenantId,
  }),
  correlationId: 'core-search-typo-visibility-test',
};

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: TITLE, typo: true, weightClass: 'A' },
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
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusInput = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId,
};
const corpus = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput);

const unitOf = (module: string, resource: string): CoreSearchStaffUnitInput => ({
  moduleId: module,
  resourceType: `${module}.${resource}`,
  writerModuleKey: module,
});
const party = unitOf('party-registry', 'party');
const catalog = unitOf('catalog', 'product');
const projects = unitOf('projects', 'project');
const units = [party, catalog, projects] as const;
/** The registration of a unit: its name is the title, listed under the unit's own LIST read. */
const registrationOf = (unit: CoreSearchStaffUnitInput): CoreSearchStaffUnitRegistration => ({
  declaration: {
    dimensions: ['assigned', 'legal-entity'],
    exactLookup: false,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'required',
    searchable: true,
  },
  fields: { body: [], identifiers: [], secondary: [], title: 'name' },
  listRead: {
    accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
      key: `${unit.moduleId}.staff.list`,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'typo', level: 'basic' },
      risk: 'routine',
      selectors: [],
    }),
    accessFieldGroups: [],
    fieldGates: [{ field: 'name', gates: [] }],
    readKey: `${unit.moduleId}.staff.list`,
  },
  unit,
});

const condition = Schema.decodeSync(ListAccessConditionSchema);
const assignedToMe: ListAccessPredicate = {
  groups: [
    { clauses: [{ conditions: [condition({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } })] }] },
  ],
};
const grant = (
  unit: CoreSearchStaffUnitInput,
  predicate: ListAccessPredicate,
  hiddenWeightClasses: CoreSearchStaffAuthorizedUnit['hiddenWeightClasses'] = [],
): CoreSearchStaffAuthorizedUnit => ({
  hiddenTitle: false,
  hiddenWeightClasses,
  legalEntityIds: [firstEntity],
  predicate,
  registrationFingerprint: coreSearchStaffRegistrationFingerprint(registrationOf(unit), profileFingerprint),
  tenantWide: false,
  unit,
});
/** Party rows assigned to the caller; every Catalog row of the first legal entity, its B text hidden; no Projects. */
const authorization: CoreSearchStaffAuthorization = {
  units: [grant(party, assignedToMe), grant(catalog, { groups: [] }, ['B'])],
};
const visibility: CoreSearchStaffVisibility = {
  authorization,
  servingEpochs: new Map(units.map((unit) => [coreSearchStaffUnitKey(unit), EPOCH])),
};

interface EntrySpec {
  readonly assigned?: string;
  readonly legalEntityId?: string;
  /** Text of the secondary (B) role. */
  readonly secondary?: string;
  readonly title: string;
  readonly unit: CoreSearchStaffUnitInput;
}
interface Entry extends EntrySpec {
  readonly resourceId: string;
}
const entry = (resourceId: string, spec: EntrySpec): Entry => ({ ...spec, resourceId });
const copies = (count: number, prefix: string, spec: EntrySpec): readonly Entry[] =>
  Array.from({ length: count }, (_, index) => entry(`${prefix}-${index}`, spec));

const fieldsOf = ({ secondary, title }: EntrySpec) => [
  { role: TITLE, text: title },
  ...(secondary === undefined ? [] : [{ role: SECONDARY, text: secondary }]),
];
const listAccessOf = ({ assigned, resourceId }: Entry) =>
  assigned === undefined
    ? { recordKey: resourceId, teamIds: [] }
    : { assigned: { _tag: 'Principal', principalId: assigned } as const, recordKey: resourceId, teamIds: [] };
const columnsOf = (spec: Entry) => ({
  legalEntityId: spec.legalEntityId ?? firstEntity,
  listAccess: listAccessOf(spec),
  unit: spec.unit,
});

/** The owner write of an entry, for the in-memory staff corpus. */
const writeOf = (spec: Entry): CoreSearchStaffEntryWriteInput => ({
  columns: columnsOf(spec),
  kind: 'upsert',
  resourceId: spec.resourceId,
  structured: { codes: [], facets: [], fields: fieldsOf(spec), members: [], metrics: [] },
  title: spec.title,
  version: '1',
});

/** The stored row of an entry, as the SQL store holds it: the built document and its staff columns. */
const storedOf = (spec: Entry): StructuredIndexDocument => {
  const built = Result.getOrThrow(
    buildStructuredIndexDocument({
      binding,
      document: Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
        archived: false,
        facets: [],
        metadata: [],
        projectionVersion: '1',
        ref: {
          moduleId: spec.unit.moduleId,
          resourceId: spec.resourceId,
          resourceType: spec.unit.resourceType,
          tenantId,
        },
        searchableText: [],
        structured: { codes: [], facets: [], fields: fieldsOf(spec), members: [], metrics: [] },
        title: spec.title,
      }),
      keyIds: new Map(),
      lexicon: NO_LEXICON,
    }),
  );
  return {
    ...built,
    staff: Schema.decodeSync(CoreSearchStaffEntryColumnsSchema)({ ...columnsOf(spec), unitEpoch: EPOCH }),
  };
};
const storedRows = (entries: readonly Entry[]): readonly StructuredIndexDocument[] =>
  entries.map(storedOf).toSorted((left, right) => compareCoreSearchText(left.resourceId, right.resourceId));

/** A symmetric-delete lookup over a term-frequency dictionary, with the contract of the SQL lookup. */
const dictionaryLookup = (dictionary: ReadonlyMap<string, number>): TypoPublicCandidateSource['lookup'] => {
  const rows = [...dictionary].map(([term, documentFrequency]) => ({
    documentFrequency,
    keys: new Set(typoIndexKeys(STAFF_SCOPE_ID, term)),
    term,
  }));
  return (keys) =>
    Effect.succeed(
      rows
        .filter((row) => keys.some((key) => row.keys.has(key)))
        .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term })),
    );
};

/** Whether the caller sees the row and, as the caller sees it, the row carries the typo term. */
const carries = (row: StructuredIndexDocument, term: string): boolean => {
  const hidden = coreSearchStaffHiddenFields(row.staff, visibility);
  return hidden !== undefined && coreSearchStaffCallerDocument(row, hidden, profile).typoTerms.includes(term);
};
/** The caller-visible document frequency of each term, as a join of the terms to the stored rows. */
const joinVisible = (rows: readonly StructuredIndexDocument[], terms: readonly string[]): ReadonlyMap<string, number> =>
  new Map(terms.map((term) => [term, rows.filter((row) => carries(row, term)).length]));

/** What the store's visible lookup reads: every stored row, hidden ones included, and whether the store is up. */
interface StoreTransaction {
  readonly available: boolean;
  readonly rows: readonly StructuredIndexDocument[];
}
const storeUnavailable = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'typo lookup',
});

/** The caller-visible document frequency of each named term, only positive ones. */
const visibleCounts = (rows: readonly StructuredIndexDocument[], terms: readonly string[]): readonly TypoCandidate[] =>
  [...joinVisible(rows, terms)].flatMap(([term, documentFrequency]): readonly TypoCandidate[] =>
    documentFrequency > 0 ? [{ documentFrequency, term }] : [],
  );

/**
 * The SQL store's source, as two set-based statements: the discovery of the whole corpus
 * dictionary (hidden entries included) for the probe keys, without a frequency, and the count of
 * the named (verified) terms over the rows the caller sees; only positive counts. A class, so a
 * lookup that loses its receiver fails.
 */
class StoreTypoSource implements TypoStaffCandidateSource {
  /** The terms of every count run. */
  readonly counted: (readonly string[])[] = [];
  /** The probe keys of every discovery run. */
  readonly statements: (readonly bigint[])[] = [];
  readonly #transaction: StoreTransaction;
  constructor(transaction: StoreTransaction) {
    this.#transaction = transaction;
  }
  countVisible(terms: readonly string[]) {
    return Effect.suspend(() => {
      this.counted.push(terms);
      const { available, rows } = this.#transaction;
      return available ? Effect.succeed(visibleCounts(rows, terms)) : Effect.fail(storeUnavailable);
    });
  }
  lookupTerms(keys: readonly bigint[]) {
    return Effect.suspend(() => {
      this.statements.push(keys);
      const { available, rows } = this.#transaction;
      if (!available) {
        return Effect.fail(storeUnavailable);
      }
      const dictionary = countTypoTerms(rows.map(({ typoTerms }) => typoTerms));
      return dictionaryLookup(dictionary)(keys).pipe(Effect.map((candidates) => candidates.map(({ term }) => term)));
    });
  }
}
const storeOf = (rows: readonly StructuredIndexDocument[], available = true) =>
  new StoreTypoSource({ available, rows });
type StaffTypoSource = Extract<TypoCandidateSource, { readonly mode: 'staff' }>;
type PublicTypoSource = Extract<TypoCandidateSource, { readonly mode: 'public' }>;
const staffOf = (source: TypoStaffCandidateSource): StaffTypoSource => ({ mode: 'staff', source });
const storeSource = (rows: readonly StructuredIndexDocument[]): StaffTypoSource => staffOf(storeOf(rows));
/** The same dictionary ranked on its global frequencies: what the cut would be without the join. */
const globalSource = (rows: readonly StructuredIndexDocument[]): PublicTypoSource => ({
  mode: 'public',
  source: { lookup: dictionaryLookup(countTypoTerms(rows.map(({ typoTerms }) => typoTerms))) },
});
/** The oracle: a dictionary of the caller-visible population only, exactly as the in-memory staff corpus builds it. */
const oracleSource = (rows: readonly StructuredIndexDocument[]): StaffTypoSource => {
  const visible = countTypoTerms(
    coreSearchStaffVisibleDocuments(rows, visibility, profile).map(({ typoTerms }) => typoTerms),
  );
  return staffOf({
    countVisible: (terms) =>
      Effect.succeed(
        terms.flatMap((term): readonly TypoCandidate[] => {
          const documentFrequency = visible.get(term) ?? 0;
          return documentFrequency > 0 ? [{ documentFrequency, term }] : [];
        }),
      ),
    lookupTerms: (keys) =>
      dictionaryLookup(visible)(keys).pipe(Effect.map((candidates) => candidates.map(({ term }) => term))),
  });
};

/** Whether `Value` can be passed where `Seam` is expected. */
type Accepts<Seam, Value> = [Value] extends [Seam] ? true : false;

const policy = (exceptions: readonly string[] = [], prefix = false): LexicalPolicy => ({
  morphology: { kind: 'disabled' },
  prefix,
  synonyms: false,
  typo: { exceptions, kind: 'enabled', long: 2, medium: 1 },
});
const corrections = (source: TypoCandidateSource, query: string, typoPolicy: LexicalPolicy = policy()) =>
  expandTypoTokens({
    exceptions: new Set(typoPolicy.typo.kind === 'enabled' ? typoPolicy.typo.exceptions : []),
    policy: typoPolicy,
    scopeId: STAFF_SCOPE_ID,
    source,
    tokens: tokenizeLexicalText(query),
  });
const correctedTerms = (expansion: Effect.Success<ReturnType<typeof corrections>>) =>
  expansion.map(({ terms, token }) => [
    token,
    terms.map(({ documentFrequency, term }) => `${term}:${documentFrequency}`),
  ]);

const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
const lexicalOf = (query: string): NonNullable<CoreSearchStructuredPageRequestInput['lexical']> => {
  const [first = query, ...rest] = query.split(' ');
  return {
    query,
    request: {
      policy: policy(),
      rules: [],
      scope: lexicalScopeInput,
      slots: [slot(first, 0), ...rest.map((text, index) => slot(text, index + 1))],
    },
  };
};
/** A suggestion read: the first few hits by relevance, with the total. */
const suggestion = (query: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'staff-typo',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: lexicalOf(query),
  order: {
    adjustments: [],
    classWeights: { A: 1000, B: 400, C: 100, D: 10 },
    kind: 'relevance',
    priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
  },
  pageSize: 5,
  profileFingerprint,
  unit: corpusInput,
});

/** The SQL store's read: compiled against `source`, evaluated over every stored row under the caller's visibility. */
const storePage = (rows: readonly StructuredIndexDocument[], typo: TypoCandidateSource, query: string) => {
  const request = Schema.decodeSync(CoreSearchStructuredPageRequestSchema)(suggestion(query));
  return Effect.gen(function* readStorePage() {
    const compiled = yield* compileStructuredQuery({
      lexicalScope,
      lexicon: NO_LEXICON,
      profile,
      request,
      scope,
      scopeId: STAFF_SCOPE_ID,
      typo,
    });
    const page = Result.getOrThrow(
      evaluateStructuredPage(
        {
          activeRevision: '0',
          documents: rows,
          invalidationRevision: '0',
          profile,
          scopeId: STAFF_SCOPE_ID,
          typoTerms: new Map(),
          visibility,
        },
        compiled,
        request,
      ),
    );
    return { compiled, page };
  });
};

const openAndFlip = (store: InMemoryCoreSearchStaffCorpus, unit: CoreSearchStaffUnitInput) =>
  store
    .writer(unit.writerModuleKey)
    .changeEpoch({ kind: 'begin', unit }, scope)
    .pipe(
      Effect.flatMap(({ buildingEpoch }) =>
        store
          .writer(unit.writerModuleKey)
          .changeEpoch({ expectedEpoch: '0', kind: 'flip', nextEpoch: buildingEpoch ?? EPOCH, unit }, scope),
      ),
    );
const oracleCorpus = (entries: readonly Entry[]) =>
  Effect.gen(function* makeOracle() {
    const store = yield* makeInMemoryCoreSearchStaffCorpus({
      binding,
      corpus,
      units: units.map(registrationOf),
    });
    // Every unit serves the epoch its begin was given: tokens are opaque and never computed.
    yield* Effect.forEach(units, (unit) => openAndFlip(store, unit), { discard: true });
    yield* Effect.forEach(entries, (spec) => store.writer(spec.unit.writerModuleKey).write(writeOf(spec), scope), {
      discard: true,
    });
    return store;
  });
const oraclePage = (store: InMemoryCoreSearchStaffCorpus, query: string) =>
  store.queryPage(suggestion(query), authorization, scope);
const pageView = (page: CoreSearchStructuredPage) => ({
  hits: page.hits.map(({ document }) => `${document.ref.resourceId}:${document.title}`),
  total: page.total,
});

/* The office scenario: the only visible typo match is at distance 2. */
const visibleOffice = [entry('party-visible', { assigned: me, title: 'Kancelorsku Eva', unit: party })];
/** Six distance-1 matches of `kancelarsky`, each one hidden by another rule. */
const hiddenOffice = [
  // The row predicate denies it: assigned to a colleague.
  ...copies(8, 'party-colleague', { assigned: colleague, title: 'Kancelarsku', unit: party }),
  // Another legal entity.
  ...copies(8, 'catalog-other-entity', { legalEntityId: secondEntity, title: 'Kancelarske', unit: catalog }),
  // A registered unit outside the authorized unit set.
  ...copies(8, 'project', { title: 'Kancelarska', unit: projects }),
  // A visible row whose only typo match is in a weight class the caller's grants hide.
  ...copies(8, 'catalog-hidden-class', { secondary: 'kancelarskz', title: 'Stul', unit: catalog }),
  // Owners that do not exist for this caller: another legal entity again, two more terms.
  ...copies(8, 'catalog-other-i', { legalEntityId: secondEntity, title: 'Kancelarski', unit: catalog }),
  ...copies(8, 'catalog-other-v', { legalEntityId: secondEntity, title: 'Kancelarskv', unit: catalog }),
];

/* The ranking scenario: seven visible distance-1 neighbours compete for six places by visible frequency. */
const neighbours = ['kratka', 'kratke', 'kratki', 'kratko', 'kratku', 'kratkv', 'kratkz'];
const visibleShort = [
  ...neighbours.map((term) => entry(`catalog-${term}`, { title: term, unit: catalog })),
  entry('catalog-kratka-again', { title: 'kratka', unit: catalog }),
];
/** Hidden copies of the visible term that the visible counts rank last. */
const hiddenShort = copies(9, 'catalog-hidden-kratkz', { legalEntityId: secondEntity, title: 'kratkz', unit: catalog });

/* Seeded corpora: words over a small alphabet, so many terms are typo neighbours of each other. */
interface SeededCase {
  readonly entries: readonly Entry[];
  readonly exceptions: readonly string[];
  readonly prefix: boolean;
  readonly query: string;
}
const seededCases = (): readonly SeededCase[] => {
  let seed = 24_301;
  const next = (bound: number): number => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % bound;
  };
  const pick = <A>(values: readonly [A, ...A[]]): A => values[next(values.length)] ?? values[0];
  const alphabet = ['k', 'r', 'a', 't', 'y', 'o'] as const;
  const word = (): string => Array.from({ length: 5 + next(5) }, () => pick(alphabet)).join('');
  return Array.from({ length: 40 }, (_, round): SeededCase => {
    const vocabulary: readonly [string, ...string[]] = [word(), ...Array.from({ length: 11 }, word)];
    const entries = Array.from({ length: 30 }, (_unused, index) =>
      entry(`r${round}-e${index}`, {
        ...pick([{ assigned: me }, { assigned: colleague }, {}]),
        ...pick([{ secondary: pick(vocabulary) }, {}]),
        legalEntityId: pick([firstEntity, firstEntity, secondEntity]),
        title: `${pick(vocabulary)} ${pick(vocabulary)}`,
        unit: pick(units),
      }),
    );
    const query = `${word()} ${pick(vocabulary)}`;
    return { entries, exceptions: next(3) === 0 ? [pick(vocabulary)] : [], prefix: next(2) === 0, query };
  });
};
/** The store's corrections and its compiled program and page equal the oracle's. */
const seededCase = ({ entries, exceptions, prefix, query }: SeededCase) =>
  Effect.gen(function* seeded() {
    const rows = storedRows(entries);
    const typoPolicy = policy(exceptions, prefix);
    expect(yield* corrections(storeSource(rows), query, typoPolicy)).toStrictEqual(
      yield* corrections(oracleSource(rows), query, typoPolicy),
    );
    expect(yield* storePage(rows, storeSource(rows), query)).toStrictEqual(
      yield* storePage(rows, oracleSource(rows), query),
    );
  });

describe('typo terms of a corpus with row visibility', () => {
  it.effect('a hidden entry with a stronger typo match changes neither corrections nor suggestions', () =>
    Effect.gen(function* nonInference() {
      const open = storedRows(visibleOffice);
      const crowded = storedRows([...hiddenOffice, ...visibleOffice]);
      const visibleOnly = [[OFFICE_QUERY, ['kancelorsku:1']]];
      expect(correctedTerms(yield* corrections(storeSource(open), OFFICE_QUERY))).toStrictEqual(visibleOnly);
      expect(correctedTerms(yield* corrections(storeSource(crowded), OFFICE_QUERY))).toStrictEqual(visibleOnly);
      expect(correctedTerms(yield* corrections(oracleSource(crowded), OFFICE_QUERY))).toStrictEqual(visibleOnly);
      // Without the join the six hidden distance-1 terms take every place.
      expect(correctedTerms(yield* corrections(globalSource(crowded), OFFICE_QUERY))).toStrictEqual([
        [
          OFFICE_QUERY,
          ['kancelarska:8', 'kancelarske:8', 'kancelarski:8', 'kancelarsku:8', 'kancelarskv:8', 'kancelarskz:8'],
        ],
      ]);

      const expected = { hits: ['party-visible:Kancelorsku Eva'], total: 1 };
      const store = yield* storePage(crowded, storeSource(crowded), OFFICE_QUERY);
      const quiet = yield* storePage(open, storeSource(open), OFFICE_QUERY);
      expect([pageView(store.page), pageView(quiet.page)]).toStrictEqual([expected, expected]);
      // The compiled program is the oracle's: no hidden term is probed.
      expect(store.compiled).toStrictEqual((yield* storePage(crowded, oracleSource(crowded), OFFICE_QUERY)).compiled);
      expect(pageView((yield* storePage(crowded, globalSource(crowded), OFFICE_QUERY)).page)).toStrictEqual({
        hits: [],
        total: 0,
      });

      // The in-memory staff corpus answers the same page with and without the hidden entries.
      const oracle = yield* oraclePage(yield* oracleCorpus([...hiddenOffice, ...visibleOffice]), OFFICE_QUERY);
      const quietOracle = yield* oraclePage(yield* oracleCorpus(visibleOffice), OFFICE_QUERY);
      // The two corpora serve different epochs (every epoch token is unique), so their row ids and bases differ.
      expect([pageView(oracle), pageView(quietOracle)]).toStrictEqual([expected, expected]);
    }),
  );

  it.effect('cuts to K on visible counts after the join, with protected targets taking no place', () =>
    Effect.gen(function* visibleCut() {
      const open = storedRows(visibleShort);
      const crowded = storedRows([...hiddenShort, ...visibleShort]);
      const topSix = [[SHORT_QUERY, ['kratka:2', 'kratke:1', 'kratki:1', 'kratko:1', 'kratku:1', 'kratkv:1']]];
      const store = storeOf(crowded);
      const source = staffOf(store);
      expect(correctedTerms(yield* corrections(source, SHORT_QUERY))).toStrictEqual(topSix);
      expect(correctedTerms(yield* corrections(storeSource(open), SHORT_QUERY))).toStrictEqual(topSix);
      // One discovery of every probe key and one count of the verified terms, called on their
      // receiver; the hidden copies of kratkz do not count, so its visible frequency is 1 and the
      // cut is taken on visible counts.
      expect([store.statements, store.counted].map((calls) => calls.length)).toStrictEqual([1, 1]);
      expect(store.counted[0]).toContain('kratkz');
      expect(yield* store.countVisible(['kratkz'])).toStrictEqual([{ documentFrequency: 1, term: 'kratkz' }]);
      // Ranked on global frequencies, the hidden copies would move kratkz to the top and push kratkv out.
      expect(correctedTerms(yield* corrections(globalSource(crowded), SHORT_QUERY))).toStrictEqual([
        [SHORT_QUERY, ['kratkz:10', 'kratka:2', 'kratke:1', 'kratki:1', 'kratko:1', 'kratku:1']],
      ]);
      // A protected target never takes a place, however frequent; the freed place goes to the next visible term.
      const protectedTarget = policy(['kratka']);
      const protectedTerms = [[SHORT_QUERY, ['kratke:1', 'kratki:1', 'kratko:1', 'kratku:1', 'kratkv:1', 'kratkz:1']]];
      expect(correctedTerms(yield* corrections(source, SHORT_QUERY, protectedTarget))).toStrictEqual(protectedTerms);
      expect(correctedTerms(yield* corrections(oracleSource(crowded), SHORT_QUERY, protectedTarget))).toStrictEqual(
        protectedTerms,
      );
      // A protected original has no budget, so nothing is looked up or counted.
      const quiet = storeOf(crowded);
      expect(yield* corrections(staffOf(quiet), SHORT_QUERY, policy([SHORT_QUERY]))).toStrictEqual([]);
      expect(quiet.statements).toStrictEqual([]);
    }),
  );

  it.effect('looks up visible terms once whenever a token probes, whatever the corpus holds', () =>
    Effect.gen(function* oneLookup() {
      const hiddenOnly = storedRows(hiddenOffice);
      const empty = storeOf([]);
      const hidden = storeOf(hiddenOnly);
      const nothing = [{ terms: [], token: OFFICE_QUERY }];
      expect([
        yield* corrections(staffOf(empty), OFFICE_QUERY),
        yield* corrections(staffOf(hidden), OFFICE_QUERY),
      ]).toStrictEqual([nothing, nothing]);
      expect([empty.statements, hidden.statements].map((statements) => statements.length)).toStrictEqual([1, 1]);
      expect(hidden.statements).toStrictEqual(empty.statements);

      // An unavailable store fails the same way whether or not the dictionary holds hidden terms.
      const emptyDown = storeOf([], false);
      const hiddenDown = storeOf(hiddenOnly, false);
      const failures = [
        yield* Effect.flip(corrections(staffOf(emptyDown), OFFICE_QUERY)),
        yield* Effect.flip(corrections(staffOf(hiddenDown), OFFICE_QUERY)),
      ];
      expect(failures).toStrictEqual([storeUnavailable, storeUnavailable]);
      expect([emptyDown.statements, hiddenDown.statements].map((statements) => statements.length)).toStrictEqual([
        1, 1,
      ]);
      // A token that does not probe runs no statement at all.
      const short = storeOf(hiddenOnly);
      expect(yield* corrections(staffOf(short), 'Stul')).toStrictEqual([]);
      expect(short.statements).toStrictEqual([]);
    }),
  );

  it.effect(
    'takes only the staff branch, where six stronger hidden neighbours do not displace the visible winner',
    () =>
      Effect.gen(function* staffSeam() {
        // A lookup-only public dictionary is not a staff source, under either label.
        const publicBranch: Accepts<StaffTypoSource, PublicTypoSource> = false;
        const relabelled: Accepts<StaffTypoSource, { mode: 'staff'; source: TypoPublicCandidateSource }> = false;
        const visibleStore: Accepts<StaffTypoSource, { mode: 'staff'; source: StoreTypoSource }> = true;
        expect([publicBranch, relabelled, visibleStore]).toStrictEqual([false, false, true]);

        const crowded = storedRows([...hiddenOffice, ...visibleOffice]);
        const store = storeOf(crowded);
        const expansion = yield* corrections(staffOf(store), OFFICE_QUERY);
        expect(correctedTerms(expansion)).toStrictEqual([[OFFICE_QUERY, ['kancelorsku:1']]]);
        expect(expansion[0]?.terms[0]).toStrictEqual({ distance: 2, documentFrequency: 1, term: 'kancelorsku' });
        expect(store.statements).toHaveLength(1);
      }),
  );

  it.effect('equals the oracle on seeded corpora with arbitrary hidden entries', () =>
    Effect.forEach(seededCases(), seededCase, { discard: true }),
  );
});
