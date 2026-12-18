import { CatalogSearchCodeSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { DiscoveryProductHitSchema } from '@app/commerce-search-contracts/domain/discovery-result';
import { CoreSearchProjectionDocumentSchema, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { coreSearchDocumentOccurrences } from '@app/core-runtime/search/foundation/contracts';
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
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import {
  discoveryCodeFactSource,
  discoveryCodeTarget,
  discoveryMemberKey,
  discoveryTextFactSource,
} from '../../src/projection/document/evidence.ts';
import { buildCoreQuery } from '../../src/query/core-query.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { explainProduct, publicReasons } from '../../src/query/listing.ts';
import { decodeFullSearch } from '../../src/query/request.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const languageTag = 'cs';
const group = 'PRODUCTS';
const scopeId = '7';
const revision = 'b'.repeat(64);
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
    authContextRef: 'session:preview-explain',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'preview-explain',
};
const productRef = (digit: string) =>
  Schema.decodeUnknownSync(DiscoveryProductHitSchema.fields.identity.fields.productRef)({
    moduleId: 'commerce.catalog',
    resourceId: `d2600000-0000-4000-8000-00000000000${digit}`,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: 'd2600000-0000-4000-8000-0000000000f1',
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
const sku = 'AB1234';
const code = Schema.decodeUnknownSync(CatalogSearchCodeSchema)({
  _tag: 'CURRENT_SKU',
  comparisonKey: sku,
  displayCode: sku,
  sourceRevision: 1,
  target: { kind: 'VARIANT', variantRef },
  uses: ['DISPLAY', 'MATCH', 'LOOKUP'],
});
const member = discoveryMemberKey(variantRef, ['DISPLAY', 'MATCH']);

interface Product {
  readonly code?: true;
  readonly description?: string;
  readonly digit: string;
  readonly title: string;
}
const textField = (
  owner: ReturnType<typeof productRef>,
  field: 'PRODUCT_DESCRIPTION' | 'PRODUCT_TITLE',
  text: string,
) => ({
  role: discoveryFieldRole({ kind: field }),
  source: discoveryTextFactSource({ field, grants: [['DISPLAY', 'MATCH']], locale: languageTag, owner, revision: 1 }),
  text,
});

/** The storefront's own lexical plan, Core query, Core index and Core evaluation, then Explain over that page. */
const explain = Effect.fnUntraced(function* explain(query: string, products: readonly Product[], pin?: string) {
  const intent = yield* decodeFullSearch({ languageTag, query });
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
  const merchandising =
    pin === undefined
      ? undefined
      : yield* validateMerchandising({
          rules: [
            {
              id: 'pin-first',
              kind: 'PIN',
              position: 1,
              priority: 1,
              revision: '1',
              selector: { kind: 'PRODUCT', ref: productRef(pin) },
            },
          ],
          tenantId,
        });
  const input = {
    binding: { configGeneration: 'c1', laneId: 'lane1', lexiconRevision: 'l1', sealDigest: 'seal1' },
    group,
    include: { matchedMembers: 0, total: true },
    intent,
    lexicalPlan,
    metrics: {},
    now: DateTime.makeUnsafe(1000),
    pageSize: 24,
    policy,
    profileFingerprint,
    unit: {
      moduleId: 'commerce.catalog',
      projection: { projectionKey: 'discovery.products', sliceKey: 'tool-shop/cs', writerModuleKey: 'commerce-search' },
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  } as const;
  const request = yield* buildCoreQuery(merchandising === undefined ? input : { ...input, merchandising });
  const lexicalScope = request.lexical?.request.scope;
  if (lexicalScope === undefined || lexicalPlan.kind !== 'lexical') {
    throw new Error('Expected a lexical query');
  }
  const binding = {
    fingerprint: profileFingerprint,
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
  const documents = products.map(({ code: coded, description, digit, title }) => {
    const ref = productRef(digit);
    const document = Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema)({
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref,
      searchableText: [],
      sourceRevision: revision,
      structured: {
        codes:
          coded === undefined
            ? []
            : [
                {
                  kind: 'sku',
                  member,
                  source: discoveryCodeFactSource(code, member),
                  state: 'current',
                  target: discoveryCodeTarget(true, code.target),
                  value: sku,
                },
              ],
        facets: [],
        fields: [
          textField(ref, 'PRODUCT_TITLE', title),
          ...(description === undefined ? [] : [textField(ref, 'PRODUCT_DESCRIPTION', description)]),
        ],
        members: coded === undefined ? [] : [{ facets: [], fields: [], key: member, metrics: [] }],
        metrics: [],
      },
      title,
    });
    const index = Result.getOrThrow(buildStructuredIndexDocument({ binding, document, keyIds: new Map(), lexicon }));
    // As Core's stores do: the occurrence rows of the fact sources the document declares.
    return document.structured === undefined
      ? index
      : { ...index, occurrences: coreSearchDocumentOccurrences(document.structured, profile) };
  });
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
  const { hits } = Result.getOrThrow(
    evaluateStructuredPage(
      { activeRevision: '3', documents, invalidationRevision: '1', profile, scopeId, typoTerms },
      compiled,
      request,
    ),
  );
  const { slots } = lexicalPlan.request;
  const productRefs = hits.map(({ document }) => productRef(document.ref.resourceId.slice(-1)));
  return {
    of: (target: ReturnType<typeof productRef>) => explainProduct(hits, { query, slots }, productRefs, target),
    storefrontReasons: hits.map(
      (hit) =>
        publicReasons(
          hit,
          slots.map(({ id }) => id),
        ).reasons,
    ),
  };
});

const text = (field: 'PRODUCT_DESCRIPTION' | 'PRODUCT_TITLE', mechanism: string) =>
  ({ field, kind: 'text', mechanism }) as const;

describe('Explain of a preview answer', () => {
  it.effect('names, per query word, the field and match kind Core decided for each hit', () =>
    Effect.gen(function* kinds() {
      const page = yield* explain('stena', [
        { digit: '1', title: 'stena' },
        { digit: '2', title: 'stena panel' },
        { digit: '3', title: 'stenu' },
        { digit: '4', title: 'zed' },
        { digit: '5', title: 'stexa' },
        { digit: '6', title: 'stenarium' },
      ]);
      const expected = [
        ['1', 'exact_title'],
        ['2', 'direct'],
        // Core ranks a word prefix in the direct tier; its slot evidence tells the prefix apart.
        ['6', 'prefix'],
        ['3', 'morphology'],
        ['4', 'synonym'],
        ['5', 'typo'],
      ] as const;
      for (const [index, [digit, mechanism]] of expected.entries()) {
        expect(page.of(productRef(digit))).toEqual({
          kind: 'in_answer',
          matches: [{ queryTerms: ['stena'], reason: text('PRODUCT_TITLE', mechanism) }],
          pinned: false,
          position: index + 1,
        });
      }
    }),
  );

  it.effect('maps each query word to the field it matched and states the same reasons as the storefront', () =>
    Effect.gen(function* words() {
      const page = yield* explain('stena panel', [
        { description: 'panel', digit: '1', title: 'stena' },
        { digit: '2', title: 'stena panel' },
      ]);
      const first = page.of(productRef('1'));
      const second = page.of(productRef('2'));
      expect(first).toEqual({
        kind: 'in_answer',
        matches: [
          { queryTerms: ['stena'], reason: text('PRODUCT_TITLE', 'direct') },
          { queryTerms: ['panel'], reason: text('PRODUCT_DESCRIPTION', 'direct') },
        ],
        pinned: false,
        position: 2,
      });
      expect(second).toEqual({
        kind: 'in_answer',
        matches: [{ queryTerms: ['stena', 'panel'], reason: text('PRODUCT_TITLE', 'exact_title') }],
        pinned: false,
        position: 1,
      });
      expect([second, first].map((hit) => hit.kind === 'in_answer' && hit.matches.map(({ reason }) => reason))).toEqual(
        page.storefrontReasons,
      );
    }),
  );

  it.effect('says prefix only for the field the query word starts, and direct for the field it equals', () =>
    Effect.gen(function* prefixPerField() {
      const page = yield* explain('sten', [
        { description: 'sten', digit: '1', title: 'stenarium' },
        { digit: '2', title: 'stenarium' },
      ]);
      expect(page.of(productRef('1'))).toEqual({
        kind: 'in_answer',
        matches: [
          { queryTerms: ['sten'], reason: text('PRODUCT_TITLE', 'prefix') },
          { queryTerms: ['sten'], reason: text('PRODUCT_DESCRIPTION', 'direct') },
        ],
        pinned: false,
        position: 1,
      });
      expect(page.of(productRef('2'))).toMatchObject({
        matches: [{ queryTerms: ['sten'], reason: text('PRODUCT_TITLE', 'prefix') }],
      });
      expect(
        [page.of(productRef('1')), page.of(productRef('2'))].map(
          (hit) => hit.kind === 'in_answer' && hit.matches.map(({ reason }) => reason),
        ),
      ).toEqual(page.storefrontReasons);
    }),
  );

  it.effect('states a current code with the whole typed input it was probed by and a pin Core applied', () =>
    Effect.gen(function* orderReasons() {
      // Typed in lower case: the reason names what the staff member typed, not the indexed code.
      const coded = yield* explain(sku.toLowerCase(), [
        { digit: '1', title: sku },
        { code: true, digit: '2', title: 'Zinc' },
      ]);
      expect(coded.of(productRef('2'))).toEqual({
        kind: 'in_answer',
        matches: [
          {
            queryTerms: [sku.toLowerCase()],
            reason: { codeKind: 'sku', kind: 'current_code', target: { kind: 'variant', variantRef } },
          },
        ],
        pinned: false,
        position: 1,
      });
      const pinned = yield* explain(
        'stena',
        [
          { digit: '1', title: 'stena' },
          { digit: '2', title: 'stexa' },
        ],
        '2',
      );
      expect(pinned.of(productRef('2'))).toMatchObject({ kind: 'in_answer', pinned: true, position: 1 });
      expect(pinned.of(productRef('1'))).toMatchObject({ kind: 'in_answer', pinned: false, position: 2 });
    }),
  );

  it.effect('answers the same for every Product outside the page, whatever it is', () =>
    Effect.gen(function* outside() {
      const page = yield* explain('stena', [
        { digit: '1', title: 'stena' },
        { digit: '2', title: 'zinc' },
      ]);
      // An unmatched Product, an unknown one and one of another tenant are all simply not in the answer.
      const foreign = { ...productRef('1'), tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
      expect([page.of(productRef('2')), page.of(productRef('9')), page.of(foreign)]).toEqual([
        { kind: 'not_in_answer' },
        { kind: 'not_in_answer' },
        { kind: 'not_in_answer' },
      ]);
    }),
  );
});
