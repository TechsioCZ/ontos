import { Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import { CoreSearchProjectionDocumentSchema } from '../../src/search/projection.ts';
import { buildStructuredIndexDocument } from '../../src/search/structured/build.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_TIER_MECHANISMS,
  coreSearchStableJson,
  coreSearchStructuredExactTitle,
  CoreSearchStructuredPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredHit, CoreSearchTierMechanism } from '../../src/search/structured/contracts.ts';
import { evaluateStructuredPage } from '../../src/search/structured/evaluate.ts';
import type {
  MorphologyLexicon,
  StructuredScopeSnapshot,
  TypoCandidate,
  TypoCandidateSource,
} from '../../src/search/structured/model.ts';
import { countTypoTerms, typoIndexKeys } from '../../src/search/structured/typo.ts';

/*
 * A shop may order its tiers freely. The order ranks; it never changes what a hit is said to have
 * matched: the stated reason is the most specific one that holds, by Core's own precedence.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [{ key: 'title', typo: true, weightClass: 'A' }],
});
/** Attested folded forms of lexeme 12 (stěna); "stenach" is not attested. */
const attested: ReadonlyMap<string, readonly number[]> = new Map([
  ['stena', [12]],
  ['stenami', [12]],
  ['stenu', [12]],
]);
const lexicon: MorphologyLexicon = {
  identity: Schema.decodeSync(MorphologyIdentitySchema)(identityInput),
  lookup: (folded) => attested.get(folded) ?? [],
};
const scopeId = '7';
const unit = {
  moduleId: 'test.catalog',
  projection: { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
  resourceType: 'test.catalog.product',
  tenantId,
};
const operationalScope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-stated-reason-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-stated-reason-test',
};
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
});

/**
 * d1 equals the query; d2 is an inflection only; d3 holds the word and an inflection; d4 is an
 * inflection the query word also starts; d5 is a word the query only starts; d6 never matches.
 */
const titles = ['Stěna', 'stěnu', 'Stěna stěnu', 'Stěnami', 'Stěnách', 'Televizor'];
const snapshot = ((): StructuredScopeSnapshot => {
  const documents = titles.map((title, index) =>
    Result.getOrThrow(
      buildStructuredIndexDocument({
        binding: {
          fingerprint: coreSearchStructuredProfileFingerprint(profile),
          lexicalScope,
          profile,
          slicePin: coreSearchStableJson(lexicalScope),
        },
        document: Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '1',
          ref: {
            moduleId: 'test.catalog',
            resourceId: `d${index + 1}`,
            resourceType: 'test.catalog.product',
            tenantId,
          },
          searchableText: [],
          sourceRevision: 'rev-1',
          structured: { codes: [], facets: [], fields: [{ role: 'title', text: title }], members: [], metrics: [] },
          title,
        }),
        keyIds: new Map(),
        lexicon,
      }),
    ),
  );
  return {
    activeRevision: '3',
    documents,
    invalidationRevision: '1',
    profile,
    scopeId,
    typoTerms: countTypoTerms(documents.map(({ typoTerms }) => typoTerms)),
  };
})();

const typo: TypoCandidateSource = {
  mode: 'public',
  source: {
    lookup: (keys) => {
      const wanted = new Set(keys);
      return Effect.succeed(
        [...snapshot.typoTerms]
          .filter(([term]) => typoIndexKeys(scopeId, term).some((key) => wanted.has(key)))
          .map(([term, documentFrequency]): TypoCandidate => ({ documentFrequency, term })),
      );
    },
  },
};

/** The hits of "stena" under every lexical mechanism, ranked by `priorities`. */
const hitsUnder = (priorities: readonly CoreSearchTierMechanism[]) => {
  const request = Schema.decodeSync(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: {
      query: 'stena',
      request: {
        policy: {
          morphology: { identity: identityInput, kind: 'enabled' },
          prefix: true,
          synonyms: false,
          typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
        },
        rules: [],
        scope: lexicalScope,
        slots: [{ alternatives: [{ kind: 'token', text: 'stena' }], id: 'slot-0' }],
      },
    },
    order: { adjustments: [], classWeights: { A: 1000, B: 300, C: 100, D: 10 }, kind: 'relevance', priorities },
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
  });
  return compileStructuredQuery({
    lexicalScope,
    lexicon,
    profile,
    request,
    scope: operationalScope,
    scopeId,
    typo,
  }).pipe(Effect.map((compiled) => Result.getOrThrow(evaluateStructuredPage(snapshot, compiled, request)).hits));
};

const id = (hit: CoreSearchStructuredHit) => hit.document.ref.resourceId;
/** What decides and shows the rank: the order of the hits and their tiers. */
const ranking = (hits: readonly CoreSearchStructuredHit[]) => hits.map((hit) => [id(hit), hit.tier]);
/** What a hit is said to have matched, by resource id. */
const stated = (hits: readonly CoreSearchStructuredHit[]) =>
  hits
    .map((hit) => ({ exactTitle: coreSearchStructuredExactTitle(hit), id: id(hit), slots: hit.slots }))
    .toSorted((left, right) => compareCoreSearchText(left.id, right.id));

