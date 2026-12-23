import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Result, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { coreSearchDocumentOccurrences, coreSearchStaffCallerDocument } from '../../src/search/foundation/contracts.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import { CoreSearchProjectionDocumentSchema } from '../../src/search/projection.ts';
import { buildStructuredIndexDocument } from '../../src/search/structured/build.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_LEXICAL_TIER_MECHANISMS,
  CORE_SEARCH_TIER_MECHANISMS,
  coreSearchStableJson,
  coreSearchStructuredExactTitle,
  CoreSearchStructuredPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredSlotEvidence,
  CoreSearchTierMechanism,
  CoreSearchWeightClass,
} from '../../src/search/structured/contracts.ts';
import { evaluateStructuredPage } from '../../src/search/structured/evaluate.ts';
import { readStructuredPage } from '../../src/search/structured/persistence-read.ts';
import type { StructuredHitDocumentRow } from '../../src/search/structured/persistence-read.ts';
import type {
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  StructuredIndexDocument,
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

/*
 * Products with Variants and several fields, as Commerce indexes them: every value names its fact
 * source. Roles: the title, a staff-only note (weight class B) and the Variant label (class C).
 */
const variantProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'note', typo: true, weightClass: 'B' },
    { key: 'variant', typo: true, weightClass: 'C' },
  ],
});
const sourced = (fact: string, role: string, text: string) => ({
  role,
  source: { fact, grants: { display: true, match: true }, revision: '1' },
  text,
});
const variantOf = (key: string, role: string, text: string) => ({
  facets: [],
  fields: [sourced(`${key}-${role}`, role, text)],
  key,
  metrics: [],
});
interface VariantProduct {
  readonly codes?: readonly { readonly member: string; readonly value: string }[];
  readonly fields: readonly (readonly [string, string])[];
  readonly id: string;
  readonly members: readonly (readonly [string, string, string])[];
}
/**
 * p1: a neutral title, Variant a holds a typo of "shirt", Variant b the word itself (the review's
 * case); p2: the same with the word only in the staff note of Variant b; p3: one field with the
 * word and a word it starts, beside a title with a typo; p4: the word in the title and a typo on a
 * Variant; w1 to w3: "wall holder" through a typo, a one-word and a two-word synonym.
 */
const variantProducts: readonly VariantProduct[] = [
  {
    codes: [{ member: 'p1-a', value: 'SKU-P1A' }],
    fields: [['title', 'Tričko']],
    id: 'p1',
    members: [
      ['p1-a', 'variant', 'skirt'],
      ['p1-b', 'variant', 'shirt'],
    ],
  },
  {
    fields: [['title', 'Halenka']],
    id: 'p2',
    members: [
      ['p2-a', 'variant', 'skirt'],
      ['p2-b', 'note', 'shirt'],
    ],
  },
  { fields: [['title', 'skirt']], id: 'p3', members: [['p3-a', 'variant', 'shirt shirts']] },
  { fields: [['title', 'Shirt']], id: 'p4', members: [['p4-a', 'variant', 'skirt']] },
  {
    fields: [['title', 'Wall shelf']],
    id: 'w1',
    members: [
      ['w1-a', 'variant', 'holdr'],
      ['w1-b', 'variant', 'bracket'],
    ],
  },
  { fields: [['title', 'Wall holdr']], id: 'w2', members: [['w2-a', 'variant', 'console']] },
  { fields: [['title', 'Console']], id: 'w3', members: [] },
];
/** The projection document of a Variant product, as its owner submits it. */
const variantProjection = ({ codes = [], fields, id: resourceId, members }: VariantProduct) =>
  Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: 'test.catalog', resourceId, resourceType: 'test.catalog.product', tenantId },
    searchableText: [],
    sourceRevision: 'rev-1',
    structured: {
      codes: codes.map(({ member, value }) => ({ kind: 'sku', member, state: 'current', target: member, value })),
      facets: [],
      fields: fields.map(([role, text], index) => sourced(`${resourceId}-${index}`, role, text)),
      members: members.map(([key, role, text]) => variantOf(key, role, text)),
      metrics: [],
    },
    title: fields[0]?.[1] ?? resourceId,
  });
