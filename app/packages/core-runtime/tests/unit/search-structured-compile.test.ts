import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { LexicalAnalyzerUnavailable } from '../../src/search/lexical/analyzer-unavailable.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import { LexicalInvalid } from '../../src/search/lexical/invalid.ts';
import { LexicalTooComplex } from '../../src/search/lexical/too-complex.ts';
import { LexicalUnsupported } from '../../src/search/lexical/unsupported.ts';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnitSchema,
  resolveCoreSearchStructuredProfile,
} from '../../src/search/projection.ts';
import { buildStructuredIndexDocument, structuredDocumentValueKeys } from '../../src/search/structured/build.ts';
import {
  compileStructuredQuery,
  finalizeStructuredPrefilter,
  structuredMarkerFilters,
} from '../../src/search/structured/compile.ts';
import {
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredOrderInput,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfile,
  CoreSearchStructuredProfileInput,
  LexicalTierMechanism,
} from '../../src/search/structured/contracts.ts';
import {
  STRUCTURED_MAX_FACET_MARKER_BYTES,
  STRUCTURED_MAX_LEAVES,
  STRUCTURED_MAX_PREFILTER_OPERANDS,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  structuredFacetUnitKey,
  structuredScopePrefix,
  structuredValueKey,
} from '../../src/search/structured/model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  MorphologyLexicon,
  StructuredIndexDocument,
  StructuredIndexMember,
  TsQueryNode,
  TypoCandidate,
  TypoCandidateSource,
} from '../../src/search/structured/model.ts';
import {
  countTsQueryOperands,
  evaluateTsQuery,
  renderTsQuery,
  TSQUERY_MAX_STORAGE_BYTES,
} from '../../src/search/structured/tsquery.ts';
import { typoIndexKeys } from '../../src/search/structured/typo.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const scopeId = '7';
const unit = {
  moduleId: 'test.catalog',
  projection: { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
  resourceType: 'test.catalog.product',
  tenantId,
};
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const otherLegalEntityId = '20000000-0000-4000-8000-000000000002';
const principal = (
  principalId: string,
  binding: Partial<typeof TrustedPrincipalContextSchema.Encoded> = {},
): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-structured-compile-test',
    authMethod: 'session',
    principalId,
    tenantId,
    ...binding,
  }),
  correlationId: 'core-search-structured-compile-test',
});
const scope = principal('40000000-0000-4000-8000-000000000008');

const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const identity = Schema.decodeSync(MorphologyIdentitySchema)(identityInput);
const plainProfileInput: CoreSearchStructuredProfileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price', 'rating'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'brand', typo: true, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
    { key: 'description', typo: false, weightClass: 'D' },
  ],
};
const plainProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(plainProfileInput);
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  ...plainProfileInput,
  analyzer: { identity: identityInput, kind: 'morphology' },
});

/** Attested folded forms. Lexeme 12 = stěna, 20 = televizor. */
const forms: ReadonlyMap<string, readonly number[]> = new Map([
  ['stena', [12]],
  ['stenu', [12]],
  ['televizor', [20]],
  ['televizoru', [20]],
]);
const lexicon: MorphologyLexicon = { identity, lookup: (folded) => forms.get(folded) ?? [] };

/** In-memory slice dictionary with the contract of the SQL lookup: every term sharing a key. */
const typoSource = (vocabulary: ReadonlyMap<string, number> = new Map()): TypoCandidateSource => {
  const rows = [...vocabulary].map(([term, documentFrequency]) => ({
    documentFrequency,
    keys: new Set(typoIndexKeys(scopeId, term)),
    term,
  }));
  return {
    mode: 'public',
    source: {
      lookup: (keys) =>
        Effect.succeed(
          rows
            .filter((row) => keys.some((key) => row.keys.has(key)))
            .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term })),
        ),
    },
  };
};

const lexicalScope = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
} as const;
const binding = Result.getOrThrow(
  resolveCoreSearchStructuredProfile(
    {
      structured: { lexicalScope: () => Schema.decodeSync(LexicalScopeSchema)(lexicalScope), profile: () => profile },
    },
    Schema.decodeSync(CoreSearchProjectionUnitSchema)(unit),
  ).pipe(
    Result.flatMap((resolved) =>
      resolved === undefined ? Result.fail('Missing fixture binding') : Result.succeed(resolved),
    ),
  ),
);
const corePriorities = ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'] as const;
const relevance: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: corePriorities,
};

type Slots = LexicalRequestInput['slots'];
type Slot = Slots[number];
const tokenSlot = (text: string, index: number): Slot => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
/** One mandatory token slot per whitespace-separated word. */
const wordSlots = (query: string): Slots => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return [tokenSlot(first, 0), ...rest.map((text, index) => tokenSlot(text, index + 1))];
};

interface LexicalOptions {
  readonly morphology?: boolean;
  readonly prefix?: boolean;
  readonly rules?: LexicalRequestInput['rules'];
  readonly scope?: LexicalRequestInput['scope'];
  readonly slots?: LexicalRequestInput['slots'];
  readonly typo?: boolean;
}
/** One mandatory token slot per whitespace-separated word of the query, unless slots are given. */
const lexicalOf = (query: string, options: LexicalOptions = {}) => ({
  query,
  request: {
    policy: {
      morphology: options.morphology === true ? { identity: identityInput, kind: 'enabled' } : { kind: 'disabled' },
      prefix: options.prefix ?? true,
      synonyms: options.rules !== undefined,
      typo: options.typo === true ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
    },
    rules: options.rules ?? [],
    scope: options.scope ?? lexicalScope,
    slots: options.slots ?? wordSlots(query),
  } satisfies LexicalRequestInput,
});

const requestOf = (overrides: Partial<CoreSearchStructuredPageRequestInput> = {}) =>
  Schema.decodeSync(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: false },
    order: relevance,
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
    ...overrides,
  });

interface CompileOptions {
  /** `null` = compile without a lexicon; absent = the fixture lexicon. */
  readonly lexicon?: MorphologyLexicon | null;
  readonly profile?: CoreSearchStructuredProfile;
  readonly scope?: OperationalScope;
  /** Lexical scope of the slice the request is compiled against; absent = store one, Czech. */
  readonly scopeId?: string;
  readonly slice?: LexicalRequestInput['scope'];
  readonly typo?: TypoCandidateSource;
}
const compile = (overrides: Partial<CoreSearchStructuredPageRequestInput> = {}, options: CompileOptions = {}) =>
  compileStructuredQuery({
    lexicalScope:
      options.slice === undefined ? binding.lexicalScope : Schema.decodeSync(LexicalScopeSchema)(options.slice),
    lexicon: options.lexicon === null ? undefined : (options.lexicon ?? lexicon),
    profile: options.profile ?? binding.profile,
    request: requestOf(overrides),
    scope: options.scope ?? scope,
    scopeId: options.scopeId ?? scopeId,
    typo: options.typo ?? typoSource(),
  });

const emptyStructured: CoreSearchStructuredDocumentInput = {
  codes: [],
  facets: [],
  fields: [],
  members: [],
  metrics: [],
};
/** Dictionary key ids of the fixture scope: one id per value key, shared by every fixture document. */
const keyIds = new Map<string, number>();
const allocatedKeyIds = (valueKeys: readonly string[]): ReadonlyMap<string, number> => {
  for (const valueKey of valueKeys) {
    keyIds.set(valueKey, keyIds.get(valueKey) ?? keyIds.size + 1);
  }
  return keyIds;
};
/** The index document both stores hold, built by the real builder with the fixture lexicon. */
const indexed = (structured: Partial<CoreSearchStructuredDocumentInput>): StructuredIndexDocument => {
  const document = Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: 'test.catalog', resourceId: 'product-1', resourceType: 'test.catalog.product', tenantId },
    searchableText: [],
    sourceRevision: 'rev-1',
    structured: { ...emptyStructured, ...structured },
    title: 'Product',
  });
  const valueKeys = document.structured === undefined ? [] : structuredDocumentValueKeys(document.structured);
  return Result.getOrThrow(
    buildStructuredIndexDocument({
      binding,
      document,
      keyIds: allocatedKeyIds(valueKeys),
      lexicon,
    }),
  );
};
const titled = (title: string): StructuredIndexDocument => indexed({ fields: [{ role: 'title', text: title }] });
const variant = (key: string, label: string): CoreSearchStructuredDocumentInput['members'][number] => ({
  facets: [],
  fields: [{ role: 'variant-label', text: label }],
  key,
  metrics: [],
});

