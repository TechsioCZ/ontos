import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { validateCapabilityRequirements } from '../../src/capabilities/validation.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import {
  EffectivePolicyInvalid,
  ResolveEffectivePolicyInputSchema,
  SUGGESTION_LIMIT_MAXIMA,
  ValueOriginSchema,
  effectiveCapabilityRequirements,
  resolveEffectivePolicy,
} from '../../src/configuration/policy/effective.ts';
import {
  discoveryFieldRole,
  discoveryProfileFingerprint,
  discoveryStructuredProfile,
} from '../../src/configuration/policy/profile.ts';
import type { DiscoveryProfileInput } from '../../src/configuration/policy/profile.ts';
import {
  FacetSelectionKeySchema,
  FieldKeySchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../src/configuration/policy/schema.ts';
import type { SearchOptions, SearchOptionsPatch } from '../../src/configuration/policy/schema.ts';

const strict = { onExcessProperty: 'error' } as const;
const scope = { languageTag: 'cs', storefrontAppId: 'kitchen-shop', tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const revisionId = 'revision-7';
const definition = (resourceId = 'abcdefab-cdef-4abc-8abc-abcdefabcdef') => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.attribute-definition',
  tenantId: scope.tenantId,
});
const attribute = Schema.decodeUnknownSync(FieldKeySchema, strict)({ definitionRef: definition(), kind: 'ATTRIBUTE' });
const facet = Schema.decodeUnknownSync(
  FacetSelectionKeySchema,
  strict,
)({ definitionRef: definition(), kind: 'DESCRIPTIVE_ATTRIBUTE' });
const inputOf = (layers: readonly unknown[] = []) =>
  Schema.decodeUnknownEffect(
    ResolveEffectivePolicyInputSchema,
    strict,
  )({
    businessDefaults: discoveryDefaultsV1,
    revisionId,
    scope,
    section: { layers, schemaVersion: 1 },
  });
const resolve = (layers: readonly unknown[] = []) => inputOf(layers).pipe(Effect.flatMap(resolveEffectivePolicy));
const profileInput = (options: SearchOptions): DiscoveryProfileInput => ({
  analyzer: { kind: 'none' },
  group: 'PRODUCTS',
  language: 'cs',
  metrics: [],
  options,
});
const title = (options: SearchOptions) => options.fields.find(({ key }) => key.kind === 'PRODUCT_TITLE');

const orderedLayers = [
  { kind: 'TENANT', options: { classWeights: { A: 900 }, wordPrefixEnabled: false } },
  { kind: 'TENANT_LOCALE', languageTag: 'cs', options: { classWeights: { A: 800 } } },
  { kind: 'STOREFRONT', options: { classWeights: { A: 700 } }, storefrontAppId: scope.storefrontAppId },
  {
    kind: 'STOREFRONT_LOCALE',
    languageTag: 'cs',
    options: { classWeights: { A: 0 } },
    storefrontAppId: scope.storefrontAppId,
  },
];