/** The index document of a Variant product with its occurrence rows, as both stores keep it. */
const variantIndexDocument = (product: VariantProduct): StructuredIndexDocument => {
  const document = variantProjection(product);
  const built = Result.getOrThrow(
    buildStructuredIndexDocument({
      binding: {
        fingerprint: coreSearchStructuredProfileFingerprint(variantProfile),
        lexicalScope,
        profile: variantProfile,
        slicePin: coreSearchStableJson(lexicalScope),
      },
      document,
      keyIds: new Map(),
      lexicon,
    }),
  );
  const { structured } = document;
  return structured === undefined
    ? built
    : { ...built, occurrences: coreSearchDocumentOccurrences(structured, variantProfile) };
};
const variantDocuments = variantProducts.map(variantIndexDocument);
const documentOf = (resourceId: string) => {
  const document = variantDocuments.find((candidate) => candidate.resourceId === resourceId);
  if (document === undefined) {
    throw new Error(`No test document ${resourceId}`);
  }
  return document;
};
/** The snapshot of the Variant corpus as a caller sees it who may not see `hidden` weight classes. */
const variantSnapshot = (hidden: readonly CoreSearchWeightClass[]): StructuredScopeSnapshot => {
  const documents = variantDocuments.map((document) =>
    coreSearchStaffCallerDocument(document, { title: false, weightClasses: new Set(hidden) }, variantProfile),
  );
  return {
    activeRevision: '3',
    documents,
    invalidationRevision: '1',
    profile: variantProfile,
    scopeId,
    typoTerms: countTypoTerms(documents.map(({ typoTerms }) => typoTerms)),
  };
};
const typoOf = (view: StructuredScopeSnapshot): TypoCandidateSource => ({
  mode: 'public',
  source: {
    lookup: (keys) => {
      const wanted = new Set(keys);
      return Effect.succeed(
        [...view.typoTerms]
          .filter(([term]) => typoIndexKeys(scopeId, term).some((key) => wanted.has(key)))
          .map(([term, documentFrequency]): TypoCandidate => ({ documentFrequency, term })),
      );
    },
  },
});
const synonymRule = (ref: string, from: string, to: string) => ({
  active: true,
  from,
  kind: 'directed' as const,
  ref,
  revision: '1',
  scope: lexicalScope,
  to: [to] as const,
});
const querySlot = (text: string, index: number) => ({
  alternatives: [{ kind: 'token', text }] as const,
  id: `slot-${index}`,
});
/** One request of the Variant corpus: a query with every mechanism enabled, optionally with code probes. */
const variantRequest = (
  query: string,
  priorities: readonly CoreSearchTierMechanism[],
  codes?: readonly [string, ...string[]],
) => {
  const [first = query, ...rest] = query.split(' ');
  const request: CoreSearchStructuredPageRequestInput = {
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 5, total: true },
    lexical: {
      query,
      request: {
        policy: {
          morphology: { identity: identityInput, kind: 'enabled' },
          prefix: true,
          synonyms: true,
          typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
        },
        rules: [
          synonymRule('rule-holder', 'holder', 'bracket'),
          synonymRule('rule-wall-holder', 'wall holder', 'console'),
        ],
        scope: lexicalScope,
        slots: [querySlot(first, 0), ...rest.map((text, index) => querySlot(text, index + 1))],
      },
    },
    order: { adjustments: [], classWeights: { A: 1000, B: 300, C: 100, D: 10 }, kind: 'relevance', priorities },
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(variantProfile),
    unit,
  };
  return Schema.decodeSync(CoreSearchStructuredPageRequestSchema)(
    codes === undefined ? request : { ...request, codes: { compatibility: 'strict', prefix: false, probes: codes } },
  );
};
const variantHits = (
  view: StructuredScopeSnapshot,
  query: string,
  priorities: readonly CoreSearchTierMechanism[],
  codes?: readonly [string, ...string[]],
) => {
  const request = variantRequest(query, priorities, codes);
  return compileStructuredQuery({
    lexicalScope,
    lexicon,
    profile: variantProfile,
    request,
    scope: operationalScope,
    scopeId,
    typo: typoOf(view),
  }).pipe(Effect.map((compiled) => Result.getOrThrow(evaluateStructuredPage(view, compiled, request)).hits));
};
/** Everything of a hit but its tier: what it is said to have matched, on which Variants and codes. */
const statedHits = (hits: readonly CoreSearchStructuredHit[]) =>
  hits
    .map((hit) => ({ ...Struct.omit(hit, ['exactTitle', 'tier']), exactTitle: coreSearchStructuredExactTitle(hit) }))
    .toSorted((left, right) => compareCoreSearchText(left.document.ref.resourceId, right.document.ref.resourceId));