const holds = (formula: LeafFormula, leaf: (index: number) => boolean): boolean => {
  if (formula.kind === 'leaf') {
    return leaf(formula.index);
  }
  if (formula.kind === 'and') {
    return formula.items.every((item) => holds(item, leaf));
  }
  return formula.kind === 'or' ? formula.items.some((item) => holds(item, leaf)) : formula.kind === 'true';
};
/** A path satisfies a leaf when the document text or that member's own text does (design §1.4). */
const pathHolds = (
  compiled: CompiledStructuredQuery,
  document: StructuredIndexDocument,
  member: StructuredIndexMember,
  formula: LeafFormula,
): boolean =>
  holds(formula, (index) => {
    const leaf = compiled.leaves[index];
    return (
      leaf !== undefined &&
      (evaluateTsQuery(leaf, document.full) || (member.lexemes !== null && evaluateTsQuery(leaf, member.lexemes)))
    );
  });
/** Best lexical tier of a document over its paths; null = no path satisfies any level. */
const bestTier = (compiled: CompiledStructuredQuery, document: StructuredIndexDocument): LexicalTierMechanism | null =>
  compiled.tierFormulas.find(({ formula }) =>
    document.members.some((member) => pathHolds(compiled, document, member, formula)),
  )?.mechanism ?? null;
const passesPrefilter = (compiled: CompiledStructuredQuery, document: StructuredIndexDocument): boolean =>
  compiled.prefilter !== undefined && evaluateTsQuery(compiled.prefilter, document.full);
const rendered = (compiled: CompiledStructuredQuery): readonly string[] =>
  compiled.leaves.map((leaf) => renderTsQuery(leaf));
const failure = <Value, Failure>(effect: Effect.Effect<Value, Failure>) => Effect.flip(effect);

it.effect('compiles a browse request to no lexical parts', () =>
  Effect.gen(function* browse() {
    const compiled = yield* compile({ order: { direction: 'desc', kind: 'name' } });
    expect(compiled.leaves).toEqual([]);
    expect(compiled.edges).toEqual([]);
    expect(compiled.tierFormulas).toEqual([]);
    expect(compiled.scoreQueries).toEqual([]);
    expect(compiled.prefilter).toBeUndefined();
    expect(compiled.queryKey).toBeNull();
    expect('codes' in compiled).toBe(false);
    expect(compiled.order).toEqual({ direction: 'desc', kind: 'name' });
  }),
);

it.effect('puts word prefix in the direct tier and finds codes while they are typed', () =>
  Effect.gen(function* direct() {
    const holder = titled('Držák na stěnu TR-001');
    const prefix = yield* compile({ lexical: lexicalOf('drz') });
    expect(rendered(prefix)).toEqual(["'t:drz' | 'x:drz' | 't:drz':* | 'x:drz':*"]);
    expect(prefix.edges).toEqual([{ end: 1, leaves: [0, 0, 0, 0], start: 0 }]);
    expect(prefix.tierFormulas.map(({ mechanism }) => mechanism)).toEqual(['direct', 'morphology', 'synonym', 'typo']);
    expect(prefix.tierFormulas[0]?.formula).toEqual({ index: 0, kind: 'leaf' });
    expect(bestTier(prefix, holder)).toBe('direct');

    const exact = yield* compile({ lexical: lexicalOf('drz', { prefix: false }) });
    expect(rendered(exact)).toEqual(["'t:drz' | 'x:drz'"]);
    expect(bestTier(exact, holder)).toBeNull();

    // A one code point token matches exactly only.
    expect(rendered(yield* compile({ lexical: lexicalOf('d') }))).toEqual(["'t:d' | 'x:d'"]);

    const code = yield* compile({ lexical: lexicalOf('tr-001') });
    expect(rendered(code)).toEqual(["'t:tr-001' | 'x:tr-001' | 'x:tr-001':*"]);
    expect(bestTier(code, holder)).toBe('direct');
    // A code, order number or identifier is found while it is typed, in any case: from its first letters ("kv", "KVX",
    // "KVX-" typed up to its connector), mixed ("Kvx20") and whole. A word prefix reaches the code it starts.
    const typed = yield* compile({ lexical: lexicalOf('kvx20') });
    expect(rendered(typed)).toEqual(["'t:kvx20' | 'x:kvx20' | 'x:kvx20':*"]);
    expect(rendered(yield* compile({ lexical: lexicalOf('KVX') }))).toEqual([
      "'t:kvx' | 'x:kvx' | 't:kvx':* | 'x:kvx':*",
    ]);
    const order = titled('Objednávka KVX2025-0001');
    const tiers: (LexicalTierMechanism | null)[] = [];
    for (const query of ['kv', 'KVX', 'KVX-', 'kvx2', 'Kvx20', 'kvx2025', 'KVX2025-00', 'kvx21', 'vx20']) {
      tiers.push(bestTier(yield* compile({ lexical: lexicalOf(query) }), order));
    }
    expect(tiers).toEqual(['direct', 'direct', 'direct', 'direct', 'direct', 'direct', 'direct', null, null]);
    expect(bestTier(yield* compile({ lexical: lexicalOf('tr') }), holder)).toBe('direct');
    expect(bestTier(yield* compile({ lexical: lexicalOf('tr-00') }), holder)).toBe('direct');
    // A connector is part of a code, as in exact code lookup: "KVX-20" starts "KVX-2025", never "KVX2025".
    const dashed = titled('Kabel KVX-2025');
    const separated: (LexicalTierMechanism | null)[] = [];
    for (const [query, document] of [
      ['KVX-20', dashed],
      ['KVX-20', order],
      ['kvx20', dashed],
    ] as const) {
      separated.push(bestTier(yield* compile({ lexical: lexicalOf(query) }), document));
    }
    expect(separated).toEqual(['direct', null, null]);
    // A number prefix starts numbers and codes; a Czech word prefix folds its diacritics and reaches the inflected word.
    expect(bestTier(yield* compile({ lexical: lexicalOf('20') }), titled('Faktura 2025'))).toBe('direct');
    expect(bestTier(yield* compile({ lexical: lexicalOf('25') }), titled('Faktura 2025'))).toBeNull();
    expect(bestTier(yield* compile({ lexical: lexicalOf('stě') }), holder)).toBe('direct');
    expect(bestTier(yield* compile({ lexical: lexicalOf('Drža') }), holder)).toBe('direct');
  }),
);

it.effect('admits attested inflection from the morphology level on, never below', () =>
  Effect.gen(function* morphology() {
    const compiled = yield* compile({ lexical: lexicalOf('stena', { morphology: true }) });
    expect(rendered(compiled)).toEqual([
      "'t:stena' | 'x:stena' | 't:stena':* | 'x:stena':*",
      "'t:stena' | 'x:stena' | 't:stena':* | 'x:stena':* | 'm:c'",
    ]);
    expect(compiled.edges[0]?.leaves).toEqual([0, 1, 1, 1]);
    expect(bestTier(compiled, titled('Stěna obývací'))).toBe('direct');
    expect(bestTier(compiled, titled('Držák na stěnu'))).toBe('morphology');
    // An unattested form is no morphology match; the word prefix still reaches it directly.
    expect(bestTier(compiled, titled('Stěnami vedený kabel'))).toBe('direct');
    expect(bestTier(compiled, titled('Nástěnný držák'))).toBeNull();

    // Without the policy the inflected title does not match at any level.
    const disabled = yield* compile({ lexical: lexicalOf('stena', { prefix: false }) });
    expect(bestTier(disabled, titled('Držák na stěnu'))).toBeNull();
  }),
);

