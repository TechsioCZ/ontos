import { Effect, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredProfileSchema,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredOrderInput,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
} from '../../src/search/structured/contracts.ts';
import type { MorphologyLexicon, TypoCandidate, TypoCandidateSource } from '../../src/search/structured/model.ts';
import { typoIndexKeys } from '../../src/search/structured/typo.ts';

/*
 * F06: how often one compile reads the same folded form from the Czech lexicon. The typo discovery
 * reads the query token and every candidate it verifies, and the probes of the same token read it
 * again. The lexicon of a profile is fixed by the configuration revision, so all of those reads
 * must be one read per form in one compile.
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
    authContextRef: 'better-auth-session:f06-lexicon-work',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'f06-lexicon-work',
};

const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const identity = Schema.decodeSync(MorphologyIdentitySchema)(identityInput);
const profile: CoreSearchStructuredProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 't', typo: true, weightClass: 'A' },
    { key: 'b', typo: true, weightClass: 'B' },
    { key: 'd', typo: false, weightClass: 'D' },
  ],
});
const lexicalScope = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
} as const;

/** Attested folded forms of the fixture: the three query words and the typo candidate `dreveni`. */
const forms: ReadonlyMap<string, readonly number[]> = new Map([
  ['dreveny', [1]],
  ['dreveni', [2]],
  ['stul', [3]],
  ['televizor', [4]],
]);

interface CountingLexicon {
  readonly calls: ReadonlyMap<string, number>;
  readonly lexicon: MorphologyLexicon;
}
/** A lexicon that records every folded form it is asked for, as the port says a read costs nothing else. */
const countingLexicon = (): CountingLexicon => {
  const lookups = new Map<string, number>();
  return {
    calls: lookups,
    lexicon: {
      identity,
      lookup: (folded) => {
        lookups.set(folded, (lookups.get(folded) ?? 0) + 1);
        return forms.get(folded) ?? [];
      },
    },
  };
};

/** In-memory slice dictionary with the SQL lookup's contract: every term sharing one delete key. */
const typoSource = (vocabulary: ReadonlyMap<string, number>): TypoCandidateSource => {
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

/** One mandatory token slot per whitespace-separated word. */
type Slots = LexicalRequestInput['slots'];
const tokenSlot = (text: string, index: number): Slots[number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
const wordSlots = (query: string): Slots => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return [tokenSlot(first, 0), ...rest.map((text, index) => tokenSlot(text, index + 1))];
};

const relevance: CoreSearchStructuredOrderInput = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};
/** `tv` names the television: its target is a form the query also carries. */
const tvRule = {
  active: true,
  from: 'tv',
  kind: 'directed',
  ref: 'rule-tv',
  revision: '1',
  scope: lexicalScope,
  to: ['televizor'],
} as const;

const request = (query: string, typo: boolean, rules: LexicalRequestInput['rules']): CoreSearchStructuredPageRequest =>
  Schema.decodeSync(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: false },
    lexical: {
      query,
      request: {
        policy: {
          morphology: { identity: identityInput, kind: 'enabled' },
          prefix: true,
          synonyms: rules.length > 0,
          typo: typo
            ? { exceptions: [], kind: 'enabled' as const, long: 2 as const, medium: 1 as const }
            : { kind: 'disabled' as const },
        },
        rules,
        scope: lexicalScope,
        slots: wordSlots(query),
      } satisfies LexicalRequestInput,
    },
    order: relevance,
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
  });

const compile = (query: string, typo: boolean, lexicon: MorphologyLexicon, rules: LexicalRequestInput['rules'] = []) =>
  compileStructuredQuery({
    lexicalScope: Schema.decodeSync(LexicalScopeSchema)(lexicalScope),
    lexicon,
    profile,
    request: request(query, typo, rules),
    scope,
    scopeId,
    typo: typoSource(new Map([['dreveni', 5]])),
  });

it.effect('reads each folded form from the lexicon once per compile, whatever asks for it', () =>
  Effect.gen(function* readsOnce() {
    const counting = countingLexicon();
    const compiled = yield* compile('dřevěný stůl televizor', true, counting.lexicon);
    // The typo candidate `dreveni` is verified for every probing token; the probes read the same
    // three query forms again. Four distinct forms, four reads.
    expect([...counting.calls.keys()].toSorted(Order.String)).toEqual(['dreveni', 'dreveny', 'stul', 'televizor']);
    expect([...counting.calls.values()]).toEqual([1, 1, 1, 1]);
    expect(compiled.leaves.length).toBeGreaterThan(0);
  }),
);

it.effect('reads a synonym target the query also carries once, with typo tolerance off', () =>
  Effect.gen(function* readsSynonymTargetOnce() {
    const counting = countingLexicon();
    const compiled = yield* compile('televizor tv', false, counting.lexicon, [tvRule]);
    // The token `televizor` and the target of `tv` probe the same folded form: one read, not two.
    expect([...counting.calls.entries()].toSorted(([left], [right]) => Order.String(left, right))).toEqual([
      ['televizor', 1],
      ['tv', 1],
    ]);
    expect(compiled.edges.some((edge) => edge.synonym !== undefined)).toBe(true);
  }),
);