const typoFirst: readonly CoreSearchTierMechanism[] = [
  'typo',
  'morphology',
  'synonym',
  'direct',
  'exact_title',
  'historical_code',
];
const hitOf = (hits: readonly CoreSearchStructuredHit[], resourceId: string) =>
  hits.find((hit) => id(hit) === resourceId);
const slotOf = (hits: readonly CoreSearchStructuredHit[], resourceId: string) => hitOf(hits, resourceId)?.slots;
const occurrenceFacts = (slot: CoreSearchStructuredSlotEvidence | undefined) =>
  (slot?.occurrences ?? []).map((decision) => (decision.kind === 'unique' ? decision.occurrence.fact : decision.kind));

describe('the stated match reason of Products with Variants under a reordered tier order', () => {
  it.effect('states a whole word on one Variant, not the typo on another the order ranked first', () =>
    Effect.gen(function* review() {
      const view = variantSnapshot([]);
      const core = yield* variantHits(view, 'shirt', CORE_SEARCH_TIER_MECHANISMS);
      const reordered = yield* variantHits(view, 'shirt', typoFirst);
      expect(hitOf(core, 'p1')?.tier).toBe('direct');
      // The order ranks the typo on Variant a first; the whole word on Variant b is the reason.
      expect(hitOf(reordered, 'p1')?.tier).toBe('typo');
      const [slot] = slotOf(reordered, 'p1') ?? [];
      expect(slot?.mechanism).toBe('direct');
      expect(slot?.roles).toEqual(['variant']);
      expect(occurrenceFacts(slot)).toEqual(['p1-b-variant']);
      // The code on Variant a, the competing text of Variant b and the matched Variants stay as they were.
      expect(statedHits(reordered)).toEqual(statedHits(core));
    }),
  );

  it.effect('states the same reasons under every order as under the Core order, across Variants and fields', () =>
    Effect.gen(function* everyOrder() {
      const view = variantSnapshot([]);
      for (const [query, codes] of [['shirt'], ['shirt', ['SKU-P1A']], ['wall holder'], ['shirts']] as const) {
        const core = statedHits(yield* variantHits(view, query, CORE_SEARCH_TIER_MECHANISMS, codes));
        expect(core.length, query).toBeGreaterThan(0);
        for (const priorities of [...rankings.map(([order]) => order), typoFirst]) {
          expect(
            statedHits(yield* variantHits(view, query, priorities, codes)),
            `${query}: ${priorities.join(' > ')}`,
          ).toEqual(core);
        }
      }
    }),
  );

  it.effect('states a whole word and a synonym across fields and Variants', () =>
    Effect.gen(function* fields() {
      const hits = yield* variantHits(variantSnapshot([]), 'wall holder', typoFirst);
      // "Wall" on the title, "holder" by its synonym on Variant b, not by the typo on Variant a.
      expect(slotOf(hits, 'w1')?.map(({ mechanism, roles }) => [mechanism, roles])).toEqual([
        ['direct', ['title']],
        ['synonym', ['variant']],
      ]);
      // Both words by the two-word synonym on the Variant, not "Wall" and a typo on the title.
      expect(slotOf(hits, 'w2')?.map(({ mechanism, roles }) => [mechanism, roles])).toEqual([
        ['synonym', ['variant']],
        ['synonym', ['variant']],
      ]);
      // A field with the word and a word it starts states the whole word, not a word start.
      const shirt = yield* variantHits(variantSnapshot([]), 'shirt', typoFirst);
      expect(slotOf(shirt, 'p3')).toMatchObject([{ mechanism: 'direct', roles: ['variant'] }]);
      expect(slotOf(shirt, 'p3')?.[0]?.prefixRoles).toBeUndefined();
      // The title states the word; the typo on a Variant does not replace it.
      expect(slotOf(shirt, 'p4')).toMatchObject([{ mechanism: 'direct', roles: ['title'] }]);
    }),
  );

  it.effect('reads the Product text no more often under a reordered order than under the Core order', () =>
    Effect.gen(function* cost() {
      /** The Product vector of w1, counting every pass over it. */
      class CountedVector extends Map<string, readonly LexemePosition[]> {
        passes = 0;
        override [Symbol.iterator]() {
          this.passes += 1;
          return super[Symbol.iterator]();
        }
      }
      const passesUnder = (priorities: readonly CoreSearchTierMechanism[]) =>
        Effect.gen(function* passes() {
          const base = variantSnapshot([]);
          const full = new CountedVector(documentOf('w1').full);
          const counted = {
            ...base,
            documents: base.documents.map((document) =>
              document.resourceId === 'w1' ? { ...document, full } : document,
            ),
          };
          yield* variantHits(counted, 'wall holder', priorities);
          return full.passes;
        });
      expect(yield* passesUnder(typoFirst)).toBeLessThanOrEqual(yield* passesUnder(CORE_SEARCH_TIER_MECHANISMS));
    }),
  );

  it.effect('never states a more specific reason from text the caller may not see', () =>
    Effect.gen(function* hidden() {
      // The caller may not see the staff note: Variant b's word does not exist for it.
      const masked = variantSnapshot(['B']);
      for (const priorities of [CORE_SEARCH_TIER_MECHANISMS, typoFirst]) {
        const [slot] = slotOf(yield* variantHits(masked, 'shirt', priorities), 'p2') ?? [];
        expect(slot?.mechanism, priorities.join(' > ')).toBe('typo');
        expect(occurrenceFacts(slot)).toEqual(['p2-a-variant']);
      }
      // A caller who sees it is told the whole word under every order.
      const [seen] = slotOf(yield* variantHits(variantSnapshot([]), 'shirt', typoFirst), 'p2') ?? [];
      expect(seen?.mechanism).toBe('direct');
      expect(seen?.roles).toEqual(['note']);
    }),
  );
});