it.effect('excludes direct occurrences from a morphology-first leaf but not the next tier', () =>
  Effect.gen(function* morphologyFirst() {
    const compiled = yield* compile({
      lexical: lexicalOf('stena', { morphology: true }),
      order: {
        ...relevance,
        priorities: ['exact_title', 'historical_code', 'morphology', 'direct', 'synonym', 'typo'],
      },
    });
    const excluded = [
      { kind: 'lexeme', prefix: false, text: 't:stena' },
      { kind: 'lexeme', prefix: false, text: 'x:stena' },
      { kind: 'lexeme', prefix: true, text: 't:stena' },
      { kind: 'lexeme', prefix: true, text: 'x:stena' },
    ] as const;
    const item = { kind: 'lexeme', prefix: false, text: 'm:c' } as const;
    expect(compiled.leaves).toEqual([
      { excluded, item, kind: 'except' },
      { items: [...excluded, item], kind: 'or' },
    ]);
    expect(compiled.edges[0]?.leaves).toEqual([0, 1, 1, 1]);
    expect(compiled.scoreQueries[0]?.[0]?.[0]).toMatchObject({
      items: [{ excluded, item: { ...item, weights: 'A' }, kind: 'except' }, expect.anything()],
      kind: 'or',
    });
  }),
);

const tvRule = {
  active: true,
  from: 'led tv',
  kind: 'directed',
  ref: 'rule-tv',
  revision: '3',
  scope: lexicalScope,
  to: ['televizor'],
} as const;

it.effect('compiles a multi-slot synonym edge into the slot programme', () =>
  Effect.gen(function* synonym() {
    const compiled = yield* compile({ lexical: lexicalOf('led tv', { morphology: true, rules: [tvRule] }) });
    expect(compiled.edges).toEqual([
      { end: 1, leaves: [0, 0, 0, 0], start: 0 },
      { end: 2, leaves: [1, 1, 1, 1], start: 1 },
      { end: 2, leaves: [null, null, 2, 2], start: 0, synonym: { ruleRef: 'rule-tv', ruleRevision: '3' } },
    ]);
    // The synonym target compares by equality or inflection: no word prefix, no typo.
    expect(rendered(compiled)[2]).toBe("'t:televizor' | 'x:televizor' | 'm:k'");
    const both = {
      items: [
        { index: 0, kind: 'leaf' },
        { index: 1, kind: 'leaf' },
      ],
      kind: 'and',
    };
    expect(compiled.tierFormulas[0]?.formula).toEqual(both);
    expect(compiled.tierFormulas[1]?.formula).toEqual(both);
    expect(compiled.tierFormulas[2]).toEqual({
      formula: { items: [both, { index: 2, kind: 'leaf' }], kind: 'or' },
      mechanism: 'synonym',
    });

    expect(bestTier(compiled, titled('LED TV Philips'))).toBe('direct');
    expect(bestTier(compiled, titled('Televizor Samsung'))).toBe('synonym');
    // One synonym edge compared by inflection keeps the synonym tier.
    expect(bestTier(compiled, titled('Sklad televizorů'))).toBe('synonym');
    expect(bestTier(compiled, titled('Televizory Samsung'))).toBeNull();
    // Half of the source phrase is not the rule.
    expect(bestTier(compiled, titled('LED žárovka'))).toBeNull();

    // The synonym edge covers both slots, so both slots score through it from its level on.
    const [first, second] = compiled.scoreQueries;
    expect(first?.[1]?.[0]).not.toEqual(first?.[2]?.[0]);
    const televizor = titled('Televizor Samsung');
    expect(evaluateTsQuery(first?.[2]?.[0] ?? { kind: 'false' }, televizor.short)).toBe(true);
    expect(evaluateTsQuery(second?.[2]?.[0] ?? { kind: 'false' }, televizor.short)).toBe(true);
    expect(evaluateTsQuery(first?.[1]?.[0] ?? { kind: 'true' }, televizor.short)).toBe(false);
  }),
);

it.effect('does not let a typo combination pose as a direct match', () =>
  Effect.gen(function* typo() {
    const vocabulary = new Map([
      ['telefon', 3],
      ['samsung', 5],
    ]);
    const compiled = yield* compile(
      { lexical: lexicalOf('telefno samsung', { prefix: false, typo: true }) },
      { typo: typoSource(vocabulary) },
    );
    expect(rendered(compiled)).toEqual([
      "'t:telefno' | 'x:telefno'",
      "'t:telefno' | 'x:telefno' | 't:telefon'",
      "'t:samsung' | 'x:samsung'",
    ]);
    expect(compiled.edges.map(({ leaves }) => leaves)).toEqual([
      [0, 0, 0, 1],
      [2, 2, 2, 2],
    ]);
    const phone = titled('Telefon Samsung');
    expect(bestTier(compiled, phone)).toBe('typo');
    const [directLevel] = compiled.tierFormulas;
    expect(directLevel !== undefined && pathHolds(compiled, phone, phone.members[0], directLevel.formula)).toBe(false);
    expect(bestTier(compiled, titled('Telefno Samsung'))).toBe('direct');

    // Without slice vocabulary there is no typo term and no match.
    const empty = yield* compile({ lexical: lexicalOf('telefno samsung', { prefix: false, typo: true }) });
    expect(bestTier(empty, phone)).toBeNull();
  }),
);

it.effect('orders the lexical levels by the tenant permutation', () =>
  Effect.gen(function* permutation() {
    const order: CoreSearchStructuredOrderInput = {
      ...relevance,
      priorities: ['typo', 'exact_title', 'synonym', 'historical_code', 'direct', 'morphology'],
    };
    const source = typoSource(new Map([['telefon', 3]]));
    const compiled = yield* compile(
      { lexical: lexicalOf('telefno', { prefix: false, typo: true }), order },
      { typo: source },
    );
    expect(compiled.tierFormulas.map(({ mechanism }) => mechanism)).toEqual([
      'typo',
      'synonym',
      'direct',
      'morphology',
    ]);
    // Level 0 admits typo terms only; equality joins at the level of `direct`.
    expect(rendered(compiled)).toEqual(["'t:telefon'", "'t:telefno' | 'x:telefno' | 't:telefon'"]);
    expect(compiled.edges[0]?.leaves).toEqual([0, 0, 1, 1]);
    expect(bestTier(compiled, titled('Telefon'))).toBe('typo');
    expect(bestTier(compiled, titled('Telefno'))).toBe('direct');

    // A token without typo terms cannot match below the level that admits equality.
    const exact = yield* compile({ lexical: lexicalOf('stena', { prefix: false }), order });
    expect(exact.edges[0]?.leaves).toEqual([null, null, 0, 0]);
    expect(exact.tierFormulas[0]?.formula).toEqual({ kind: 'false' });
    expect(bestTier(exact, titled('Stěna'))).toBe('direct');

    // A non-relevance order has no permutation: Core order.
    const byName = yield* compile({ lexical: lexicalOf('stena'), order: { kind: 'name' } });
    expect(byName.tierFormulas.map(({ mechanism }) => mechanism)).toEqual(['direct', 'morphology', 'synonym', 'typo']);
  }),
);