const exactBelowDirect: readonly CoreSearchTierMechanism[] = [
  'direct',
  'exact_title',
  'historical_code',
  'morphology',
  'synonym',
  'typo',
];
const morphologyFirst: readonly CoreSearchTierMechanism[] = [
  'exact_title',
  'historical_code',
  'morphology',
  'direct',
  'synonym',
  'typo',
];
const reversed: readonly CoreSearchTierMechanism[] = CORE_SEARCH_TIER_MECHANISMS.toReversed();
const mixed: readonly CoreSearchTierMechanism[] = [
  'morphology',
  'exact_title',
  'typo',
  'direct',
  'synonym',
  'historical_code',
];

/**
 * The ranking each order gives this corpus, as it was before the stated reason was decoupled from
 * the order: the order alone decides it.
 */
const rankings: readonly (readonly [readonly CoreSearchTierMechanism[], readonly (readonly [string, string])[]])[] = [
  [
    CORE_SEARCH_TIER_MECHANISMS,
    [
      ['d1', 'exact_title'],
      ['d3', 'direct'],
      ['d4', 'direct'],
      ['d5', 'direct'],
      ['d2', 'morphology'],
    ],
  ],
  [
    exactBelowDirect,
    [
      ['d1', 'direct'],
      ['d3', 'direct'],
      ['d4', 'direct'],
      ['d5', 'direct'],
      ['d2', 'morphology'],
    ],
  ],
  [
    morphologyFirst,
    [
      ['d1', 'exact_title'],
      ['d3', 'morphology'],
      ['d2', 'morphology'],
      ['d4', 'direct'],
      ['d5', 'direct'],
    ],
  ],
  [
    reversed,
    [
      ['d3', 'morphology'],
      ['d2', 'morphology'],
      ['d1', 'direct'],
      ['d4', 'direct'],
      ['d5', 'direct'],
    ],
  ],
  [
    mixed,
    [
      ['d3', 'morphology'],
      ['d2', 'morphology'],
      ['d1', 'exact_title'],
      ['d4', 'direct'],
      ['d5', 'direct'],
    ],
  ],
];

describe('the stated match reason under a reordered tier order', () => {
  it.effect('leaves the hits, their order and their tiers to the order', () =>
    Effect.gen(function* orderRanks() {
      const actual = [];
      for (const [priorities] of rankings) {
        actual.push([priorities, ranking(yield* hitsUnder(priorities))]);
      }
      expect(actual).toEqual(rankings);
    }),
  );

  it.effect('states the same reasons under every order as under the Core order', () =>
    Effect.gen(function* sameReasons() {
      const core = stated(yield* hitsUnder(CORE_SEARCH_TIER_MECHANISMS));
      for (const [priorities] of rankings) {
        expect(stated(yield* hitsUnder(priorities)), priorities.join(' > ')).toEqual(core);
      }
    }),
  );

  it.effect('states an equal title as the exact title when the order ranks it as direct', () =>
    Effect.gen(function* exactTitle() {
      const [core] = yield* hitsUnder(CORE_SEARCH_TIER_MECHANISMS);
      expect(core?.tier).toBe('exact_title');
      expect(core?.exactTitle).toBeUndefined();
      const [lowered] = yield* hitsUnder(exactBelowDirect);
      expect(lowered === undefined ? undefined : id(lowered)).toBe('d1');
      expect(lowered?.tier).toBe('direct');
      expect(lowered?.exactTitle).toBe(true);
      expect(lowered === undefined ? false : coreSearchStructuredExactTitle(lowered)).toBe(true);
      // A title that only contains the query is never an exact title.
      const contains = (yield* hitsUnder(exactBelowDirect)).find((hit) => id(hit) === 'd3');
      expect(contains === undefined ? true : coreSearchStructuredExactTitle(contains)).toBe(false);
    }),
  );

  it.effect('states a whole word as direct and a word start as prefix when morphology ranks first', () =>
    Effect.gen(function* wordsFirst() {
      const hits = yield* hitsUnder(morphologyFirst);
      const of = (resourceId: string) => hits.find((hit) => id(hit) === resourceId);
      // Ranked by morphology, which also holds; stated by the whole word "Stěna".
      expect(of('d3')?.tier).toBe('morphology');
      expect(of('d3')?.slots).toEqual([{ mechanism: 'direct', roles: ['title'] }]);
      // "Stěnami" is an inflection the query word starts. The direct level of this order also
      // carries the morphology lexemes, which hold on the whole word; the word start is what holds.
      expect(of('d4')?.tier).toBe('direct');
      expect(of('d4')?.slots).toEqual([{ mechanism: 'direct', prefixRoles: ['title'], roles: ['title'] }]);
      // Only an inflection: morphology is all that holds.
      expect(of('d2')?.slots).toEqual([{ mechanism: 'morphology', roles: ['title'] }]);
      expect(of('d5')?.slots).toEqual([{ mechanism: 'direct', prefixRoles: ['title'], roles: ['title'] }]);
    }),
  );
});