/*
 * The PostgreSQL read decides reasons from what its page and details statements return. Here a
 * transaction answers them as PostgreSQL would for the Variant corpus, so the decisions of
 * `readStructuredPage` are checked without a database; the differential test checks the
 * statements themselves.
 */
const dialect = new PgDialect();
const entryIdOf = (resourceId: string) =>
  `${String(variantProducts.findIndex((product) => product.id === resourceId) + 1).padStart(8, '0')}-0000-4000-8000-000000000000`;
/** A stored vector as the details statement returns it: positional lexemes in one segment. */
const vectorRow = (vector: LexemeVector | null) => ({
  base: 0,
  lexemes: [...(vector ?? [])].flatMap(([lexeme, positions]) =>
    positions.length === 0
      ? []
      : [[lexeme, positions.map(({ position }) => position), positions.map(({ weight }) => weight)]],
  ),
});
const roleIndex = (role: string) => variantProfile.roles.findIndex(({ key }) => key === role);
const triples = (spans: StructuredIndexDocument['roleSpans']) =>
  spans.flatMap(({ from, role, to }) => [roleIndex(role), from, to]);
/** The details row of a page hit whose evidence path is member `evidence`. */
const detailsRow = (resourceId: string, evidence: string) => {
  const document = documentOf(resourceId);
  const occurrences = document.occurrences ?? [];
  return {
    codeOccurrences: false,
    codePrefix: false,
    codes: [],
    document: [vectorRow(document.full)],
    documentSpans: triples(document.roleSpans),
    entryId: entryIdOf(resourceId),
    evidence: { bits: [], ordinal: document.members.find(({ key }) => key === evidence)?.ordinal ?? 0 },
    matchedMembers: [],
    members: document.members.map(({ key, lexemes, ordinal, roleSpans }) => ({
      bits: [],
      key,
      ordinal,
      spans: triples(roleSpans),
      vectors: [vectorRow(lexemes)],
    })),
    occurrenceRoles: [...new Set(occurrences.flatMap(({ target }) => (target.kind === 'field' ? [target.role] : [])))],
    occurrences: occurrences.flatMap(({ fact, grants, members, revision, target }, ordinal) =>
      target.kind === 'field'
        ? [
            {
              codeKind: null,
              codeState: null,
              codeTarget: null,
              codeValue: null,
              displayGranted: grants.display,
              fact,
              factRevision: revision,
              fieldLevel: target.level,
              fieldRole: target.role,
              fieldSlot: target.value,
              locale: null,
              locus: null,
              matchGranted: grants.match,
              memberFrom: members.from,
              memberTo: members.to,
              ordinal,
              positionFrom: target.from,
              positionTo: target.to,
              targetKind: 'field',
            },
          ]
        : [],
    ),
  };
};
const variantProjections = new Map(variantProducts.map((product) => [product.id, variantProjection(product)]));
/** The Core Search store's decoding of a hit's index row, for the Variant corpus. */
const decodeVariantRow = (row: StructuredHitDocumentRow) => {
  const projection = variantProjections.get(row.sourceResourceId);
  return projection === undefined ? Effect.die('No test projection') : Effect.succeed(projection);
};
interface StoredHit {
  readonly evidence: string;
  readonly resourceId: string;
  readonly tier: CoreSearchTierMechanism;
}
const isLexical = (mechanism: CoreSearchTierMechanism) =>
  CORE_SEARCH_LEXICAL_TIER_MECHANISMS.some((lexical) => lexical === mechanism);
