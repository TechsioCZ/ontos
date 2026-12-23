import { CoreSearchProjectionDocumentSchema, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import { buildStructuredIndexDocument } from '@app/core-runtime/search/structured/build';
import { compileStructuredQuery } from '@app/core-runtime/search/structured/compile';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { evaluateStructuredPage } from '@app/core-runtime/search/structured/evaluate';
import { countTypoTerms, typoIndexKeys } from '@app/core-runtime/search/structured/typo';
import { DateTime, Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import type { SearchTier } from '../../shared/configuration/policy.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { buildCoreQuery } from '../../src/query/core-query.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { decodeListing } from '../../src/query/request.ts';

// #1765 (I2 B): a Tenant may reorder the ordinary text tiers and change the class weights. Both move
// a hit in the relevance order; neither may change why the hit matched. The public text reason is
// read from exactly the hit's tier and its per-slot mechanism and field roles (j-consumer/evidence.ts
// structuredMatchEvidence), so these are what must stay the same.

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const languageTag = 'cs';
const group = 'PRODUCTS';
const scopeId = '7';
const scopeOf = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
  languageTag,
  storefrontAppId: 'tool-shop',
  tenantId,
});
const identity = Schema.decodeUnknownSync(MorphologyIdentitySchema)({
  analyzerId: 'czech-inflection',
  analyzerVersion: '1',
  dictionaryId: 'cs-fixture',
  dictionaryVersion: '1',
});
const forms = new Map([
  ['stena', [12]],
  ['stenu', [12]],
]);
const lexicon = { identity, lookup: (term: string) => forms.get(term) ?? [] };
const synonym = Schema.decodeUnknownSync(LexiconRuleSchema)({
  from: 'stena',
  kind: 'ONE_WAY',
  languageTag,
  revision: '1',
  ruleId: 'wall',
  to: ['zed'],
});
const principal = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'session:discovery-relevance-settings',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'discovery-relevance-settings',
};
const owner = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product', tenantId };
const titleRole = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
const descriptionRole = discoveryFieldRole({ kind: 'PRODUCT_DESCRIPTION' });
interface Product {
  readonly description?: string;
  readonly id: string;
  readonly sku?: string;
  readonly title: string;
}