it.effect('keeps member paths coherent while the prefilter stays a necessary condition', () =>
  Effect.gen(function* coherence() {
    const shirt = indexed({
      fields: [{ role: 'title', text: 'Triko' }],
      members: [variant('red-m', 'červené M'), variant('blue-xl', 'modré XL')],
    });
    const mixed = yield* compile({ lexical: lexicalOf('triko cervene xl') });
    // Red belongs to one variant and XL to another: no single path has both.
    expect(bestTier(mixed, shirt)).toBeNull();
    expect(passesPrefilter(mixed, shirt)).toBe(true);

    const coherent = yield* compile({ lexical: lexicalOf('triko modre xl') });
    expect(bestTier(coherent, shirt)).toBe('direct');
    expect(passesPrefilter(coherent, shirt)).toBe(true);

    const absent = yield* compile({ lexical: lexicalOf('triko zelene') });
    expect(bestTier(absent, shirt)).toBeNull();
    expect(passesPrefilter(absent, shirt)).toBe(false);
  }),
);

it.effect('renders the prefilter with the scope prefix and member phrases as conjunctions', () =>
  Effect.gen(function* prefilter() {
    const single = yield* compile({ lexical: lexicalOf('drz') });
    expect(
      single.prefilter === undefined ? null : renderTsQuery(single.prefilter, structuredScopePrefix(scopeId)),
    ).toBe("'7|t:drz' | '7|x:drz' | '7|t:drz':* | '7|x:drz':* | '7|u:drz' | '7|y:drz' | '7|u:drz':* | '7|y:drz':*");

    const phrase = yield* compile({
      lexical: lexicalOf('na stenu', {
        prefix: false,
        slots: [{ alternatives: [{ kind: 'phrase', text: 'na stěnu' }], id: 'slot-0' }],
      }),
    });
    expect(rendered(phrase)).toEqual(["( 't:na' | 'x:na' ) <-> ( 't:stenu' | 'x:stenu' )"]);
    expect(phrase.prefilter === undefined ? null : renderTsQuery(phrase.prefilter)).toBe(
      "( 't:na' | 'x:na' ) <-> ( 't:stenu' | 'x:stenu' ) | ( 'u:na' | 'y:na' ) & ( 'u:stenu' | 'y:stenu' )",
    );
    // Member lexemes carry no positions in the full vector: the prefilter admits the reversed
    // member text, the leaf on the member's own vector does not.
    const reversed = indexed({ members: [variant('wall', 'stěnu na')] });
    expect(passesPrefilter(phrase, reversed)).toBe(true);
    expect(bestTier(phrase, reversed)).toBeNull();
    const ordered = indexed({ members: [variant('wall', 'držák na stěnu')] });
    expect(bestTier(phrase, ordered)).toBe('direct');
    // A phrase never crosses field values.
    const split = indexed({
      fields: [
        { role: 'title', text: 'Držák na' },
        { role: 'brand', text: 'stěnu' },
      ],
    });
    expect(bestTier(phrase, split)).toBeNull();
  }),
);

it.effect('builds score queries per slot, level and weight restriction for the short vector', () =>
  Effect.gen(function* scores() {
    const compiled = yield* compile({ lexical: lexicalOf('stena drzak modre levny', { prefix: false }) });
    const document = indexed({
      fields: [
        { role: 'title', text: 'Stěna' },
        { role: 'brand', text: 'Držák' },
        { role: 'description', text: 'levný' },
      ],
      members: [variant('blue', 'modré')],
    });
    expect(bestTier(compiled, document)).toBe('direct');
    const classes = compiled.scoreQueries.map((levels) =>
      (levels[0] ?? []).map((query) => evaluateTsQuery(query, document.short)),
    );
    expect(classes).toEqual([
      [true, true, true],
      [false, true, true],
      // A member-level class C lexeme scores through its member-distinct form.
      [false, false, true],
      // Class D is not in the short vector: no restriction matches.
      [false, false, false],
    ]);
    expect(compiled.scoreQueries.map((levels) => levels.length)).toEqual([4, 4, 4, 4]);
    const [title] = compiled.scoreQueries;
    expect((title?.[0] ?? []).map((query) => renderTsQuery(query))).toEqual([
      "'t:stena':A | 'x:stena':A | 'u:stena':A | 'y:stena':A",
      "'t:stena':AB | 'x:stena':AB | 'u:stena':AB | 'y:stena':AB",
      "'t:stena':ABC | 'x:stena':ABC | 'u:stena':ABC | 'y:stena':ABC",
    ]);
  }),
);

const SLOT_COUNT = 32;
const ALPHABET = 26;
const letters = Array.from({ length: SLOT_COUNT }, (_, index) => String.fromCodePoint(97 + (index % ALPHABET)));
/** Slot `slot` with `alternatives` distinct letter-only tokens that no other slot shares. */
const wideSlot = (slot: number, alternatives: number): Slot => {
  const alternative = (index: number): Slot['alternatives'][number] => ({
    kind: 'token',
    text: `${letters[slot] ?? ''}${letters[index] ?? ''}${'q'.repeat(slot + 1)}`,
  });
  return {
    alternatives: [alternative(0), ...Array.from({ length: alternatives - 1 }, (_, index) => alternative(index + 1))],
    id: `slot-${slot}`,
  };
};
const wideSlots = (alternatives: number): Slots => [
  wideSlot(0, alternatives),
  ...Array.from({ length: letters.length - 1 }, (_, index) => wideSlot(index + 1, alternatives)),
];

/** Every token has `lexemes` attested lexemes. */
const crowded = (lexemes: number): MorphologyLexicon => ({
  identity,
  lookup: () => Array.from({ length: lexemes }, (_, index) => index),
});

it.effect('fails with LexicalTooComplex over the leaf and prefilter caps', () =>
  Effect.gen(function* caps() {
    // 32 slots of 8 distinct alternatives are 256 distinct leaves.
    const leaves = yield* failure(compile({ lexical: lexicalOf('x', { slots: wideSlots(8) }) }));
    expect(Schema.is(LexicalTooComplex)(leaves) && leaves.code).toBe('expansions');

    // 64 direct and 64 morphology leaves fit; with 32 attested lexemes per token the prefilter of
    // 64 * (4 + 32) * 2 operands does not.
    const operands = yield* failure(
      compile({ lexical: lexicalOf('x', { morphology: true, slots: wideSlots(2) }) }, { lexicon: crowded(32) }),
    );
    expect(Schema.is(LexicalTooComplex)(operands) && operands.code).toBe('work');

    // Exactly the leaf cap compiles: each leaf is four document operands (two equal, two prefix) and four member ones.
    const fitting = yield* compile({ lexical: lexicalOf('x', { slots: wideSlots(4) }) });
    expect(fitting.leaves).toHaveLength(STRUCTURED_MAX_LEAVES);
    expect(countTsQueryOperands(fitting.prefilter ?? { kind: 'false' })).toBe(STRUCTURED_MAX_LEAVES * 8);
    expect(STRUCTURED_MAX_LEAVES * 8).toBeLessThanOrEqual(STRUCTURED_MAX_PREFILTER_OPERANDS);

    // prepareLexicalQuery owns slot validation; its failures pass through.
    const duplicate = yield* failure(
      compile({
        lexical: lexicalOf('x', {
          slots: [
            { alternatives: [{ kind: 'token', text: 'a' }], id: 'same' },
            { alternatives: [{ kind: 'token', text: 'b' }], id: 'same' },
          ],
        }),
      }),
    );
    expect(Schema.is(LexicalInvalid)(duplicate) && duplicate.code).toBe('slots');
  }),
);