describe('effective policy inheritance and provenance', () => {
  it.effect(
    'resolves defaults < TENANT < TENANT_LOCALE < STOREFRONT < STOREFRONT_LOCALE independently of input order',
    () =>
      Effect.gen(function* checkPolicy() {
        const policies = yield* Effect.forEach(
          [0, 1, 2, 3, 4],
          (count) => resolve(orderedLayers.slice(0, count).toReversed()),
          { concurrency: 1 },
        );
        expect(policies.map(({ options }) => options.classWeights.A)).toStrictEqual([1000, 900, 800, 700, 0]);
        const [defaults] = policies;
        const current = yield* Effect.fromNullishOr(policies.at(-1));
        expect(current.options.classWeights.B).toBe(400);
        expect(current.options.wordPrefixEnabled).toBe(false);
        const input = yield* inputOf(orderedLayers);
        expect(current.provenance.get('classWeights.A')).toStrictEqual({
          kind: 'STOREFRONT_LOCALE',
          layerKey: optionsLayerKey(yield* Effect.fromNullishOr(input.section.layers.at(-1))),
          revisionId,
        });
        expect(current.provenance.get('classWeights.B')).toStrictEqual({
          kind: 'ONTOS_DEFAULTS',
          version: discoveryDefaultsV1.version,
        });
        expect(current.provenance.get('wordPrefixEnabled')?.kind).toBe('TENANT');
        expect(defaults?.businessDefaultsVersion).toBe(discoveryDefaultsV1.version);
        expect([...current.provenance.values()].every(Schema.is(ValueOriginSchema))).toBe(true);
      }),
  );

  it.effect('removing an override restores its live parent, not a copied old value', () =>
    Effect.gen(function* checkPolicy() {
      const child = orderedLayers.slice(1);
      const inherited = yield* resolve([
        { kind: 'TENANT', options: { classWeights: { A: 111 } } },
        ...child.slice(0, 1),
      ]);
      const reset = yield* resolve([{ kind: 'TENANT', options: { classWeights: { A: 111 } } }]);
      expect(inherited.options.classWeights.A).toBe(800);
      expect(reset.options.classWeights.A).toBe(111);
      expect(reset.provenance.get('classWeights.A')?.kind).toBe('TENANT');
    }),
  );

  it.effect('ignores other storefronts and exact other locales, while preserving false and zero leaves', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        {
          kind: 'TENANT',
          options: { autocompleteLimits: { products: 0 }, fullSearch: { content: false }, typoBudgets: { long: 0 } },
        },
        { kind: 'TENANT_LOCALE', languageTag: 'en', options: { classWeights: { A: 9 } } },
        { kind: 'STOREFRONT', options: { fullSearch: { content: true } }, storefrontAppId: 'other-shop' },
        {
          kind: 'STOREFRONT_LOCALE',
          languageTag: 'cs-CZ',
          options: { typoBudgets: { long: 2 } },
          storefrontAppId: scope.storefrontAppId,
        },
      ]);
      expect(policy.options.autocompleteLimits).toStrictEqual({ categories: 2, content: 2, products: 0 });
      expect(policy.options.fullSearch).toStrictEqual({ categories: true, content: false, products: true });
      expect(policy.options.typoBudgets).toStrictEqual({ long: 0, medium: 1 });
      expect(policy.options.classWeights.A).toBe(1000);
    }),
  );

  it.effect('merges definition-backed and fixed fields and facets by identity and individual leaf', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            facetSelections: [{ enabled: true, key: facet, order: 10 }],
            fields: [
              { enabled: true, key: attribute, typo: false, weightClass: 'C' },
              { enabled: false, key: { kind: 'PRODUCT_TITLE' } },
            ],
          },
        },
        {
          kind: 'STOREFRONT',
          options: { facetSelections: [{ enabled: false, key: facet }], fields: [{ key: attribute, typo: true }] },
          storefrontAppId: scope.storefrontAppId,
        },
      ]);
      const field = yield* Effect.fromNullishOr(policy.options.fields.find(({ key }) => key.kind === 'ATTRIBUTE'));
      const selection = yield* Effect.fromNullishOr(
        policy.options.facetSelections.find(({ key }) => key.kind === 'DESCRIPTIVE_ATTRIBUTE'),
      );
      expect(field).toMatchObject({ enabled: true, typo: true, weightClass: 'C' });
      expect(selection).toMatchObject({ enabled: false, order: 10 });
      expect(title(policy.options)).toMatchObject({ enabled: false, typo: true, weightClass: 'A' });
      expect(policy.options.fields).toHaveLength(9);
      expect(policy.options.facetSelections).toHaveLength(6);
      expect(policy.provenance.get(`fields.${fieldKeyText(field.key)}.typo`)?.kind).toBe('STOREFRONT');
      expect(policy.provenance.get(`fields.${fieldKeyText(field.key)}.weightClass`)?.kind).toBe('TENANT');
      expect(policy.provenance.get(`facetSelections.${facetSelectionKeyText(selection.key)}.order`)?.kind).toBe(
        'TENANT',
      );
    }),
  );

  it.effect('inherits later parent weight and order edits under unchanged sparse storefront overrides', () =>
    Effect.gen(function* checkPolicy() {
      const storefront = {
        kind: 'STOREFRONT',
        options: { facetSelections: [{ enabled: false, key: facet }], fields: [{ key: attribute, typo: true }] },
        storefrontAppId: scope.storefrontAppId,
      };
      const policies = yield* Effect.forEach(
        [
          { order: 10, weightClass: 'C' },
          { order: 11, weightClass: 'D' },
        ],
        ({ order, weightClass }) =>
          resolve([
            {
              kind: 'TENANT',
              options: {
                facetSelections: [{ enabled: true, key: facet, order }],
                fields: [{ enabled: true, key: attribute, typo: false, weightClass }],
              },
            },
            storefront,
          ]),
      );
      expect(policies.map(({ options }) => options.fields.find(({ key }) => key.kind === 'ATTRIBUTE'))).toMatchObject([
        { enabled: true, typo: true, weightClass: 'C' },
        { enabled: true, typo: true, weightClass: 'D' },
      ]);
      expect(
        policies.map(({ options }) => options.facetSelections.find(({ key }) => key.kind === 'DESCRIPTIVE_ATTRIBUTE')),
      ).toMatchObject([
        { enabled: false, order: 10 },
        { enabled: false, order: 11 },
      ]);
    }),
  );

  it.effect('rejects an incomplete first definition introduction even if a later layer supplies missing leaves', () =>
    Effect.gen(function* checkPolicy() {
      const failure = yield* resolve([
        { kind: 'TENANT', options: { fields: [{ enabled: true, key: attribute }] } },
        {
          kind: 'STOREFRONT',
          options: { fields: [{ key: attribute, typo: true, weightClass: 'C' }] },
          storefrontAppId: scope.storefrontAppId,
        },
      ]).pipe(Effect.flip);
      expect(Schema.is(EffectivePolicyInvalid)(failure)).toBe(true);
      const facetFailure = yield* resolve([
        { kind: 'TENANT', options: { facetSelections: [{ enabled: true, key: facet }] } },
      ]).pipe(Effect.flip);
      expect(Schema.is(EffectivePolicyInvalid)(facetFailure)).toBe(true);
    }),
  );

  it.effect(
    'validates the final options, allowing coordinated facet swaps but rejecting collisions or invalid default sorts',
    () =>
      Effect.gen(function* checkPolicy() {
        const moved = yield* resolve([
          { kind: 'TENANT', options: { facetSelections: [{ key: { kind: 'BRAND' }, order: 0 }] } },
          {
            kind: 'STOREFRONT',
            options: { facetSelections: [{ key: { kind: 'CATEGORY' }, order: 1 }] },
            storefrontAppId: scope.storefrontAppId,
          },
        ]);
        expect(moved.options.facetSelections.map(({ order }) => order)).toStrictEqual([1, 0, 2, 3, 4]);
        const collision = yield* resolve([
          { kind: 'TENANT', options: { facetSelections: [{ key: { kind: 'BRAND' }, order: 0 }] } },
        ]).pipe(Effect.flip);
        const invalidSort = yield* resolve([{ kind: 'TENANT', options: { defaultSort: 'PRICE_ASC' } }]).pipe(
          Effect.flip,
        );
        expect(Schema.is(EffectivePolicyInvalid)(collision)).toBe(true);
        expect(Schema.is(EffectivePolicyInvalid)(invalidSort)).toBe(true);
      }),
  );

  it.effect('strictly decodes boundaries and rejects a foreign definition', () =>
    Effect.gen(function* checkPolicy() {
      const input = yield* inputOf();
      const malformed = { ...input, section: { ...input.section, extra: true } };
      const failure = yield* resolveEffectivePolicy(malformed).pipe(Effect.flip);
      expect(failure.reason).toBe('INVALID_INPUT');
      const foreign = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            fields: [
              {
                enabled: true,
                key: {
                  ...attribute,
                  definitionRef: { ...definition(), tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
                },
                typo: false,
                weightClass: 'D',
              },
            ],
          },
        },
      ]).pipe(Effect.flip);
      expect(Schema.is(EffectivePolicyInvalid)(foreign)).toBe(true);
    }),
  );
});

