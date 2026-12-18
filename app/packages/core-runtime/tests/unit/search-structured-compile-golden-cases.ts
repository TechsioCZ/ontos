import { Effect, Schema } from 'effect';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import type { CompileStructuredQueryInput } from '../../src/search/structured/compile.ts';
import {
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredOrderInput } from '../../src/search/structured/contracts.ts';
import type {
  CompiledStructuredQuery,
  MorphologyLexicon,
  TypoCandidate,
  TypoCandidateSource,
} from '../../src/search/structured/model.ts';
import { renderTsQuery } from '../../src/search/structured/tsquery.ts';
import { typoIndexKeys } from '../../src/search/structured/typo.ts';

/*
 * Fixed questions whose compiled lexical part must not change when the compiler gets faster. The
 * expectation in `search-structured-compile-golden.fixture.ts` was rendered from the compiler of
 * 08e3951ed5 with exactly these inputs; regenerate it only for an intended change of the output.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const scopeId = '7';
const unit = {
  moduleId: 'test.catalog',
  projection: { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
  resourceType: 'test.catalog.product',
  tenantId,
};
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:structured-compile-golden',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'structured-compile-golden',
};

const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const identity = Schema.decodeSync(MorphologyIdentitySchema)(identityInput);
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'brand', typo: true, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
    { key: 'description', typo: false, weightClass: 'D' },
  ],
});
const lexicalScope = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
} as const;

/** Attested folded forms and their lexemes. */
const forms: ReadonlyMap<string, readonly number[]> = new Map([
  ['cerna', [70]],
  ['cerny', [70]],
  ['drevena', [40]],
  ['dreveny', [40]],
  ['drzak', [30]],
  ['drzaku', [30]],
  ['konzole', [90]],
  ['stena', [12]],
  ['stenu', [12]],
  ['stolu', [50]],
  ['stul', [50]],
  ['televizor', [20]],
  ['televizoru', [20]],
  ['velky', [80]],
]);
const lexicon: MorphologyLexicon = { identity, lookup: (folded) => forms.get(folded) ?? [] };

/** The slice dictionary the typo discovery reads, with the SQL lookup's contract. */
const vocabulary: ReadonlyMap<string, number> = new Map([
  ['cerny', 6],
  ['dreveny', 5],
  ['drzak', 3],
  ['stenu', 4],
  ['televizor', 9],
  ['velky', 2],
]);
const typoRows = [...vocabulary].map(([term, documentFrequency]) => ({
  documentFrequency,
  keys: new Set(typoIndexKeys(scopeId, term)),
  term,
}));
const typo: TypoCandidateSource = {
  mode: 'public',
  source: {
    lookup: (keys) =>
      Effect.succeed(
        typoRows
          .filter((row) => keys.some((key) => row.keys.has(key)))
          .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term })),
      ),
  },
};

const rules: LexicalRequestInput['rules'] = [
  {
    active: true,
    from: 'led tv',
    kind: 'directed',
    ref: 'rule-tv',
    revision: '3',
    scope: lexicalScope,
    to: ['televizor'],
  },
  {
    active: true,
    kind: 'equivalent',
    ref: 'rule-mount',
    revision: '1',
    scope: lexicalScope,
    terms: ['držák', 'konzole'],
  },
];

type Slots = LexicalRequestInput['slots'];
const tokenSlot = (text: string, index: number): Slots[number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
/** One mandatory token slot per whitespace-separated word. */
const wordSlots = (query: string): Slots => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return [tokenSlot(first, 0), ...rest.map((text, index) => tokenSlot(text, index + 1))];
};

interface GoldenCase {
  readonly name: string;
  readonly prefix: boolean;
  readonly query: string;
  readonly slots?: Slots;
  readonly synonyms?: boolean;
  readonly typo: boolean;
}