it.effect('resolves filters, counts and order to dictionary keys and canonical decimals', () =>
  Effect.gen(function* resolve() {
    const compiled = yield* compile({
      codes: { compatibility: 'strict', prefix: false, probes: ['TR-001', '0012'] },
      counts: [
        { facet: 'color', kind: 'terms', limit: 10, values: ['red'] },
        { facet: 'size', kind: 'terms', limit: 5 },
        { buckets: ['60', '70.0'], facet: 'length', kind: 'range', unit: 'cm' },
        { facet: 'length', kind: 'range', unit: 'mm' },
        { kind: 'metric-range', members: 'matching', metric: 'rating' },
        { buckets: ['100.00'], kind: 'metric-range', members: 'all', metric: 'price' },
      ],
      filters: [
        { facet: 'color', kind: 'terms', values: ['red', 'blue'] },
        { facet: 'length', kind: 'range', min: { inclusive: true, value: '10.50' }, unit: 'cm' },
        { kind: 'metric-range', max: { inclusive: false, value: '299.00' }, members: 'all', metric: 'price' },
      ],
      order: { direction: 'asc', kind: 'metric', members: 'all', metric: 'price' },
    });
    expect(compiled.codes).toEqual({ compatibility: 'strict', prefixes: [], probes: ['TR-001', '0012'] });
    // With prefix lookup each probe of two or more code points is one folded range; one character is exact only.
    const prefixed = yield* compile({
      codes: { compatibility: 'broad', prefix: true, probes: ['KVX20', 'x', 'kvx20'] },
    });
    expect(prefixed.codes?.prefixes).toEqual([{ from: 'kvx20', to: 'kvx21' }]);
    expect(compiled.filters).toEqual([
      {
        facet: 'color',
        kind: 'terms',
        valueKeys: [structuredValueKey('color', 'red'), structuredValueKey('color', 'blue')],
      },
      {
        facet: 'length',
        facetUnit: structuredFacetUnitKey('length', 'cm'),
        kind: 'range',
        min: { inclusive: true, value: '10.5' },
        unit: 'cm',
      },
      {
        kind: 'metric-range',
        max: { inclusive: false, value: '299' },
        members: 'all',
        metric: 'price',
        metricIndex: 0,
      },
    ]);
    expect(compiled.counts).toEqual([
      { facet: 'color', filterIndex: 0, kind: 'terms', limit: 10, valueKeys: [structuredValueKey('color', 'red')] },
      { facet: 'size', filterIndex: null, kind: 'terms', limit: 5 },
      {
        buckets: ['60', '70'],
        facet: 'length',
        facetUnit: structuredFacetUnitKey('length', 'cm'),
        filterIndex: 1,
        kind: 'range',
        unit: 'cm',
      },
      // Another unit of the same facet is another target for uniqueness, but the count still lifts
      // the range filter of its facet in whatever unit it was asked in; units are never converted.
      {
        facet: 'length',
        facetUnit: structuredFacetUnitKey('length', 'mm'),
        filterIndex: 1,
        kind: 'range',
        unit: 'mm',
      },
      { filterIndex: null, kind: 'metric-range', members: 'matching', metric: 'rating', metricIndex: 1 },
      { buckets: ['100'], filterIndex: 2, kind: 'metric-range', members: 'all', metric: 'price', metricIndex: 0 },
    ]);
    expect(compiled.order).toEqual({
      direction: 'asc',
      kind: 'metric',
      members: 'all',
      metric: 'price',
      metricIndex: 0,
    });

    const ranked = yield* compile({
      lexical: lexicalOf('stena'),
      order: {
        ...relevance,
        adjustments: [
          { amount: 500, kind: 'boost', selector: { facet: 'brand', kind: 'term', value: 'acme' } },
          { amount: 20, kind: 'bury', selector: { kind: 'resources', resourceIds: ['product-9'] } },
          { kind: 'pin', order: 0, resourceId: 'product-1' },
        ],
      },
    });
    expect(ranked.order).toEqual({
      adjustments: [
        { amount: 500, kind: 'boost', selector: { kind: 'term', valueKey: structuredValueKey('brand', 'acme') } },
        { amount: 20, kind: 'bury', selector: { kind: 'resources', resourceIds: ['product-9'] } },
        { kind: 'pin', order: 0, resourceId: 'product-1' },
      ],
      classWeights: { A: 1000, B: 300, C: 100, D: 10 },
      kind: 'relevance',
      priorities: corePriorities,
    });

    const undeclared = yield* failure(
      compile({ order: { direction: 'asc', kind: 'metric', members: 'all', metric: 'stock' } }),
    );
    expect(Schema.is(CoreSearchProjectionInvalid)(undeclared)).toBe(true);
  }),
);

it.effect('lifts the range filter of its facet for a range count in any unit', () =>
  Effect.gen(function* lift() {
    const compiled = yield* compile({
      counts: [{ buckets: ['60', '70'], facet: 'length', kind: 'range', unit: 'mm' }],
      filters: [{ facet: 'length', kind: 'range', min: { inclusive: true, value: '10.50' }, unit: 'cm' }],
      order: { kind: 'name' },
    });
    expect(compiled.filters).toEqual([
      {
        facet: 'length',
        facetUnit: structuredFacetUnitKey('length', 'cm'),
        kind: 'range',
        min: { inclusive: true, value: '10.5' },
        unit: 'cm',
      },
    ]);
    // The count in mm lifts the cm range filter of the same facet; units are never converted.
    expect(compiled.counts).toEqual([
      {
        buckets: ['60', '70'],
        facet: 'length',
        facetUnit: structuredFacetUnitKey('length', 'mm'),
        filterIndex: 0,
        kind: 'range',
        unit: 'mm',
      },
    ]);
  }),
);

it.effect('fingerprints what decides the sequence and nothing else', () =>
  Effect.gen(function* fingerprint() {
    const price = (value: string): Partial<CoreSearchStructuredPageRequestInput> => ({
      filters: [{ kind: 'metric-range', max: { inclusive: true, value }, members: 'matching', metric: 'price' }],
      lexical: lexicalOf('stena'),
    });
    const base = yield* compile(price('299'));
    expect(base.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    const same = yield* Effect.all([
      compile(price('299.00')),
      compile({ ...price('299'), pageSize: 50 }),
      compile({ ...price('299'), include: { matchedMembers: 5, total: true } }),
    ]);
    expect(same.map((compiled) => compiled.fingerprint)).toEqual([
      base.fingerprint,
      base.fingerprint,
      base.fingerprint,
    ]);
    const different = yield* Effect.all([
      compile(price('300')),
      compile({ ...price('299'), binding: 'configuration-2' }),
      compile({ ...price('299'), lexical: lexicalOf('stenu') }),
      compile({ ...price('299'), lexical: lexicalOf('stena', { prefix: false }) }),
      compile({ ...price('299'), codes: { compatibility: 'broad', prefix: false, probes: ['0012'] } }),
      compile({ ...price('299'), order: { ...relevance, classWeights: { A: 900, B: 300, C: 100, D: 10 } } }),
      compile({ ...price('299'), unit: { ...unit, projection: { ...unit.projection, sliceKey: 'store-two/cs' } } }),
      compile(price('299'), { scope: principal('40000000-0000-4000-8000-000000000007') }),
      compile(price('299'), { lexicon: null, profile: plainProfile }),
    ]);
    const fingerprints = new Set([base.fingerprint, ...different.map((compiled) => compiled.fingerprint)]);
    expect(fingerprints.size).toBe(different.length + 1);
  }),
);

it.effect('keeps the folded raw query for the exact-title tier', () =>
  Effect.gen(function* queryKey() {
    const compiled = yield* compile({ lexical: lexicalOf('Držák  NA stěnu') });
    expect(compiled.queryKey).toBe('drzak na stenu');
  }),
);

it.effect('fails instead of matching without the morphology the policy asks for', () =>
  Effect.gen(function* analyzer() {
    const request = { lexical: lexicalOf('stena', { morphology: true }) };
    const unindexed = yield* failure(compile(request, { profile: plainProfile }));
    expect(Schema.is(LexicalAnalyzerUnavailable)(unindexed) && unindexed.code).toBe('identity');
    const missing = yield* failure(compile(request, { lexicon: null }));
    expect(Schema.is(LexicalAnalyzerUnavailable)(missing) && missing.code).toBe('missing-dictionary');
    const foreign: MorphologyLexicon = { identity: { ...identity, dictionaryVersion: 'other' }, lookup: () => [] };
    const stale = yield* failure(compile(request, { lexicon: foreign }));
    expect(Schema.is(LexicalAnalyzerUnavailable)(stale) && stale.code).toBe('identity');

    const english = lexicalOf('wall', { morphology: true });
    const unsupported = yield* failure(
      compile({
        lexical: { ...english, request: { ...english.request, scope: { ...lexicalScope, actualLanguage: 'en' } } },
      }),
    );
    expect(Schema.is(LexicalUnsupported)(unsupported) && unsupported.code).toBe('morphology-language');

    const down: TypoCandidateSource = {
      mode: 'public',
      source: {
        lookup: () =>
          Effect.fail(
            new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason: 'typo lookup' }),
          ),
      },
    };
    const unavailable = yield* failure(compile({ lexical: lexicalOf('telefno', { typo: true }) }, { typo: down }));
    expect(Schema.is(CoreSearchProjectionUnavailable)(unavailable)).toBe(true);
  }),
);