const problemsOf = (options: SearchOptionsPatch) =>
  resolve([{ kind: 'TENANT', options }]).pipe(
    Effect.flatMap(effectiveCapabilityRequirements),
    Effect.map(({ activationProblems }) => activationProblems),
  );

describe('effective policy readiness', () => {
  it.effect('keeps default groups on and reports missing owners rather than forcing them off', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve();
      const { requirements } = yield* effectiveCapabilityRequirements(policy);
      const validation = validateCapabilityRequirements(
        { ...commerceSearchCapabilityStates, 'content.publication': { kind: 'not_installed' } },
        requirements,
      );
      expect(policy.options.fullSearch).toStrictEqual({ categories: true, content: true, products: true });
      expect(requirements).toContainEqual({
        capability: 'catalog.category-public',
        path: ['fullSearch', 'categories'],
      });
      expect(requirements).toContainEqual({ capability: 'content.publication', path: ['fullSearch', 'content'] });
      expect(requirements).not.toContainEqual({ capability: 'semantic.text-embedding', path: ['semanticEnabled'] });
      expect(validation.outcome).toBe('BLOCKED');
      // The shipped registry installs every owner the shipped defaults need, listing prices included.
      expect(validateCapabilityRequirements(commerceSearchCapabilityStates, requirements)).toEqual({
        outcome: 'READY',
      });
    }),
  );

  it.effect('requires only enabled uses, commercial evidence and language-appropriate morphology', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            allowedSorts: ['RELEVANCE', 'PRICE_ASC', 'AVAILABLE_FIRST'],
            autocompleteEnabled: false,
            facetSelections: [{ enabled: false, key: { kind: 'CATEGORY' } }],
            fields: discoveryDefaultsV1.options.fields
              .filter(({ key }) => key.kind.startsWith('CONTENT_') || key.kind.startsWith('CATEGORY_'))
              .map(({ key }) => ({ enabled: false, key })),
            fullSearch: { categories: false, content: false },
            semanticEnabled: true,
          },
        },
      ]);
      const { problems, requirements } = yield* effectiveCapabilityRequirements(policy);
      expect(problems).toEqual([{ code: 'UNSUPPORTED_SORT', path: ['allowedSorts', 'AVAILABLE_FIRST'] }]);
      expect(
        requirements.some(
          ({ capability }) => capability === 'catalog.category-public' || capability === 'content.publication',
        ),
      ).toBe(false);
      expect(requirements).toContainEqual({ capability: 'pricing.listing-price', path: ['allowedSorts', 'PRICE_ASC'] });
      expect(requirements).toContainEqual({
        capability: 'availability.listing-availability',
        path: ['allowedSorts', 'AVAILABLE_FIRST'],
      });
      expect(requirements).toContainEqual({ capability: 'morphology.cs', path: ['morphologyEnabled'] });
      expect(requirements).toContainEqual({ capability: 'semantic.text-embedding', path: ['semanticEnabled'] });
      const { requirements: english } = yield* effectiveCapabilityRequirements({
        ...policy,
        scope: { ...policy.scope, languageTag: 'en' },
      });
      expect(english.some(({ capability }) => capability === 'morphology.cs')).toBe(false);
    }),
  );

  it.effect('requires MATCH and FACET independently for the same Catalog definition', () =>
    Effect.gen(function* checkPolicy() {
      const policies = yield* Effect.forEach([true, false], (enabled) =>
        resolve([
          {
            kind: 'TENANT',
            options: {
              facetSelections: [{ enabled: true, key: facet, order: 10 }],
              fields: [{ enabled, key: attribute, typo: false, weightClass: 'C' }],
            },
          },
        ]).pipe(Effect.flatMap(effectiveCapabilityRequirements)),
      );
      const match = policies[0]?.catalogUses.find(({ key }) => key.kind === 'ATTRIBUTE');
      const filter = policies[0]?.catalogUses.find(({ key }) => key.kind === 'DESCRIPTIVE_ATTRIBUTE');
      expect(match).toStrictEqual({
        key: attribute,
        path: ['fields', fieldKeyText(attribute), 'enabled'],
        use: 'MATCH',
      });
      expect(filter).toStrictEqual({
        key: facet,
        path: ['facetSelections', facetSelectionKeyText(facet), 'enabled'],
        use: 'FACET',
      });
      expect(policies[1]?.catalogUses).toStrictEqual(policies[0]?.catalogUses.filter((entry) => entry !== match));
      expect(policies[1]?.requirements).toContainEqual({
        capability: 'catalog.search-source',
        path: filter?.path,
      });
    }),
  );

  it.effect('activates group field and route requirements only for full search or enabled suggestions', () =>
    Effect.gen(function* checkPolicy() {
      const inherited = yield* resolve();
      const assess = (options: SearchOptionsPatch) => resolve([{ kind: 'TENANT', options }]);
      const dormantOptions = {
        autocompleteLimits: { categories: 0, content: 0 },
        fullSearch: { categories: false, content: false },
      };
      const dormant = yield* assess(dormantOptions);
      expect(dormant.options.fields).toStrictEqual(inherited.options.fields);
      expect([...dormant.provenance].filter(([path]) => path.startsWith('fields.'))).toStrictEqual(
        [...inherited.provenance].filter(([path]) => path.startsWith('fields.')),
      );
      const { catalogUses, requirements } = yield* effectiveCapabilityRequirements(dormant);
      const groupCapabilities = new Set(['catalog.category-public', 'content.publication']);
      expect(requirements.filter(({ capability }) => groupCapabilities.has(capability))).toStrictEqual([]);
      expect(catalogUses).toContainEqual({
        key: { kind: 'CATEGORY' },
        path: ['facetSelections', 'CATEGORY', 'enabled'],
        use: 'FACET',
      });
      expect(catalogUses).toContainEqual({
        key: { kind: 'CATEGORY_TITLE' },
        path: ['fields', 'CATEGORY_TITLE', 'enabled'],
        use: 'MATCH',
      });
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': { kind: 'not_installed' },
        'catalog.search-source': { adapterRevision: 'test', kind: 'installed' },
      } as const;
      const validation = validateCapabilityRequirements(states, requirements);
      expect(validation.outcome === 'BLOCKED' ? validation.problems : []).not.toContainEqual(
        expect.objectContaining({ capability: 'catalog.category-public' }),
      );
      const disabled = yield* assess({
        ...dormantOptions,
        autocompleteEnabled: false,
        autocompleteLimits: { categories: 1, content: 1 },
      });
      expect((yield* effectiveCapabilityRequirements(disabled)).requirements).toStrictEqual(requirements);
      yield* Effect.forEach(
        [
          { capability: 'catalog.category-public', field: 'CATEGORY_TITLE', group: 'categories' },
          { capability: 'content.publication', field: 'CONTENT_TITLE', group: 'content' },
        ],
        ({ capability, field, group }) =>
          Effect.gen(function* checkGroup() {
            const fullSearch = yield* assess({
              ...dormantOptions,
              fullSearch: { ...dormantOptions.fullSearch, [group]: true },
            }).pipe(Effect.flatMap(effectiveCapabilityRequirements));
            const autocomplete = yield* assess({
              ...dormantOptions,
              autocompleteLimits: { ...dormantOptions.autocompleteLimits, [group]: 1 },
            }).pipe(Effect.flatMap(effectiveCapabilityRequirements));
            expect(fullSearch.requirements).toContainEqual({ capability, path: ['fullSearch', group] });
            expect(autocomplete.requirements).toContainEqual({ capability, path: ['autocompleteLimits', group] });
            expect(fullSearch.requirements).toContainEqual({ capability, path: ['fields', field, 'enabled'] });
            expect(autocomplete.requirements).toContainEqual({ capability, path: ['fields', field, 'enabled'] });
          }),
      );
      // Catalog's public Category search never reads the description: enabling it is refused, Content text is accepted.
      const texts = yield* assess({
        fields: [
          { enabled: true, key: { kind: 'CATEGORY_DESCRIPTION' } },
          { enabled: true, key: { kind: 'CONTENT_TEXT' } },
        ],
      }).pipe(Effect.flatMap(effectiveCapabilityRequirements));
      expect(texts.problems).toEqual([
        { code: 'UNSUPPORTED_FIELD', path: ['fields', 'CATEGORY_DESCRIPTION', 'enabled'] },
      ]);
      const contentText = yield* assess({
        fields: [{ enabled: true, key: { kind: 'CONTENT_TEXT' } }],
      }).pipe(Effect.flatMap(effectiveCapabilityRequirements));
      expect(contentText.problems).toStrictEqual([]);
      expect(contentText.requirements).toContainEqual({
        capability: 'content.publication',
        path: ['fields', 'CONTENT_TEXT', 'enabled'],
      });
    }),
  );

  it.effect('accepts a Content group matched by its text alone', () =>
    Effect.gen(function* checkContentTextMatch() {
      const contentOnly = {
        autocompleteLimits: { categories: 0, content: 0 },
        fullSearch: { categories: false, content: true },
      } as const;
      const textOn = yield* problemsOf({
        ...contentOnly,
        fields: [
          { enabled: false, key: { kind: 'CONTENT_TITLE' } },
          { enabled: true, key: { kind: 'CONTENT_TEXT' } },
        ],
      });
      expect(textOn).not.toContainEqual({ code: 'UNMATCHABLE_GROUP', path: ['fullSearch', 'content'] });
      const textOff = yield* problemsOf({
        ...contentOnly,
        fields: [
          { enabled: false, key: { kind: 'CONTENT_TITLE' } },
          { enabled: false, key: { kind: 'CONTENT_TEXT' } },
        ],
      });
      expect(textOff).toStrictEqual([{ code: 'UNMATCHABLE_GROUP', path: ['fullSearch', 'content'] }]);
    }),
  );

  it.effect('requires pricing evidence for matching selections without commercial sorts or facets', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            allowedSorts: ['RELEVANCE'],
            facetSelections: ['PRICE', 'AVAILABILITY'].map((kind) => ({ enabled: false, key: { kind } })),
            priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
          },
        },
      ]);
      const { requirements } = yield* effectiveCapabilityRequirements(policy);
      const problem = {
        capability: 'pricing.listing-price',
        code: 'CAPABILITY_NOT_INSTALLED',
        path: ['priceAvailabilityPolicy'],
      };
      const notInstalled = validateCapabilityRequirements(
        { ...commerceSearchCapabilityStates, 'pricing.listing-price': { kind: 'not_installed' } },
        requirements,
      );
      expect(notInstalled.outcome === 'BLOCKED' ? notInstalled.problems : []).toContainEqual(problem);
      const installed = validateCapabilityRequirements(
        {
          ...commerceSearchCapabilityStates,
          'pricing.listing-price': { adapterRevision: 'test', kind: 'installed' },
        },
        requirements,
      );
      expect(installed.outcome === 'BLOCKED' ? installed.problems : []).not.toContainEqual(problem);
      expect(requirements.map(({ path }) => path)).toContainEqual(['priceAvailabilityPolicy']);
      expect(requirements).not.toContainEqual({
        capability: 'availability.listing-availability',
        path: ['priceAvailabilityPolicy'],
      });
    }),
  );

  it.effect('reports every unsupported sort alongside missing capabilities from the same policy', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            allowedSorts: ['PRICE_ASC', 'RATING', 'NEWEST'],
            defaultSort: 'PRICE_ASC',
            fullSearch: { content: true },
          },
        },
      ]);
      const { problems, requirements } = yield* effectiveCapabilityRequirements(policy);
      expect(problems).toStrictEqual([
        { code: 'UNSUPPORTED_SORT', path: ['allowedSorts', 'RATING'] },
        { code: 'UNSUPPORTED_SORT', path: ['allowedSorts', 'NEWEST'] },
      ]);
      const validation = validateCapabilityRequirements(
        {
          ...commerceSearchCapabilityStates,
          'content.publication': { kind: 'not_installed' },
          'pricing.listing-price': { kind: 'not_installed' },
        },
        requirements,
      );
      expect(validation.outcome === 'BLOCKED' ? validation.problems : []).toEqual(
        expect.arrayContaining([
          {
            capability: 'pricing.listing-price',
            code: 'CAPABILITY_NOT_INSTALLED',
            path: ['allowedSorts', 'PRICE_ASC'],
          },
          { capability: 'content.publication', code: 'CAPABILITY_NOT_INSTALLED', path: ['fullSearch', 'content'] },
        ]),
      );
    }),
  );
});