/** One relevance page of `query` over `products` under the shipped defaults with `options` applied. */
const search = Effect.fnUntraced(function* search(
  query: string,
  products: readonly Product[],
  options: Partial<Pick<SearchOptions, 'classWeights' | 'tierOrder'>> = {},
) {
  const policy = { options: { ...discoveryDefaultsV1.options, ...options }, scope: scopeOf };
  const intent = yield* decodeListing({ languageTag, query });
  const lexicalPlan = yield* planLexical(
    query,
    { ...policy, lexicon: [synonym], protectedIdentityTerms: [] },
    { capability: commerceSearchCapabilityStates['morphology.cs'], identity },
  );
  const profile = yield* discoveryStructuredProfile({
    analyzer: { identity, kind: 'morphology' },
    group,
    language: languageTag,
    metrics: [],
    options: policy.options,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  const request = yield* buildCoreQuery({
    binding: { configGeneration: 'c1', laneId: 'lane1', lexiconRevision: 'l1', sealDigest: 'seal1' },
    group,
    include: { matchedMembers: 0, total: true },
    intent,
    lexicalPlan,
    listingTerms: { counts: [], filters: [], metricFilters: [] },
    metrics: {},
    now: DateTime.makeUnsafe(1000),
    pageSize: 12,
    policy,
    profileFingerprint,
    unit: {
      ...owner,
      projection: { projectionKey: 'discovery.products', sliceKey: 'tool-shop/cs', writerModuleKey: 'commerce-search' },
    },
  });
  if (!request.lexical) {
    throw new Error('Expected lexical competition for Product relevance');
  }
  const lexicalScope = request.lexical.request.scope;
  const binding = {
    fingerprint: profileFingerprint,
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  const documents = products.map(({ description, id, sku, title }) =>
    Result.getOrThrow(
      buildStructuredIndexDocument({
        binding,
        document: Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema)({
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '1',
          ref: { ...owner, resourceId: id },
          searchableText: [],
          sourceRevision: 'rev-1',
          structured: {
            codes: sku === undefined ? [] : [{ kind: 'sku', state: 'current', target: id, value: sku }],
            facets: [],
            fields: [
              { role: titleRole, text: title },
              ...(description === undefined ? [] : [{ role: descriptionRole, text: description }]),
            ],
            members: [],
            metrics: [],
          },
          title,
        }),
        keyIds: new Map(),
        lexicon,
      }),
    ),
  );
  const typoTerms = countTypoTerms(documents.map((document) => document.typoTerms));
  const compiled = yield* compileStructuredQuery({
    lexicalScope,
    lexicon,
    profile,
    request,
    scope: principal,
    scopeId,
    typo: {
      mode: 'public',
      source: {
        lookup: (keys) => {
          const requested = new Set(keys);
          return Effect.succeed(
            [...typoTerms]
              .filter(([term]) => typoIndexKeys(scopeId, term).some((key) => requested.has(key)))
              .map(([term, documentFrequency]) => ({ documentFrequency, term })),
          );
        },
      },
    },
  });
  const page = Result.getOrThrow(
    evaluateStructuredPage(
      { activeRevision: '3', documents, invalidationRevision: '1', profile, scopeId, typoTerms },
      compiled,
      request,
    ),
  );
  return page.hits.map((hit) => ({
    codeMatches: hit.codeMatches,
    id: hit.document.ref.resourceId,
    protected: hit.protected,
    reason: {
      slots: (hit.slots ?? []).map(({ mechanism, roles }) => ({ mechanism, roles })),
      tier: hit.tier ?? null,
    },
  }));
});

type Page = Effect.Success<ReturnType<typeof search>>;
const ids = (page: Page) => page.map(({ id }) => id);
/** Each hit's match reason by identity, independent of where the hit stands. */
const reasons = (page: Page) => new Map<string, Page[number]['reason']>(page.map(({ id, reason }) => [id, reason]));

const defaultTiers = discoveryDefaultsV1.options.tierOrder;
// Every ordinary text tier reversed; exact title, historical code and semantic-only stay where they are.
const reversedTiers: readonly SearchTier[] = [
  'exact_title',
  'typo',
  'synonym',
  'morphology',
  'direct',
  'historical_code',
  'semantic_only',
];

describe('Product discovery relevance settings (#1765)', () => {
  it.effect('a reordered tierOrder reorders ordinary text matches but keeps every match reason', () =>
    Effect.gen(function* reorderedTiers() {
      const products: readonly Product[] = [
        { id: 'direct', title: 'stena panel' },
        { id: 'morphology', title: 'stenu' },
        { id: 'synonym', title: 'zed' },
        { id: 'typo', title: 'stexa' },
      ];
      for (const rows of [products, products.toReversed()]) {
        const before = yield* search('stena', rows, { tierOrder: defaultTiers });
        const after = yield* search('stena', rows, { tierOrder: reversedTiers });
        expect(ids(before)).toEqual(['direct', 'morphology', 'synonym', 'typo']);
        expect(ids(after)).toEqual(['typo', 'synonym', 'morphology', 'direct']);
        expect(reasons(after)).toEqual(reasons(before));
        expect([...reasons(before)].map(([id, { slots, tier }]) => [id, tier, slots])).toEqual(
          ['direct', 'morphology', 'synonym', 'typo'].map((mechanism) => [
            mechanism,
            mechanism,
            [{ mechanism, roles: [titleRole] }],
          ]),
        );
      }
    }),
  );

  it.effect('changed class weights reorder title and description matches but keep every match reason', () =>
    Effect.gen(function* changedWeights() {
      const products: readonly Product[] = [
        { id: 'title', title: 'stena panel' },
        { description: 'stena panel', id: 'description', title: 'deska' },
      ];
      for (const rows of [products, products.toReversed()]) {
        const before = yield* search('stena', rows);
        const after = yield* search('stena', rows, { classWeights: { A: 100, B: 200, C: 400, D: 1000 } });
        expect(ids(before)).toEqual(['title', 'description']);
        expect(ids(after)).toEqual(['description', 'title']);
        expect(reasons(after)).toEqual(reasons(before));
        expect(reasons(before)).toEqual(
          new Map([
            ['title', { slots: [{ mechanism: 'direct', roles: [titleRole] }], tier: 'direct' }],
            ['description', { slots: [{ mechanism: 'direct', roles: [descriptionRole] }], tier: 'direct' }],
          ]),
        );
      }
    }),
  );

  it.effect('protects the current SKU above an exact title and a boosted description under custom priorities', () =>
    Effect.gen(function* protectedSku() {
      const query = 'AB1234';
      const rows = [
        { id: 'title', title: query },
        { description: query, id: 'description', title: 'panel' },
        { id: 'z', sku: query, title: 'deska' },
      ];
      for (const options of [{}, { classWeights: { A: 0, B: 0, C: 0, D: 1000 }, tierOrder: reversedTiers }]) {
        const page = yield* search(query, rows, options);
        expect(page).toHaveLength(3);
        expect(page[0]).toMatchObject({
          codeMatches: [{ kind: 'sku', state: 'current', target: 'z' }],
          id: 'z',
          protected: true,
        });
      }
    }),
  );

  it.effect('reordered tiers and changed weights together keep an exact title reason exact', () =>
    Effect.gen(function* exactTitle() {
      const products: readonly Product[] = [
        { id: 'exact', title: 'stena' },
        { id: 'direct', title: 'stena panel' },
        { description: 'stena', id: 'description', title: 'deska' },
      ];
      const before = yield* search('stena', products);
      const after = yield* search('stena', products, {
        classWeights: { A: 0, B: 0, C: 0, D: 1000 },
        tierOrder: reversedTiers,
      });
      expect(reasons(after)).toEqual(reasons(before));
      expect(reasons(before).get('exact')).toEqual({
        slots: [{ mechanism: 'direct', roles: [titleRole] }],
        tier: 'exact_title',
      });
    }),
  );
});