const invalidRequest = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  effect.pipe(
    failure,
    Effect.map((failed) => Schema.is(LexicalInvalid)(failed) && failed.code),
  );

const englishProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({ ...plainProfileInput, language: 'en' });
const ruleIn = (ruleScope: LexicalRequestInput['scope']) => ({ ...tvRule, scope: ruleScope });
/** A request whose synonym rule and lexical scope agree with each other. */
const scoped = (lexical: LexicalRequestInput['scope']) => ({
  lexical: lexicalOf('led tv', { rules: [ruleIn(lexical)], scope: lexical }),
});
const ontosTenantWide = {
  actualLanguage: 'cs',
  consumer: 'ontos-search',
  consumerScope: 'products',
  tenantId,
} as const;
const ontos = (entity: string) => ({ ...ontosTenantWide, legalEntityId: entity });

/** A typo source that records whether the slice dictionary was read. */
const watchedTypoSource = () => {
  const state = { probed: false };
  const source: TypoCandidateSource = {
    mode: 'public',
    source: {
      lookup: () =>
        Effect.sync(() => {
          state.probed = true;
          return [];
        }),
    },
  };
  return { source, state };
};

it.effect('refuses a lexical request of another scope than the slice', () =>
  Effect.gen(function* foreignScope() {
    // The rule and the request agree with each other, not with the Czech slice.
    const english = { ...lexicalScope, actualLanguage: 'en' } as const;
    expect(yield* invalidRequest(compile(scoped(english)))).toBe('request');
    const englishSlice = { lexicon: null, profile: englishProfile, slice: english };
    const admitted = yield* compile(scoped(english), englishSlice);
    expect(admitted.edges.at(-1)?.synonym).toEqual({ ruleRef: 'rule-tv', ruleRevision: '3' });
    expect(yield* invalidRequest(compile(scoped(lexicalScope), englishSlice))).toBe('request');
    // A slice scope in another language than the profile indexes is no slice of this profile.
    expect(yield* invalidRequest(compile(scoped(lexicalScope), { lexicon: null, profile: englishProfile }))).toBe(
      'request',
    );

    // The rule and the request both name tenant B; the slice, the unit and the principal name tenant A.
    const foreignTenant = { ...lexicalScope, tenantId: otherTenantId };
    expect(yield* invalidRequest(compile(scoped(foreignTenant)))).toBe('request');
    // Not even when the caller claims a tenant B slice for the tenant A unit and principal.
    expect(yield* invalidRequest(compile(scoped(foreignTenant), { slice: foreignTenant }))).toBe('request');
    // The typo source of the slice is never probed for a foreign request.
    const tenantWatch = watchedTypoSource();
    const typoRequest = { lexical: lexicalOf('telefno', { scope: foreignTenant, typo: true }) };
    expect(yield* invalidRequest(compile(typoRequest, { typo: tenantWatch.source }))).toBe('request');
    expect(tenantWatch.state.probed).toBe(false);
    // A unit of another tenant than the slice and the operational scope.
    expect(
      yield* invalidRequest(compile({ ...scoped(lexicalScope), unit: { ...unit, tenantId: otherTenantId } })),
    ).toBe('request');

    // A storefront-bound operational scope admits the lexical material of that storefront only.
    const storefront = (trustedStorefrontId: string) =>
      principal('40000000-0000-4000-8000-000000000008', { legalEntityId, trustedStorefrontId });
    expect(yield* invalidRequest(compile(scoped(lexicalScope), { scope: storefront('store-two') }))).toBe('request');
    const own = yield* compile(scoped(lexicalScope), { scope: storefront('store-one') });
    expect(own.edges).toHaveLength(3);

    // OntOS search material of one legal entity is not used under another, or without one.
    const entityScope = principal('40000000-0000-4000-8000-000000000008', { legalEntityId });
    const otherEntity = ontos(otherLegalEntityId);
    const ownEntity = ontos(legalEntityId);
    expect(yield* invalidRequest(compile(scoped(otherEntity), { scope: entityScope, slice: otherEntity }))).toBe(
      'request',
    );
    expect(yield* invalidRequest(compile(scoped(ownEntity), { slice: ownEntity }))).toBe('request');
    expect((yield* compile(scoped(ownEntity), { scope: entityScope, slice: ownEntity })).edges).toHaveLength(3);
    // Tenant-wide material fits any legal entity of the tenant, on a tenant-wide slice only.
    expect(
      (yield* compile(scoped(ontosTenantWide), { scope: entityScope, slice: ontosTenantWide })).edges,
    ).toHaveLength(3);
    expect(yield* invalidRequest(compile(scoped(ontosTenantWide), { scope: entityScope, slice: ownEntity }))).toBe(
      'request',
    );
    // Another consumer scope of the same legal entity is another slice.
    const orders = { ...ownEntity, consumerScope: 'orders' };
    expect(yield* invalidRequest(compile(scoped(orders), { scope: entityScope, slice: ownEntity }))).toBe('request');
  }),
);

it.effect('does not apply the rules of one storefront to the slice of another', () =>
  Effect.gen(function* foreignStorefront() {
    // A tenant session without a trusted storefront: the principal alone excludes no storefront.
    expect(scope.trustedStorefrontId).toBeUndefined();
    const storeTwo = { ...lexicalScope, storefrontId: 'store-two' } as const;
    const watch = watchedTypoSource();
    // The request and its rule agree on store two, so preparation admits the rule; the slice is store one.
    const request = {
      lexical: lexicalOf('telefno led tv', { rules: [ruleIn(storeTwo)], scope: storeTwo, typo: true }),
    };
    expect(yield* invalidRequest(compile(request, { typo: watch.source }))).toBe('request');
    expect(watch.state.probed).toBe(false);

    // The same request on the store two slice compiles, with its rule edge.
    const own = yield* compile(request, { slice: storeTwo, typo: watch.source });
    expect(own.edges.at(-1)?.synonym).toEqual({ ruleRef: 'rule-tv', ruleRevision: '3' });
    expect(watch.state.probed).toBe(true);
  }),
);

const colored = (color: string): StructuredIndexDocument =>
  indexed({
    facets: [{ facet: 'color', values: [{ kind: 'term', value: color }] }],
    fields: [{ role: 'title', text: 'Triko' }],
  });

const admits = (query: Parameters<typeof evaluateTsQuery>[0] | undefined, document: StructuredIndexDocument) =>
  query !== undefined && evaluateTsQuery(query, document.full);