describe('effective policy combinations', () => {
  it.effect('refuses each route of a Category or Content group whose title is not matched', () =>
    Effect.gen(function* checkUnmatchableGroups() {
      const titlesOff = {
        fields: [
          { enabled: false, key: { kind: 'CATEGORY_TITLE' } },
          { enabled: false, key: { kind: 'CONTENT_TITLE' } },
        ],
      } as const;
      expect(yield* problemsOf(titlesOff)).toStrictEqual([
        { code: 'UNMATCHABLE_GROUP', path: ['fullSearch', 'categories'] },
        { code: 'UNMATCHABLE_GROUP', path: ['autocompleteLimits', 'categories'] },
        { code: 'UNMATCHABLE_GROUP', path: ['fullSearch', 'content'] },
        { code: 'UNMATCHABLE_GROUP', path: ['autocompleteLimits', 'content'] },
      ]);
      expect(
        yield* problemsOf({ ...titlesOff, autocompleteEnabled: false, fullSearch: { content: false } }),
      ).toStrictEqual([{ code: 'UNMATCHABLE_GROUP', path: ['fullSearch', 'categories'] }]);
      expect(
        yield* problemsOf({
          ...titlesOff,
          autocompleteLimits: { categories: 0, content: 0 },
          fullSearch: { categories: false, content: false },
        }),
      ).toStrictEqual([]);
    }),
  );

  it.effect('bounds every suggestion limit by its group, with the bounds totalling the verified maximum', () =>
    Effect.gen(function* checkSuggestionBounds() {
      expect(SUGGESTION_LIMIT_MAXIMA).toStrictEqual({ categories: 24, content: 24, products: 24 });
      expect(yield* problemsOf({ autocompleteLimits: { categories: 24, content: 24, products: 24 } })).toStrictEqual(
        [],
      );
      expect(yield* problemsOf({ autocompleteLimits: { categories: 25, content: 0, products: 1000 } })).toStrictEqual([
        { code: 'UNSUPPORTED_LIMIT', path: ['autocompleteLimits', 'categories'] },
        { code: 'UNSUPPORTED_LIMIT', path: ['autocompleteLimits', 'products'] },
      ]);
      expect(yield* problemsOf({ autocompleteLimits: { content: 25 } })).toStrictEqual([
        { code: 'UNSUPPORTED_LIMIT', path: ['autocompleteLimits', 'content'] },
      ]);
    }),
  );
});