/** One, three and eight words with and without typo tolerance; synonyms; word prefix; a phrase. */
export const goldenCases: readonly GoldenCase[] = [
  { name: 'one word', prefix: false, query: 'stěna', typo: false },
  { name: 'one word, typo', prefix: false, query: 'televzor', typo: true },
  { name: 'three words', prefix: false, query: 'dřevěný stůl televizor', typo: false },
  { name: 'three words, typo', prefix: false, query: 'drevny stul televzor', typo: true },
  { name: 'eight words', prefix: false, query: 'velký černý dřevěný stůl držák na stěnu televizor', typo: false },
  { name: 'eight words, typo', prefix: false, query: 'velky cerny drevny stul drzak na stenu televzor', typo: true },
  { name: 'synonyms', prefix: false, query: 'led tv držák', synonyms: true, typo: true },
  { name: 'prefix', prefix: true, query: 'drž telev stě', typo: false },
  {
    name: 'phrase',
    prefix: true,
    query: 'na stěnu držák',
    slots: [
      { alternatives: [{ kind: 'phrase', text: 'na stěnu' }], id: 'slot-0' },
      { alternatives: [{ kind: 'token', text: 'držák' }], id: 'slot-1' },
    ],
    typo: false,
  },
];

const relevance: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};

/** The compile input of one case: the same profile, lexicon and slice dictionary for every case. */
export const goldenCompileInput = (golden: GoldenCase): CompileStructuredQueryInput => ({
  lexicalScope: Schema.decodeSync(LexicalScopeSchema)(lexicalScope),
  lexicon,
  profile,
  request: Schema.decodeSync(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: false },
    lexical: {
      query: golden.query,
      request: {
        policy: {
          morphology: { identity: identityInput, kind: 'enabled' },
          prefix: golden.prefix,
          synonyms: golden.synonyms === true,
          typo: golden.typo ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
        },
        rules: golden.synonyms === true ? rules : [],
        scope: lexicalScope,
        slots: golden.slots ?? wordSlots(golden.query),
      } satisfies LexicalRequestInput,
    },
    order: relevance,
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
  }),
  scope,
  scopeId,
  typo,
});

/**
 * The lexical part of a compile as text: every leaf rendered and in canonical JSON, the prefilter,
 * the tier formulas, and per slot and level which distinct score-query triple it uses, with every
 * item of every triple rendered. Slots and levels that share a triple share it by object, as the
 * SQL order builder groups them, so the sharing is part of the output.
 */
const renderingOf = (compiled: CompiledStructuredQuery) => {
  const triples: CompiledStructuredQuery['scoreQueries'][number][number][] = [];
  const tripleIndex = (triple: CompiledStructuredQuery['scoreQueries'][number][number]): number => {
    const known = triples.indexOf(triple);
    if (known !== -1) {
      return known;
    }
    triples.push(triple);
    return triples.length - 1;
  };
  const scoreSlots = compiled.scoreQueries.map((levels) => levels.map(tripleIndex));
  return {
    edges: coreSearchStableJson(compiled.edges),
    leadingTitle: coreSearchStableJson(compiled.leadingTitle ?? null),
    leaves: compiled.leaves.map((leaf) => coreSearchStableJson(leaf)),
    prefilter: compiled.prefilter === undefined ? null : renderTsQuery(compiled.prefilter),
    queryKey: compiled.queryKey,
    renderedLeaves: compiled.leaves.map((leaf) => renderTsQuery(leaf)),
    scoreSlots,
    scoreTriples: triples.map((triple) =>
      triple.map((query) =>
        query.kind === 'or' ? query.items.map((item) => renderTsQuery(item)) : [renderTsQuery(query)],
      ),
    ),
    tierFormulas: compiled.tierFormulas.map((tier) => coreSearchStableJson(tier)),
  };
};

/** The renderings of the compiled cases, in case order, as the text the fixture stores. */
export const goldenText = (compiled: readonly CompiledStructuredQuery[]): string =>
  JSON.stringify(
    compiled.map((query, index) => ({ name: goldenCases[index]?.name, rendering: renderingOf(query) })),
    null,
    2,
  );