it.effect('keeps the marker of a selected facet off the candidates a prospective count needs', () =>
  Effect.gen(function* candidates() {
    const red = colored('red');
    const blue = colored('blue');
    const selected = { facet: 'color', kind: 'terms', values: ['red'] } as const;
    const plan = (overrides: Partial<CoreSearchStructuredPageRequestInput>) =>
      Effect.map(compile({ lexical: lexicalOf('triko', { prefix: false }), ...overrides }), (compiled) => ({
        compiled,
        query: Result.getOrThrow(finalizeStructuredPrefilter({ compiled, keyIds })),
      }));
    const redId = keyIds.get(structuredValueKey('color', 'red')) ?? 0;

    // Red selected and nothing counted: only a document that carries red can be a hit.
    const filtered = yield* plan({ filters: [selected] });
    expect(structuredMarkerFilters(filtered.compiled)).toEqual([0]);
    expect(filtered.query === undefined ? null : renderTsQuery(filtered.query, structuredScopePrefix(scopeId))).toBe(
      `( '7|t:triko' | '7|x:triko' | '7|u:triko' | '7|y:triko' ) & '7|f:${redId.toString(36)}'`,
    );
    expect([admits(filtered.query, red), admits(filtered.query, blue)]).toEqual([true, false]);

    // Counting the selected facet asks how many hits adding blue would give: the blue shirt
    // must stay a candidate, so the marker restriction of that facet is left out.
    const counted = yield* plan({ counts: [{ facet: 'color', kind: 'terms', limit: 10 }], filters: [selected] });
    expect(structuredMarkerFilters(counted.compiled)).toEqual([]);
    expect(counted.query).toBe(counted.compiled.prefilter);
    expect([admits(counted.query, red), admits(counted.query, blue)]).toEqual([true, true]);

    // A count of another facet does not relax the colour filter.
    const other = yield* plan({ counts: [{ facet: 'size', kind: 'terms', limit: 10 }], filters: [selected] });
    expect(structuredMarkerFilters(other.compiled)).toEqual([0]);
    expect([admits(other.query, red), admits(other.query, blue)]).toEqual([true, false]);

    // Values inside one filter are alternatives; a value the scope never allocated has no marker.
    const either = yield* plan({ filters: [{ ...selected, values: ['red', 'blue', 'green'] }] });
    expect([admits(either.query, red), admits(either.query, blue)]).toEqual([true, true]);
    const unknown = yield* plan({ filters: [{ ...selected, values: ['green'] }] });
    expect(unknown.query).toEqual({ kind: 'false' });

    // A filtered browse has no text prefilter, yet its candidates are only the documents carrying
    // a selected value; a browse with nothing mandatory reads the whole scope.
    const browse = yield* compile({ filters: [selected], order: { kind: 'name' } });
    const browsed = Result.getOrThrow(finalizeStructuredPrefilter({ compiled: browse, keyIds }));
    expect(browsed === undefined ? null : renderTsQuery(browsed, structuredScopePrefix(scopeId))).toBe(
      `'7|f:${redId.toString(36)}'`,
    );
    expect([admits(browsed, red), admits(browsed, blue)]).toEqual([true, false]);
    const counting = yield* compile({
      counts: [{ facet: 'color', kind: 'terms', limit: 10 }],
      filters: [selected],
      order: { kind: 'name' },
    });
    expect(Result.getOrThrow(finalizeStructuredPrefilter({ compiled: counting, keyIds }))).toBeUndefined();
  }),
);

const values = (count: number): [string, ...string[]] => [
  'value-0',
  ...Array.from({ length: count - 1 }, (_, index) => `value-${index + 1}`),
];

const filterOf = (count: number) => ({ facet: 'color', kind: 'terms', values: values(count) }) as const;
/** Dictionary key ids of a scope that knows the first `count` colour values. */
const knownValues = (count: number) =>
  new Map(values(count).map((value, index) => [structuredValueKey('color', value), index]));

const operandsOf = (compiled: CompiledStructuredQuery, known: ReadonlyMap<string, number>) =>
  Result.map(finalizeStructuredPrefilter({ compiled, keyIds: known }), (query) =>
    countTsQueryOperands(query ?? { kind: 'false' }),
  );

it.effect('counts the facet markers the scope really has against the operand cap', () =>
  Effect.gen(function* markerCap() {
    // 64 alternatives of four direct and 27 morphology probes, each with its member form.
    const lexical = lexicalOf('x', { morphology: true, slots: wideSlots(2) });
    const textOperands = 64 * (4 + 27) * 2;
    const options = { lexicon: crowded(27) };
    const room = STRUCTURED_MAX_PREFILTER_OPERANDS - textOperands;
    expect(room).toBe(32);

    const fitting = yield* compile({ filters: [filterOf(room)], lexical }, options);
    expect(countTsQueryOperands(fitting.prefilter ?? { kind: 'false' })).toBe(textOperands);
    expect(Result.getOrThrow(operandsOf(fitting, knownValues(room + 1)))).toBe(STRUCTURED_MAX_PREFILTER_OPERANDS);

    // 33 selected values compile: how many markers the final query has is slice data.
    const wide = yield* compile({ filters: [filterOf(room + 1)], lexical }, options);
    expect(countTsQueryOperands(wide.prefilter ?? { kind: 'false' })).toBe(textOperands);
    // The scope knows one of them: one marker, 3,969 operands.
    expect(Result.getOrThrow(operandsOf(wide, knownValues(1)))).toBe(textOperands + 1);
    // The scope knows none: the constant-false plan.
    expect(Result.getOrThrow(finalizeStructuredPrefilter({ compiled: wide, keyIds: new Map() }))).toEqual({
      kind: 'false',
    });
    // The scope knows all 33: one marker over the cap, refused before anything is rendered.
    const refused = operandsOf(wide, knownValues(room + 1));
    expect(Result.isFailure(refused) && refused.failure.code).toBe('work');

    // The same filter adds no marker when its facet is counted.
    const counted = yield* compile(
      { counts: [{ facet: 'color', kind: 'terms', limit: 10 }], filters: [filterOf(50)], lexical },
      options,
    );
    expect(structuredMarkerFilters(counted)).toEqual([]);
    expect(Result.getOrThrow(operandsOf(counted, knownValues(50)))).toBe(textOperands);
  }),
);

const byteHeavyLexical = (width: number) => {
  const slot = (index: number): Slot => {
    const phrase = (alternative: number): Slot['alternatives'][number] => ({
      kind: 'phrase',
      text: Array.from({ length: 7 }, () => String.fromCodePoint(0x4e_00 + index * 2 + alternative).repeat(width)).join(
        ' ',
      ),
    });
    return { alternatives: [phrase(0), phrase(1)], id: `slot-${index}` };
  };
  return lexicalOf('x', { slots: [slot(0), ...letters.slice(1).map((_, index) => slot(index + 1))] });
};

it.effect('reserves the maximum scope prefix when compiling the lexical prefilter', () =>
  Effect.forEach(['1', '9223372036854775807'], (activeScopeId) =>
    Effect.gen(function* lexicalPrefilterBytes() {
      const options = { scopeId: activeScopeId };
      // 64 phrases × 7 words × 8 probes; adding one three-byte character to every word crosses the byte cap.
      const accepted = yield* compile({ lexical: byteHeavyLexical(91) }, options);
      expect(countTsQueryOperands(accepted.prefilter ?? { kind: 'false' })).toBe(3584);
      const refused = yield* failure(compile({ lexical: byteHeavyLexical(92) }, options));
      expect(Schema.is(LexicalTooComplex)(refused) && refused.code).toBe('work');
    }),
  ),
);