describe('index-time discovery profile', () => {
  it.effect('changes fingerprint for enabled fields, weight classes and typo eligibility', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve();
      const input = profileInput(policy.options);
      const base = yield* discoveryProfileFingerprint(input);
      const fingerprints = yield* Effect.forEach(
        [{ enabled: false }, { weightClass: 'D' }, { typo: false }],
        (patch) =>
          resolve([{ kind: 'TENANT', options: { fields: [{ ...patch, key: { kind: 'PRODUCT_TITLE' } }] } }]).pipe(
            Effect.flatMap(({ options }) => discoveryProfileFingerprint(profileInput(options))),
          ),
        { concurrency: 1 },
      );
      expect(fingerprints).not.toContain(base);
      const profile = yield* discoveryStructuredProfile(input);
      expect(base).toBe(coreSearchStructuredProfileFingerprint(profile));
      expect(profile.roles[0]?.key).toBe('t');
      expect(profile.roles.map(({ key }) => key).toSorted()).toStrictEqual(['b', 'c', 'd', 't', 'v']);
    }),
  );

  it.effect('ignores query-time weights, tiers, switches, facets and sort, with no merchandising input', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve();
      const base = yield* discoveryProfileFingerprint(profileInput(policy.options));
      const changed = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            classWeights: { A: 0 },
            defaultSort: 'TITLE_DESC',
            facetSelections: [{ enabled: false, key: { kind: 'BRAND' } }],
            membershipMode: 'RANK_ONLY',
            morphologyEnabled: false,
            synonymsEnabled: false,
            tierOrder: policy.options.tierOrder.toReversed(),
            typoEnabled: false,
            wordPrefixEnabled: false,
          },
        },
      ]);
      const acceptsMerchandising: 'merchandising' extends keyof DiscoveryProfileInput ? true : false = false;
      expect(acceptsMerchandising).toBe(false);
      expect(yield* discoveryProfileFingerprint(profileInput(changed.options))).toBe(base);
      expect(
        yield* discoveryProfileFingerprint(
          profileInput({ ...policy.options, fields: policy.options.fields.toReversed() }),
        ),
      ).toBe(base);
    }),
  );

  it.effect('uses stable attribute roles and separate group profiles, and refuses truncated UUID collisions', () =>
    Effect.gen(function* checkPolicy() {
      const policy = yield* resolve([
        { kind: 'TENANT', options: { fields: [{ enabled: true, key: attribute, typo: false, weightClass: 'C' }] } },
      ]);
      const field = yield* Effect.fromNullishOr(policy.options.fields.find(({ key }) => key.kind === 'ATTRIBUTE'));
      expect(discoveryFieldRole(field.key)).toBe('a.abcdefabcdef');
      const category = yield* discoveryStructuredProfile({ ...profileInput(policy.options), group: 'CATEGORIES' });
      const content = yield* discoveryStructuredProfile({ ...profileInput(policy.options), group: 'CONTENT' });
      expect(category.roles.map(({ key }) => key)).toStrictEqual(['c']);
      expect(content.roles.map(({ key }) => key)).toStrictEqual(['t']);
      // A Category label indexes its connector words; both groups rank a leading title first while the title is on.
      expect(category.roles.map(({ connectorWords }) => connectorWords)).toStrictEqual([true]);
      expect([category.leadingTitle, content.leadingTitle]).toStrictEqual([true, true]);
      const products = yield* discoveryStructuredProfile(profileInput(policy.options));
      expect(products.leadingTitle).toBeUndefined();
      expect(products.roles.some(({ connectorWords }) => connectorWords !== undefined)).toBe(false);
      const collision = yield* resolve([
        {
          kind: 'TENANT',
          options: {
            fields: [
              { enabled: true, key: attribute, typo: false, weightClass: 'C' },
              {
                enabled: true,
                key: { ...attribute, definitionRef: definition('abcdefab-cdef-4abc-8abc-000000000000') },
                typo: false,
                weightClass: 'C',
              },
            ],
          },
        },
      ]).pipe(
        Effect.flatMap(({ options }) => discoveryStructuredProfile(profileInput(options))),
        Effect.flip,
      );
      expect(Schema.is(EffectivePolicyInvalid)(collision)).toBe(true);
    }),
  );
});