/** The page of `query` as the PostgreSQL read decides it from statements answering `stored`. */
const postgresHits = (query: string, priorities: readonly CoreSearchTierMechanism[], stored: readonly StoredHit[]) =>
  Effect.gen(function* postgresPage() {
    const typoRows = [...variantSnapshot([]).typoTerms].map(([term, frequency]) => ({
      doc_frequency: frequency,
      term,
    }));
    const pageRow = {
      anchored: null,
      hits: stored.map(({ resourceId, tier }) => ({
        document: {
          bodyText: '',
          facetsJson: [],
          legalEntityId: null,
          projectionVersion: '1',
          sourceModuleKey: 'test.catalog',
          sourceResourceId: resourceId,
          sourceResourceType: 'test.catalog.product',
          tenantId,
          title: documentOf(resourceId).hit.title,
          writerModuleKey: 'test.discovery',
        },
        entryId: entryIdOf(resourceId),
        hidden: 0,
        metric: null,
        pinned: false,
        protected: false,
        textLevel: priorities.filter(isLexical).indexOf(tier),
        tierPosition: priorities.indexOf(tier),
      })),
      total: stored.length,
    };
    const answer = (text: string): readonly object[] => {
      if (text.includes('search_structured_typo_lookup')) {
        return typoRows;
      }
      if (text.includes(' as hits')) {
        return [pageRow];
      }
      if (text.includes(' as details')) {
        return [{ details: stored.map(({ evidence, resourceId }) => detailsRow(resourceId, evidence)) }];
      }
      return [];
    };
    const transaction: CoreTransaction = Object.assign(Object.create(null), {
      execute: (statement: SQL) => Effect.sync(() => answer(dialect.sqlToQuery(statement).sql)),
    });
    const result = yield* readStructuredPage(transaction, {
      binding: {
        fingerprint: coreSearchStructuredProfileFingerprint(variantProfile),
        lexicalScope,
        profile: variantProfile,
        slicePin: coreSearchStableJson(lexicalScope),
      },
      corpus: {
        activeRevision: '3',
        decodeDocument: decodeVariantRow,
        invalidationRevision: '1',
        kind: 'public',
      },
      lexicon,
      request: variantRequest(query, priorities),
      scope: operationalScope,
      structuredScope: {
        profileFingerprint: coreSearchStructuredProfileFingerprint(variantProfile),
        scopeId,
        tenantId,
      },
    });
    return result.page.hits;
  });

describe('the stated match reason the PostgreSQL read decides', () => {
  it.effect('states the whole word on a Variant the details read returned, not the typo of the evidence path', () =>
    Effect.gen(function* postgresVariants() {
      const [hit] = yield* postgresHits('shirt', typoFirst, [{ evidence: 'p1-a', resourceId: 'p1', tier: 'typo' }]);
      expect(hit?.tier).toBe('typo');
      const [slot] = hit?.slots ?? [];
      expect(slot?.mechanism).toBe('direct');
      expect(slot?.roles).toEqual(['variant']);
      expect(occurrenceFacts(slot)).toEqual(['p1-b-variant']);
      // As the in-memory store states it.
      const memory = (yield* variantHits(variantSnapshot([]), 'shirt', typoFirst)).find(
        (candidate) => id(candidate) === 'p1',
      );
      expect(hit?.slots).toEqual(memory?.slots);
    }),
  );

  it.effect('states an exact title only where the order ranks it below the hit, never from a key the tier denied', () =>
    Effect.gen(function* postgresExactTitle() {
      // Under the Core order the statement found the stored key unequal: the read must not decide otherwise.
      const [core] = yield* postgresHits('shirt', CORE_SEARCH_TIER_MECHANISMS, [
        { evidence: 'p4-a', resourceId: 'p4', tier: 'direct' },
      ]);
      expect(core?.tier).toBe('direct');
      expect(core === undefined ? undefined : coreSearchStructuredExactTitle(core)).toBe(false);
      // Ranked below direct, the equal title is stated as the exact title.
      const [lowered] = yield* postgresHits('shirt', exactBelowDirect, [
        { evidence: 'p4-a', resourceId: 'p4', tier: 'direct' },
      ]);
      expect(lowered?.exactTitle).toBe(true);
    }),
  );
});
