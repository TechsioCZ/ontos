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
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
import { validateMerchandising } from '../../src/configuration/merchandising/rules.ts';
import type { ValidatedMerchandisingRuleSet } from '../../src/configuration/merchandising/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { buildCoreQuery } from '../../src/query/core-query.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { decodeListing } from '../../src/query/request.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const languageTag = 'cs';
const group = 'PRODUCTS';
const scopeId = '7';
const policy = {
  options: discoveryDefaultsV1.options,
  scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag, storefrontAppId: 'tool-shop', tenantId }),
};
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
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'session:discovery-relevance',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'discovery-relevance',
};
const owner = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product', tenantId };
interface Product {
  readonly code?: { readonly kind: 'sku' | 'gtin'; readonly value: string };
  readonly id: string;
  readonly title: string;
}
const search = Effect.fnUntraced(function* search(
  query: string,
  products: readonly Product[],
  {
    fields,
    sort,
    ...ranking
  }: {
    readonly fields?: SearchOptions['fields'];
    readonly merchandising?: ValidatedMerchandisingRuleSet;
    readonly sort?: 'TITLE_ASC';
  } = {},
) {
  const searchPolicy = fields === undefined ? policy : { ...policy, options: { ...policy.options, fields } };
  const intent = yield* decodeListing(sort === undefined ? { languageTag, query } : { languageTag, query, sort });
  const lexicalPlan = yield* planLexical(
    query,
    { ...searchPolicy, lexicon: [synonym], protectedIdentityTerms: [] },
    { capability: commerceSearchCapabilityStates['morphology.cs'], identity },
  );
  const profile = yield* discoveryStructuredProfile({
    analyzer: { identity, kind: 'morphology' },
    group,
    language: languageTag,
    metrics: [],
    options: searchPolicy.options,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  const request = yield* buildCoreQuery({
    binding: { configGeneration: 'c1', laneId: 'lane1', lexiconRevision: 'l1', sealDigest: 'seal1' },
    group,
    include: { matchedMembers: 0, total: true },
    intent,
    lexicalPlan,
    listingTerms: { counts: [], filters: [], metricFilters: [] },
    ...ranking,
    metrics: {},
    now: DateTime.makeUnsafe(1000),
    pageSize: 12,
    policy: searchPolicy,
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
  const titleRole = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
  const indexesTitle = profile.roles.some(({ key }) => key === titleRole);
  const documents = products.map(({ code, id, title }) =>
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
            codes: code ? [{ ...code, state: 'current', target: id }] : [],
            facets: [],
            fields: indexesTitle ? [{ role: titleRole, text: title }] : [],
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
    scope,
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
    tier: hit.tier ?? null,
  }));
});

const ordinary = (id: string) => ({ codeMatches: [], id, protected: false, tier: 'exact_title' });

describe('Product discovery relevance', () => {
  for (const code of [
    { kind: 'sku', value: 'AB1234' },
    { kind: 'gtin', value: '4006381333931' },
  ] as const) {
    it.effect(`H5-R01: exact current ${code.kind} leads even an exact title unless explicitly sorted`, () =>
      Effect.gen(function* exactCode() {
        const products = [
          { id: 'a', title: code.value },
          { code, id: 'z', title: 'Zinc' },
        ];
        expect(yield* search(code.value, products)).toEqual([
          { codeMatches: [{ kind: code.kind, state: 'current', target: 'z' }], id: 'z', protected: true, tier: null },
          ordinary('a'),
        ]);
        expect((yield* search(code.value, products, { sort: 'TITLE_ASC' })).map((hit) => hit.id)).toEqual(['a', 'z']);
      }),
    );
  }
  it.effect('a maximal product BOOST reverses ordinary matches but leaves the exact current SKU first', () =>
    Effect.gen(function* protectedSku() {
      const query = 'AB1234';
      const first = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const second = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const sku = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const products: readonly Product[] = [
        { id: first, title: query },
        { id: second, title: query },
        { code: { kind: 'sku', value: query }, id: sku, title: 'Zinc' },
      ];
      const merchandising = yield* validateMerchandising({
        rules: [
          {
            amount: 1_000_000,
            id: 'boost-second',
            kind: 'BOOST',
            priority: 1,
            revision: '1',
            selector: { kind: 'PRODUCT', ref: { ...owner, resourceId: second } },
          },
        ],
        tenantId,
      });
      const protectedHit = {
        codeMatches: [{ kind: 'sku', state: 'current', target: sku }],
        id: sku,
        protected: true,
        tier: null,
      };
      expect(yield* search(query, products)).toEqual([protectedHit, ordinary(first), ordinary(second)]);
      expect(yield* search(query, products, { merchandising })).toEqual([
        protectedHit,
        ordinary(second),
        ordinary(first),
      ]);
    }),
  );
  it.effect('H5-R02: default tiers break equal scores by identity independently of input order', () =>
    Effect.gen(function* lexicalTiers() {
      const products = [
        { id: 'a', title: 'stena panel' },
        { id: 'b', title: 'stena panel' },
        { id: 'c', title: 'stenu' },
        { id: 'd', title: 'zed' },
        { id: 'e', title: 'stexa' },
        { id: 'f', title: 'stena' },
      ];
      for (const rows of [products, products.toReversed()]) {
        const hits = yield* search('stena', rows);
        expect(hits.map(({ id, tier }) => [id, tier])).toEqual([
          ['f', 'exact_title'],
          ['a', 'direct'],
          ['b', 'direct'],
          ['c', 'morphology'],
          ['d', 'synonym'],
          ['e', 'typo'],
        ]);
        expect((yield* search('stena', rows, { sort: 'TITLE_ASC' })).map((hit) => hit.id)).toEqual([
          'f',
          'a',
          'b',
          'c',
          'e',
          'd',
        ]);
      }
    }),
  );
  it.effect('keeps exact current codes searchable when every Product text field is off, with no text match', () =>
    Effect.gen(function* codeOnly() {
      const fields = discoveryDefaultsV1.options.fields.map((field) => ({ ...field, enabled: false }));
      const products = [
        { id: 'a', title: 'AB1234' },
        { code: { kind: 'sku' as const, value: 'AB1234' }, id: 'z', title: 'Zinc' },
      ];
      expect(yield* search('AB1234', products, { fields })).toEqual([
        { codeMatches: [{ kind: 'sku', state: 'current', target: 'z' }], id: 'z', protected: true, tier: null },
      ]);
      expect(yield* search('Zinc', products, { fields })).toEqual([]);
    }),
  );
});
