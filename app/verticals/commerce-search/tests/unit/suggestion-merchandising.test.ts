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
import { validateMerchandising } from '../../src/configuration/merchandising/rules.ts';
import type { ValidatedMerchandisingRuleSet } from '../../src/configuration/merchandising/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import { buildCoreQuery } from '../../src/query/core-query.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { decodeFullSearch, decodeSuggestions } from '../../src/query/request.ts';
import type { MerchandisingRulesSchema } from '../../shared/configuration/merchandising.ts';

/**
 * I7 #1770 F10: Full Search and autocomplete use the same effective Product merchandising at relevance, each with its
 * own I6 limit. Both intents are compiled by the Product query builder exactly as the Full Search and suggestions
 * runners ask for them, and Core evaluates them over the same projected Products.
 */
const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const languageTag = 'cs';
const group = 'PRODUCTS';
const scopeId = '7';
const query = 'vrtacka';
const suggestionLimit = discoveryDefaultsV1.options.autocompleteLimits.products;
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
const lexicon = { identity, lookup: () => [] };
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'session:suggestion-merchandising',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'suggestion-merchandising',
};
const owner = { moduleId: 'commerce.catalog', resourceType: 'commerce.catalog.product', tenantId } as const;
const productId = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
/** Seven Products with the same title tie on score, so identity alone orders them before merchandising. */
const first = productId('1');
const second = productId('2');
const third = productId('3');
const fourth = productId('4');
const fifth = productId('5');
const sixth = productId('6');
const last = productId('7');
const matching = [first, second, third, fourth, fifth, sixth, last];
const unrelated = productId('9');
const sku = 'VR1234';
const skuProduct = productId('8');

interface Options {
  readonly merchandising: ValidatedMerchandisingRuleSet;
  readonly text: string;
}
interface Product {
  readonly code?: { readonly kind: 'sku'; readonly value: string };
  readonly id: string;
  readonly title: string;
}
const catalog: readonly Product[] = [
  ...matching.map((id) => ({ id, title: query })),
  { id: unrelated, title: 'Kladivo' },
];

/** Page size and totals as `runFullSearch` and `runSuggestions` request them through `productQueryInput`. */
const questions = {
  full: {
    decode: (text: string) => decodeFullSearch({ languageTag, query: text }),
    page: { include: { matchedMembers: 50, total: true }, pageSize: 24 },
  },
  suggestions: {
    decode: (text: string) => decodeSuggestions({ languageTag, query: text }),
    page: { include: { matchedMembers: 50, total: false }, pageSize: suggestionLimit },
  },
} as const;

const ask = Effect.fnUntraced(function* ask(
  asked: keyof typeof questions,
  products: readonly Product[],
  { merchandising, text }: Options,
) {
  const intent = yield* questions[asked].decode(text);
  const lexicalPlan = yield* planLexical(
    text,
    { ...policy, lexicon: [], protectedIdentityTerms: [] },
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
    ...questions[asked].page,
    intent,
    lexicalPlan,
    merchandising,
    metrics: {},
    now: DateTime.makeUnsafe(1000),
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
            fields: [{ role: discoveryFieldRole({ kind: 'PRODUCT_TITLE' }), text: title }],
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
  return { ids: page.hits.map((hit) => hit.document.ref.resourceId), order: request.order };
});

const rules = (drafts: typeof MerchandisingRulesSchema.Encoded) => validateMerchandising({ rules: drafts, tenantId });
/** The OntOS default: no active merchandising rule. */
const noRules = rules([]);
const both = Effect.fnUntraced(function* both(
  products: readonly Product[],
  merchandising: ValidatedMerchandisingRuleSet,
  text = query,
) {
  const options = { merchandising, text };
  return { full: yield* ask('full', products, options), suggestions: yield* ask('suggestions', products, options) };
});

const productSelector = (resourceId: string) => ({ kind: 'PRODUCT', ref: { ...owner, resourceId } }) as const;
const pin = (id: string, resourceId: string, position: number, priority: number) =>
  ({ id, kind: 'PIN', position, priority, revision: '1', selector: productSelector(resourceId) }) as const;
const scored = (kind: 'BOOST' | 'BURY', id: string, resourceId: string, priority: number) =>
  ({ amount: 1_000_000, id, kind, priority, revision: '1', selector: productSelector(resourceId) }) as const;

describe('Product suggestions follow merchandising like Full Search (#1770 I7-F10)', () => {
  it.effect('a Pin and a Boost reorder suggestions as the head of the same Full Search order', () =>
    Effect.gen(function* reorder() {
      const before = yield* both(catalog, yield* noRules);
      expect(before.full.ids).toEqual(matching);
      expect(before.suggestions.ids).toEqual(matching.slice(0, suggestionLimit));

      // The pinned and boosted Products both sit below the suggestion cut until merchandising moves them.
      const merchandising = yield* rules([pin('pin-last', last, 1, 2), scored('BOOST', 'boost-sixth', sixth, 1)]);
      const during = yield* both(catalog, merchandising);
      expect(during.suggestions.order).toEqual(during.full.order);
      expect(during.full.ids).toEqual([last, sixth, first, second, third, fourth, fifth]);
      expect(during.suggestions.ids).toEqual(during.full.ids.slice(0, suggestionLimit));
    }),
  );

  it.effect('a Bury pushes a Product out of the suggestions as it moves it to the end of Full Search', () =>
    Effect.gen(function* bury() {
      const rest = matching.slice(1);
      const merchandising = yield* rules([scored('BURY', 'bury-first', first, 1)]);
      const during = yield* both(catalog, merchandising);
      expect(during.full.ids).toEqual([...rest, first]);
      expect(during.suggestions.ids).toEqual(rest.slice(0, suggestionLimit));
    }),
  );

  it.effect('a Pin adds no suggestion for a Product the query does not match', () =>
    Effect.gen(function* membership() {
      const merchandising = yield* rules([
        pin('pin-unrelated', unrelated, 1, 2),
        scored('BOOST', 'boost', unrelated, 1),
      ]);
      const during = yield* both(catalog, merchandising);
      expect(during.full.ids).toEqual(matching);
      expect(during.suggestions.ids).toEqual(matching.slice(0, suggestionLimit));
    }),
  );

  it.effect('the exact current SKU stays the first suggestion although a Pin names another Product', () =>
    Effect.gen(function* protectedCode() {
      const products = [
        ...matching.map((id) => ({ id, title: sku })),
        { code: { kind: 'sku', value: sku }, id: skuProduct, title: 'Zinek' },
      ] as const;
      const merchandising = yield* rules([pin('pin-last', last, 1, 1)]);
      const during = yield* both(products, merchandising, sku);
      expect(during.full.ids.slice(0, 2)).toEqual([skuProduct, last]);
      expect(during.suggestions.ids).toEqual(during.full.ids.slice(0, suggestionLimit));
    }),
  );
});