it.effect('budgets final prefilter bytes independently of scope and marker IDs', () =>
  Effect.gen(function* prefilterBytes() {
    const input = { filters: [filterOf(1)], lexical: lexicalOf('stena', { prefix: false }) };
    const short = yield* compile(input, { scopeId: '1' });
    const long = yield* compile(input, { scopeId: '9223372036854775807' });
    expect(short.prefilter).toEqual(long.prefilter);

    // Reserve room for one marker and a terminator plus the longest scope prefix per operand.
    const operands = 1024;
    const textBytes =
      TSQUERY_MAX_STORAGE_BYTES -
      (operands + 1) * (1 + STRUCTURED_MAX_SCOPE_PREFIX_BYTES) -
      STRUCTURED_MAX_FACET_MARKER_BYTES;
    const width = Math.floor(textBytes / operands);
    const prefilterOfSize = (extra: number): TsQueryNode => ({
      items: Array.from({ length: operands }, (_, index): TsQueryNode => ({
        kind: 'lexeme',
        prefix: false,
        text: 'x'.repeat(index === 0 ? width + (textBytes % operands) + extra : width),
      })),
      kind: 'or',
    });
    const finalize = (compiled: CompiledStructuredQuery, extra: number, id: number) =>
      finalizeStructuredPrefilter({
        compiled: { ...compiled, prefilter: prefilterOfSize(extra) },
        keyIds: new Map([[structuredValueKey('color', 'value-0'), id]]),
      });
    yield* Effect.forEach([short, long], (compiled) =>
      Effect.sync(() => {
        expect(Result.isSuccess(finalize(compiled, 0, 1))).toBe(true);
        // The largest key id renders as zik0zj in base 36.
        expect(Result.isSuccess(finalize(compiled, 0, 2_147_483_647))).toBe(true);
        expect(Result.mapError(finalize(compiled, 1, 1), ({ code }) => code)).toEqual(Result.fail('work'));
        expect(Result.mapError(finalize(compiled, 1, 2_147_483_647), ({ code }) => code)).toEqual(Result.fail('work'));
      }),
    );
  }),
);

it.effect('gives typo terms to expandable tokens only', () =>
  Effect.gen(function* exactOnlyTypo() {
    // Both tokens fold to "viiicase"; the Roman numeral makes the first one exact-only.
    const compiled = yield* compile(
      { lexical: lexicalOf('\u2167case viiicase', { prefix: false, typo: true }) },
      { typo: typoSource(new Map([['viiicaze', 4]])) },
    );
    expect(rendered(compiled)).toEqual(["'t:viiicase' | 'x:viiicase'", "'t:viiicase' | 'x:viiicase' | 't:viiicaze'"]);
    expect(compiled.edges.map(({ leaves }) => leaves)).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 1],
    ]);
    // The typo term alone satisfies the expandable slot, never the exact-only one.
    expect(bestTier(compiled, titled('Viiicaze'))).toBeNull();
    // The exact-only token is matched by equality alone, which also serves the other slot.
    expect(bestTier(compiled, titled('\u2167case viiicaze'))).toBe('direct');
    expect(bestTier(compiled, titled('Viiicase'))).toBe('direct');
    const expandable = yield* compile(
      { lexical: lexicalOf('viiicase', { prefix: false, typo: true }) },
      { typo: typoSource(new Map([['viiicaze', 4]])) },
    );
    expect(bestTier(expandable, titled('Viiicaze'))).toBe('typo');
  }),
);

it.effect('refuses lexical slot tokens PostgreSQL cannot hold', () =>
  Effect.gen(function* invalidSlotText() {
    // URL tokens keep everything up to the next whitespace, including NUL and lone surrogates.
    yield* Effect.forEach(['\u0000', '\uD800', '\uDC00'], (invalidText) =>
      compile({ lexical: lexicalOf('shop', { slots: wordSlots(`http://shop.example/a${invalidText}b`) }) }).pipe(
        invalidRequest,
        Effect.map((code) => expect(code).toBe('request')),
      ),
    );
    const split = yield* compile({
      lexical: lexicalOf('a b', {
        prefix: false,
        slots: [{ alternatives: [{ kind: 'phrase', text: 'a\u0000b' }], id: 'slot-0' }],
      }),
    });
    expect(rendered(split)).toEqual(["( 't:a' | 'x:a' ) <-> ( 't:b' | 'x:b' )"]);
  }),
);

it.effect('preserves literal replacement characters and well-formed surrogate pairs', () =>
  Effect.gen(function* representable() {
    const replacement = yield* compile({ lexical: lexicalOf('http://shop.example/a\uFFFD', { prefix: false }) });
    expect(replacement.queryKey).toBe('http://shop.example/a\uFFFD');
    expect(rendered(replacement)).toEqual(["'t:http://shop.example/a\uFFFD' | 'x:http://shop.example/a\uFFFD'"]);
    const pair = yield* compile({ lexical: lexicalOf('http://shop.example/\u{1F600}', { prefix: false }) });
    expect(pair.queryKey).toBe('http://shop.example/\u{1F600}');
    const probes = yield* compile({
      codes: { compatibility: 'strict', prefix: false, probes: ['TR-\uFFFD', 'TR-\u{1F600}'] },
    });
    expect(probes.codes?.probes).toEqual(['TR-\uFFFD', 'TR-\u{1F600}']);
  }),
);

it.effect('shares one leaf for every expression that is equal in every part', () =>
  Effect.gen(function* internEqualExpressions() {
    // Both slots carry the same attested word, so both edges have the same expression at each of
    // the four lexical levels: eight level expressions become two leaves, not one per edge and level.
    const compiled = yield* compile({ lexical: lexicalOf('televizor televizor', { morphology: true, typo: true }) });
    const expected = [0, 1, 1, 1];
    expect(compiled.edges.map(({ leaves }) => leaves)).toEqual([expected, expected]);
    expect(compiled.leaves).toHaveLength(2);
    // Interning compares every part of an expression: no two leaves are equal.
    expect(new Set(compiled.leaves.map((leaf) => coreSearchStableJson(leaf))).size).toBe(2);
  }),
);

it.effect('scores a leaf that covers two slots with the same restriction in both', () =>
  Effect.gen(function* sharedRestrictedLeaf() {
    // The synonym edge `led tv` to `televizor` spans slots 0 and 1, so both slots' score queries
    // contain its leaf, restricted to the same weight classes and with the same member form.
    const compiled = yield* compile({ lexical: lexicalOf('led tv', { morphology: true, rules: [tvRule] }) });
    const scoreItems = (slot: number, level: number): readonly (readonly string[])[] =>
      (compiled.scoreQueries[slot]?.[level] ?? []).map((query) =>
        query.kind === 'or' ? query.items.map((item) => renderTsQuery(item)) : [renderTsQuery(query)],
      );
    const atSynonymLevel = 2;
    // Slot 0 carries edge 0 and the synonym edge, slot 1 edge 1 and the synonym edge, in edge order:
    // per weight class, the synonym leaf and its member form are the last two items of both.
    const synonymItems = (slot: number) => scoreItems(slot, atSynonymLevel).map((items) => items.slice(2));
    expect(scoreItems(0, atSynonymLevel).map((items) => items.length)).toEqual([4, 4, 4]);
    expect(scoreItems(1, atSynonymLevel).map((items) => items.length)).toEqual([4, 4, 4]);
    expect(synonymItems(0)).toEqual([
      ["'t:televizor':A | 'x:televizor':A | 'm:k':A", "'u:televizor':A | 'y:televizor':A | 'n:k':A"],
      ["'t:televizor':AB | 'x:televizor':AB | 'm:k':AB", "'u:televizor':AB | 'y:televizor':AB | 'n:k':AB"],
      ["'t:televizor':ABC | 'x:televizor':ABC | 'm:k':ABC", "'u:televizor':ABC | 'y:televizor':ABC | 'n:k':ABC"],
    ]);
    expect(synonymItems(1)).toEqual(synonymItems(0));
  }),
);
