import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Schema } from 'effect';

import { validateMerchandising } from '../../src/configuration/merchandising/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { buildCoreQuery, discoveryRequestBinding } from '../../src/query/core-query.ts';
import type { BuildCoreQueryInput } from '../../src/query/core-query.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { resolveDiscoveryOrder, unavailableCoreQuery } from '../../src/query/order.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { observeGuestRefusal } from '../support/guest-refusal.ts';
import {
  QUERY_PARSE_OPTIONS,
  QueryInvalid,
  decodeFullSearch,
  decodeListing,
  decodeSuggestions,
} from '../../src/query/request.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const languageTag = 'en';
const price = 'listing-price';
const scope = Schema.decodeUnknownSync(
  ConfigurationScopeSchema,
  QUERY_PARSE_OPTIONS,
)({
  languageTag,
  storefrontAppId: 'tool-shop',
  tenantId,
});
const binding = { configGeneration: 'c1', laneId: 'lane1', lexiconRevision: 'l1', sealDigest: 'seal1' };
const brandRef = {
  moduleId: 'commerce.catalog',
  resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  resourceType: 'commerce.catalog.brand',
  tenantId,
} as const;
const catalogRef = <Kind extends string>(resourceType: Kind) => ({ ...brandRef, resourceType });
const categoryRef = catalogRef('commerce.catalog.product-category');
const definitionRef = catalogRef('commerce.catalog.attribute-definition');
const textValue = { kind: 'text', text: 'steel' } as const;
const axis = { definitionRef, kind: 'axis' } as const;
const descriptive = { definitionRef, kind: 'attribute' } as const;
const descriptiveTerms = (values: readonly string[]) => [{ facet: facetKeyOf(descriptive), kind: 'terms', values }];
const brandFilter = { key: { kind: 'brand' }, kind: 'terms', values: [{ brandRef, kind: 'brand' }] } as const;
const axisFilter = { key: axis, kind: 'terms', values: [textValue] } as const;
const emptyTerms = { counts: [], filters: [], metricFilters: [] } as const;
const noTerms = { kind: 'no-terms' } as const;
const plan = (query: string, policy: BuildCoreQueryInput['policy']) =>
  planLexical(query, { ...policy, lexicon: [], protectedIdentityTerms: [] }, { capability: { kind: 'not_installed' } });
const facetOptions = (kind: SearchOptions['facetSelections'][number]['key']['kind'], enabled: boolean) =>
  discoveryDefaultsV1.options.facetSelections.map((entry) => (entry.key.kind === kind ? { ...entry, enabled } : entry));
const pin = () =>
  validateMerchandising({
    rules: [
      {
        id: 'public-product',
        kind: 'PIN',
        position: 1,
        priority: 1,
        revision: '1',
        selector: { kind: 'PRODUCT', ref: catalogRef('commerce.catalog.product') },
      },
    ],
    tenantId,
  });

const terms = {
  counts: [{ facet: facetKeyOf({ kind: 'brand' }), kind: 'terms', limit: 10 }],
  filters: [brandFilter],
  metricFilters: [],
} as const;
const sku = 'SKU-001';
const fixture = Effect.fnUntraced(function* fixture(
  options: Partial<SearchOptions> = {},
  facets = 'include',
  selection: 'brand' | 'unfiltered' = 'brand',
): Effect.fn.Return<BuildCoreQueryInput, Effect.Error<ReturnType<typeof decodeListing> | ReturnType<typeof plan>>> {
  const request = { facets, languageTag, query: sku };
  const intent = yield* decodeListing(
    selection === 'brand' ? { ...request, filters: { brands: [brandRef] } } : request,
  );
  const policy = { options: { ...discoveryDefaultsV1.options, ...options }, scope };
  const lexicalPlan = yield* plan(sku, policy);
  return {
    binding,
    group: 'PRODUCTS',
    include: { matchedMembers: 3, total: true },
    intent,
    lexicalPlan,
    listingTerms: selection === 'brand' ? terms : { ...terms, filters: [] },
    metrics: { price },
    now: DateTime.makeUnsafe(1000),
    pageSize: 12,
    policy,
    profileFingerprint: 'a'.repeat(64),
    unit: {
      moduleId: 'commerce.catalog',
      projection: { projectionKey: 'discovery.products', sliceKey: 'tool-shop/en', writerModuleKey: 'commerce-search' },
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  };
});

const expectUnavailable = (error: Effect.Error<ReturnType<typeof buildCoreQuery>>) =>
  Effect.sync(() => expect(Schema.is(QueryUnavailable)(error)).toBe(true));

const sorts = ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC', 'PRICE_ASC', 'RATING'] as const;
const cases = [
  ['STRICT_COMPATIBILITY', 'MATCHING_SELECTIONS', 'strict', 'matching'],
  ['STRICT_COMPATIBILITY', 'PRODUCT_LEVEL', 'strict', 'all'],
  ['BROAD_PRODUCT', 'MATCHING_SELECTIONS', 'broad', 'matching'],
  ['BROAD_PRODUCT', 'PRODUCT_LEVEL', 'broad', 'all'],
] as const;

describe('Commerce structured query', () => {
  it.effect('selects explicit, then default, then relevance; rejects disabled and unsupported sorts', () =>
    Effect.gen(function* scenario() {
      const options = { ...discoveryDefaultsV1.options, allowedSorts: sorts, defaultSort: 'TITLE_DESC' } as const;
      const input = { hasTextEvidence: true, metrics: {}, options };
      expect(yield* resolveDiscoveryOrder({ ...input, explicitSort: 'TITLE_ASC' })).toMatchObject({
        order: { direction: 'asc', kind: 'name' },
      });
      expect(yield* resolveDiscoveryOrder(input)).toMatchObject({ order: { direction: 'desc', kind: 'name' } });
      expect(yield* resolveDiscoveryOrder({ ...input, explicitSort: 'RELEVANCE' })).toEqual({ sort: 'RELEVANCE' });
      const disabled = yield* fixture({ allowedSorts: ['RELEVANCE'], defaultSort: 'RELEVANCE' }, 'omit', 'unfiltered');
      const intent = yield* decodeListing({ languageTag, query: sku, sort: 'TITLE_ASC' });
      const invalid = yield* buildCoreQuery({ ...disabled, intent }).pipe(Effect.flip);
      expect(Schema.is(QueryInvalid)(invalid)).toBe(true);
      const { defaultSort: _defaultSort, ...withoutDefault } = options;
      expect(yield* resolveDiscoveryOrder({ ...input, options: withoutDefault })).toEqual({ sort: 'RELEVANCE' });
      const unsupported = yield* resolveDiscoveryOrder({ ...input, explicitSort: 'RATING' }).pipe(Effect.flip);
      expect(Schema.is(QueryInvalid)(unsupported)).toBe(true);
      const outage = yield* resolveDiscoveryOrder({ ...input, explicitSort: 'PRICE_ASC' }).pipe(Effect.flip);
      expect(Schema.is(QueryUnavailable)(outage)).toBe(true);
    }),
  );

  it.effect('names the refused sort site on the Guest timing record without changing the public failure', () =>
    Effect.gen(function* refusedSort() {
      const options = { ...discoveryDefaultsV1.options, allowedSorts: sorts, defaultSort: 'TITLE_DESC' } as const;
      const priceRefusal = yield* observeGuestRefusal(
        resolveDiscoveryOrder({ explicitSort: 'PRICE_ASC', hasTextEvidence: true, metrics: {}, options }),
      );
      expect(priceRefusal.refusal).toBe('PriceSortUnbound');
      expect(priceRefusal.failure).toEqual(unavailableCoreQuery());
      expect(JSON.stringify(priceRefusal.failure)).toBe(JSON.stringify(unavailableCoreQuery()));
      const availabilityOptions = { ...options, allowedSorts: [...sorts, 'AVAILABLE_FIRST'] } as const;
      const availabilityRefusal = yield* observeGuestRefusal(
        resolveDiscoveryOrder({
          explicitSort: 'AVAILABLE_FIRST',
          hasTextEvidence: true,
          metrics: {},
          options: availabilityOptions,
        }),
      );
      expect(availabilityRefusal.refusal).toBe('AvailabilitySortUnsupported');
      expect(availabilityRefusal.failure).toEqual(unavailableCoreQuery());
      expect(JSON.stringify(availabilityRefusal.failure)).toBe(JSON.stringify(unavailableCoreQuery()));
    }),
  );

  it.effect('names each core query refusal on the Guest timing record', () =>
    Effect.gen(function* coreQueryRefusals() {
      const availability = 'listing-availability';
      const availabilityInput = {
        ...(yield* fixture({ facetSelections: facetOptions('AVAILABILITY', true) })),
        metrics: { availability, price },
      } as const;
      const availabilityFilter = {
        kind: 'metric-range',
        metric: availability,
        min: { inclusive: true, value: '1' },
      } as const;
      const pinInput = yield* fixture();
      const merchandising = yield* pin();
      const browse = yield* decodeListing({ filters: { brands: [brandRef] }, languageTag });
      const browseInput = { ...pinInput, intent: browse, lexicalPlan: noTerms };
      const refusals = [
        [
          'AvailabilityFilterUnsupported',
          buildCoreQuery({ ...availabilityInput, listingTerms: { ...terms, metricFilters: [availabilityFilter] } }),
        ],
        [
          'AvailabilityCountUnsupported',
          buildCoreQuery({
            ...availabilityInput,
            listingTerms: { ...terms, counts: [{ buckets: ['1'], kind: 'metric-range', metric: availability }] },
          }),
        ],
        [
          'MetricCountUnsupported',
          buildCoreQuery({
            ...pinInput,
            listingTerms: { ...terms, counts: [{ buckets: ['1'], kind: 'metric-range', metric: 'unknown-metric' }] },
          }),
        ],
        [
          'MerchandisingUnavailable',
          buildCoreQuery({ ...pinInput, merchandising: { ...merchandising, tenantId: 'other-tenant' } }),
        ],
        ['RelevanceBrowseAdjusted', buildCoreQuery({ ...browseInput, merchandising })],
      ] as const;
      for (const [tag, effect] of refusals) {
        const observed = yield* observeGuestRefusal(effect);
        expect(observed.refusal).toBe(tag);
        expect(observed.failure).toEqual(unavailableCoreQuery());
      }
    }),
  );

  it.effect(
    'orders by price only a priced Retail answer that the storefront allows, never through a shared metric',
    () =>
      Effect.gen(function* scenario() {
        const priceSorts = { allowedSorts: ['RELEVANCE', 'PRICE_ASC', 'PRICE_DESC'] } as const;
        const textual = yield* decodeListing({ facets: 'include', languageTag, query: sku, sort: 'PRICE_DESC' });
        const allowed = yield* fixture(priceSorts, 'include', 'unfiltered');
        // The Guest and the unpriced Retail question have no price of their own, even where a price lane exists.
        for (const unpriced of [allowed, { ...allowed, retailPriced: false }]) {
          const guest = yield* buildCoreQuery({ ...unpriced, intent: textual }).pipe(Effect.flip);
          expect(Schema.is(QueryInvalid)(guest)).toBe(true);
        }
        const disallowed = yield* fixture({}, 'include', 'unfiltered');
        const refused = yield* buildCoreQuery({ ...disallowed, intent: textual, retailPriced: true }).pipe(Effect.flip);
        expect(Schema.is(QueryInvalid)(refused)).toBe(true);
        // Core only finds the complete answer: by relevance for a query, by name for a browse; Pricing orders it.
        const text = yield* buildCoreQuery({ ...allowed, intent: textual, retailPriced: true });
        expect(text.order).toMatchObject({ kind: 'relevance' });
        const browse = yield* decodeListing({
          facets: 'include',
          filters: { brands: [brandRef] },
          languageTag,
          sort: 'PRICE_ASC',
        });
        const browsing = yield* fixture(priceSorts);
        const browsed = yield* buildCoreQuery({
          ...browsing,
          intent: browse,
          lexicalPlan: noTerms,
          retailPriced: true,
        });
        expect(browsed.order).toEqual({ direction: 'asc', kind: 'name' });
      }),
  );

  it.effect('narrows by price only a priced Retail answer whose storefront offers the Price facet', () =>
    Effect.gen(function* scenario() {
      const intent = yield* decodeListing({
        filters: { brands: [brandRef], price: { max: '500', min: '150' } },
        languageTag,
        query: sku,
      });
      const offered = yield* fixture({ facetSelections: facetOptions('PRICE', true) });
      const page = yield* buildCoreQuery({ ...offered, intent, retailPriced: true });
      // Core never receives a customer's price range; the brand filter still applies.
      expect(page.filters).toHaveLength(1);
      for (const input of [
        { ...offered, intent },
        { ...(yield* fixture({ facetSelections: facetOptions('PRICE', false) })), intent, retailPriced: true },
      ]) {
        const refused = yield* buildCoreQuery(input).pipe(Effect.flip);
        expect(Schema.is(QueryInvalid)(refused)).toBe(true);
      }
    }),
  );

  it.effect.each(cases)(
    'passes %s / %s independently to Core',
    ([variantPolicy, priceAvailabilityPolicy, compatibility, members]) =>
      Effect.gen(function* scenario() {
        const input = yield* fixture({
          allowedSorts: sorts,
          defaultSort: 'PRICE_ASC',
          facetSelections: facetOptions('PRICE', true),
          priceAvailabilityPolicy,
          variantPolicy,
        });
        const page = yield* buildCoreQuery({
          ...input,
          listingTerms: {
            ...terms,
            counts: [...terms.counts, { buckets: ['200'], kind: 'metric-range', metric: price }],
          },
        });
        expect(page.codes).toEqual({ compatibility, prefix: true, probes: [sku] });
        expect(page.order).toMatchObject({ kind: 'metric', members, metric: price });
        expect(page.counts).toContainEqual({ buckets: ['200'], kind: 'metric-range', members, metric: price });
      }),
  );

  it.effect('keeps category browse predicates and resolves equal relevance without lexical evidence', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture();
      const categoryTerms = {
        ...emptyTerms,
        filters: [{ key: { kind: 'category' }, kind: 'terms', values: [{ categoryRef, kind: 'category' }] }],
      } as const;
      const filters = { categories: [categoryRef] };
      const intent = yield* decodeListing({ filters, languageTag });
      const browseInput = { ...input, intent, lexicalPlan: noTerms, listingTerms: categoryTerms };
      const browse = yield* buildCoreQuery(browseInput);
      expect(browse.codes).toBeUndefined();
      expect(browse.lexical).toBeUndefined();
      expect(browse.order).toEqual({ direction: 'asc', kind: 'name' });
      expect(browse.filters).toEqual([
        {
          facet: facetKeyOf({ kind: 'category' }),
          kind: 'terms',
          values: [facetTermOf({ categoryRef, kind: 'category' })],
        },
      ]);
      const policy = { ...input.policy, options: { ...input.policy.options, defaultSort: 'TITLE_DESC' } } as const;
      expect((yield* buildCoreQuery({ ...browseInput, policy })).order).toEqual({ direction: 'desc', kind: 'name' });
      const explicit = yield* decodeListing({ filters, languageTag, sort: 'RELEVANCE' });
      expect((yield* buildCoreQuery({ ...browseInput, intent: explicit, policy })).order).toEqual(browse.order);
      const merchandising = yield* pin();
      expect(
        Schema.is(QueryUnavailable)(yield* buildCoreQuery({ ...browseInput, merchandising }).pipe(Effect.flip)),
      ).toBe(true);
    }),
  );

  it.effect('requires one exact unit binding per measured selection across split filters', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture({
        facetSelections: [
          ...discoveryDefaultsV1.options.facetSelections,
          { enabled: true, key: { definitionRef, kind: 'DESCRIPTIVE_ATTRIBUTE' }, order: 6 },
        ],
      });
      const value = {
        amount: '12.5',
        kind: 'measurement' as const,
        unitRef: catalogRef('commerce.catalog.unit'),
      };
      const rev3 = { ...value, dimension: 'length', revision: CatalogRevisionNumberSchema.make(3) } as const;
      const rev4 = { ...rev3, revision: CatalogRevisionNumberSchema.make(4) };
      const filter = (...values: readonly (typeof rev3)[]) => ({ key: descriptive, kind: 'terms', values }) as const;
      const request = (values: readonly (typeof value)[]) =>
        decodeListing({ filters: { attributes: [{ definitionRef, values }] }, languageTag, query: sku });
      const intent = yield* request([value]);
      const read = (filters: readonly ReturnType<typeof filter>[], selected = intent) =>
        buildCoreQuery({ ...input, intent: selected, listingTerms: { ...emptyTerms, filters } });
      const rev3Equivalent = { ...rev3, amount: '12.50' } as const;
      expect((yield* read([filter(rev3Equivalent)])).filters).toEqual(descriptiveTerms([facetTermOf(rev3)]));
      expect((yield* read([filter(rev4)])).filters).toEqual(descriptiveTerms([facetTermOf(rev4)]));
      expect(facetTermOf(rev3)).not.toBe(facetTermOf(rev4));
      expect((yield* read([filter(rev3), filter(rev3Equivalent)])).filters).toEqual(
        descriptiveTerms([facetTermOf(rev3)]),
      );
      expect(Schema.is(QueryInvalid)(yield* read([filter(rev3, rev4)]).pipe(Effect.flip))).toBe(true);
      expect(Schema.is(QueryInvalid)(yield* read([filter(rev3), filter(rev4)]).pipe(Effect.flip))).toBe(true);

      const other = { ...rev4, amount: '13' } as const;
      const both = yield* request([value, { ...value, amount: other.amount }]);
      const merged = yield* read([filter(rev3, other)], both);
      expect(merged.filters).toEqual(descriptiveTerms(expect.arrayContaining([facetTermOf(rev3), facetTermOf(other)])));
      expect((yield* read([filter(rev3), filter(other)], both)).filters).toEqual(merged.filters);
    }),
  );

  it.effect('requires resolutions to preserve the decoded predicates and admitted tenant', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture();
      const attributes = [{ definitionRef, values: [textValue] }];
      const intent = yield* decodeListing({ filters: { attributes, brands: [brandRef] }, languageTag, query: sku });
      const listingTerms = { ...terms, filters: [brandFilter, axisFilter] };
      expect((yield* buildCoreQuery({ ...input, intent, listingTerms })).filters).toEqual([
        { facet: facetKeyOf(brandFilter.key), kind: 'terms', values: [facetTermOf(brandFilter.values[0])] },
        { facet: facetKeyOf(axis), kind: 'terms', values: [facetTermOf(textValue)] },
      ]);
      const otherValue = { ...textValue, text: 'wood' };
      const splitIntent = yield* decodeListing({
        filters: { attributes: [...attributes, { definitionRef, values: [otherValue] }], brands: [brandRef] },
        languageTag,
        query: sku,
      });
      const mergedTerms = {
        ...listingTerms,
        filters: [brandFilter, { ...axisFilter, values: [textValue, otherValue] }],
      };
      expect((yield* buildCoreQuery({ ...input, intent: splitIntent, listingTerms: mergedTerms })).filters).toEqual([
        { facet: facetKeyOf(brandFilter.key), kind: 'terms', values: [facetTermOf(brandFilter.values[0])] },
        { facet: facetKeyOf(axis), kind: 'terms', values: [facetTermOf(textValue), facetTermOf(otherValue)] },
      ]);
      expect(
        Schema.is(QueryInvalid)(
          yield* buildCoreQuery({ ...input, intent: splitIntent, listingTerms }).pipe(Effect.flip),
        ),
      ).toBe(true);
      const differentValue = { ...axisFilter, values: [otherValue] };
      const extraRange = {
        ...listingTerms,
        metricFilters: [{ kind: 'metric-range', max: { inclusive: true, value: '200' }, metric: price }],
      } as const;
      const mismatches = [
        { ...listingTerms, filters: [brandFilter] },
        { ...listingTerms, filters: [brandFilter, differentValue] },
        { ...listingTerms, filters: [...listingTerms.filters, differentValue] },
        extraRange,
      ];
      yield* Effect.forEach(
        mismatches,
        (resolved) =>
          buildCoreQuery({ ...input, intent, listingTerms: resolved }).pipe(
            Effect.flip,
            Effect.tap((error) => Effect.sync(() => expect(Schema.is(QueryInvalid)(error)).toBe(true))),
          ),
        { concurrency: 1, discard: true },
      );
      const foreign = { ...brandRef, tenantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
      const foreignIntent = yield* decodeListing({ filters: { brands: [foreign] }, languageTag, query: sku });
      const foreignTerms = {
        ...terms,
        filters: [{ ...brandFilter, values: [{ brandRef: foreign, kind: 'brand' }] }],
      } as const;
      expect(
        Schema.is(QueryInvalid)(
          yield* buildCoreQuery({ ...input, intent: foreignIntent, listingTerms: foreignTerms }).pipe(Effect.flip),
        ),
      ).toBe(true);
    }),
  );

  it.effect('requires empty predicates on both sides of a query-only listing', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture({}, 'omit', 'unfiltered');
      const page = yield* buildCoreQuery({ ...input, listingTerms: emptyTerms });
      expect(page.binding).toBe(discoveryRequestBinding(binding));
      expect(page.counts).toEqual([]);
      expect(page.filters).toEqual([]);
      const filtered = yield* fixture({}, 'omit');
      for (const mismatch of [
        { ...input, listingTerms: terms },
        { ...filtered, listingTerms: emptyTerms },
      ]) {
        expect(Schema.is(QueryInvalid)(yield* buildCoreQuery(mismatch).pipe(Effect.flip))).toBe(true);
      }
    }),
  );

  it.effect('gates selected and offered facets by their exact policy identity', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture();
      expect((yield* buildCoreQuery(input)).counts).toEqual(terms.counts);
      const disabled = {
        ...input.policy,
        options: { ...input.policy.options, facetSelections: facetOptions('BRAND', false) },
      };
      expect(Schema.is(QueryInvalid)(yield* buildCoreQuery({ ...input, policy: disabled }).pipe(Effect.flip))).toBe(
        true,
      );
      const unfiltered = yield* fixture({}, 'include', 'unfiltered');
      expect((yield* buildCoreQuery({ ...unfiltered, policy: disabled })).counts).toEqual([]);
      const withAttribute = yield* decodeListing({
        facets: 'include',
        filters: { attributes: [{ definitionRef, values: [textValue] }] },
        languageTag,
        query: sku,
      });
      const candidates = [axis, descriptive].map(
        (key) => ({ facet: facetKeyOf(key), kind: 'terms', limit: 10 }) as const,
      );
      const policyWith = (descriptiveEnabled: boolean) =>
        ({
          ...input.policy,
          options: {
            ...input.policy.options,
            facetSelections: [
              ...input.policy.options.facetSelections,
              { enabled: false, key: { definitionRef, kind: 'VARIANT_AXIS' }, order: 5 },
              ...(descriptiveEnabled
                ? [{ enabled: true, key: { definitionRef, kind: 'DESCRIPTIVE_ATTRIBUTE' }, order: 6 } as const]
                : []),
            ],
          },
        }) as const;
      const axisTerms = { ...emptyTerms, counts: candidates, filters: [axisFilter] };
      const descriptionTerms = { ...axisTerms, filters: [{ ...axisFilter, key: descriptive }] };
      expect(
        Schema.is(QueryInvalid)(
          yield* buildCoreQuery({
            ...input,
            intent: withAttribute,
            listingTerms: axisTerms,
            policy: policyWith(false),
          }).pipe(Effect.flip),
        ),
      ).toBe(true);
      expect(
        Schema.is(QueryInvalid)(
          yield* buildCoreQuery({
            ...input,
            intent: withAttribute,
            listingTerms: descriptionTerms,
            policy: policyWith(false),
          }).pipe(Effect.flip),
        ),
      ).toBe(true);
      const description = yield* buildCoreQuery({
        ...input,
        intent: withAttribute,
        listingTerms: descriptionTerms,
        policy: policyWith(true),
      });
      expect(description.counts).toEqual([candidates[1]]);
      expect(description.filters).toMatchObject([{ facet: facetKeyOf(descriptive) }]);
      const omitted = yield* fixture({}, 'omit');
      expect((yield* buildCoreQuery(omitted)).counts).toEqual([]);
    }),
  );

  it.effect.each(['MATCHING_SELECTIONS', 'PRODUCT_LEVEL'] as const)(
    'rejects scalar availability with %s members',
    (priceAvailabilityPolicy) =>
      Effect.gen(function* scenario() {
        const availability = 'listing-availability';
        const fixtureInput = yield* fixture({
          allowedSorts: [...sorts, 'AVAILABLE_FIRST'],
          facetSelections: facetOptions('AVAILABILITY', true),
          priceAvailabilityPolicy,
        });
        const input = { ...fixtureInput, metrics: { availability, price } };
        const availabilityFilter = {
          kind: 'metric-range',
          metric: availability,
          min: { inclusive: true, value: '1' },
        } as const;
        const priceMax = { kind: 'metric-range', max: { inclusive: true, value: '200' }, metric: price } as const;
        const candidates = [
          { ...terms, metricFilters: [availabilityFilter] },
          { ...terms, metricFilters: [priceMax, availabilityFilter] },
          { ...terms, counts: [{ buckets: ['1'], kind: 'metric-range', metric: availability }] },
        ] as const;
        yield* Effect.forEach(
          candidates,
          (listingTerms) => buildCoreQuery({ ...input, listingTerms }).pipe(Effect.flip, Effect.tap(expectUnavailable)),
          { concurrency: 1, discard: true },
        );
        // The published storefront contract offers no order whose metric has no installed owner.
        const refused = yield* decodeListing({
          filters: { brands: [brandRef] },
          languageTag,
          query: sku,
          sort: 'AVAILABLE_FIRST',
        }).pipe(Effect.flip);
        expect(Schema.is(QueryInvalid)(refused)).toBe(true);
      }),
  );

  it.effect('uses Product defaults for Full Search but not non-Product groups or suggestions', () =>
    Effect.gen(function* scenario() {
      const { listingTerms: _listingTerms, ...input } = yield* fixture({
        allowedSorts: sorts,
        defaultSort: 'TITLE_DESC',
      });
      const intent = yield* decodeFullSearch({ languageTag, query: sku });
      const merchandising = yield* pin();
      expect((yield* buildCoreQuery({ ...input, intent, merchandising })).order).toEqual({
        direction: 'desc',
        kind: 'name',
      });
      const categoryUnit = { ...input.unit, resourceType: categoryRef.resourceType };
      const categories = yield* buildCoreQuery({
        ...input,
        group: 'CATEGORIES',
        intent,
        merchandising,
        unit: categoryUnit,
      });
      expect(categories.order).toMatchObject({ adjustments: [], kind: 'relevance' });
      const suggestion = yield* decodeSuggestions({ languageTag, query: sku });
      expect((yield* buildCoreQuery({ ...input, intent: suggestion })).order.kind).toBe('relevance');
      const policy = { ...input.policy, options: { ...input.policy.options, defaultSort: 'PRICE_ASC' } } as const;
      expect(
        Schema.is(QueryUnavailable)(yield* buildCoreQuery({ ...input, intent, metrics: {}, policy }).pipe(Effect.flip)),
      ).toBe(true);
    }),
  );

  it.effect('rejects contradictory no-terms plans and retains tokenless exact probes', () =>
    Effect.gen(function* scenario() {
      const { listingTerms: _listingTerms, ...input } = yield* fixture();
      const intent = yield* decodeFullSearch({ languageTag, query: 'drill' });
      expect(
        Schema.is(QueryInvalid)(yield* buildCoreQuery({ ...input, intent, lexicalPlan: noTerms }).pipe(Effect.flip)),
      ).toBe(true);
      const lexicalPlan = yield* plan(intent.query, input.policy);
      expect((yield* buildCoreQuery({ ...input, intent, lexicalPlan })).lexical?.query).toBe(intent.query);
      const tokenless = yield* decodeFullSearch({ languageTag, query: './!?' });
      const exact = yield* buildCoreQuery({
        ...input,
        intent: tokenless,
        lexicalPlan: yield* plan(tokenless.query, input.policy),
      });
      expect(exact.lexical).toBeUndefined();
      expect(exact.codes?.probes).toEqual([tokenless.query]);
    }),
  );

  it.effect('answers a token Core cannot prepare only by its whole-input exact code probe, never by all', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture();
      // 129 code points in one token: one more than Core prepares, well inside the Catalog SKU domain.
      const longSku = `SKU-${'7'.repeat(125)}`;
      expect(longSku).toHaveLength(129);
      const intent = yield* decodeListing({ filters: { brands: [brandRef] }, languageTag, query: longSku });
      const lexicalPlan = yield* plan(longSku, input.policy);
      expect(lexicalPlan).toEqual({ kind: 'unrepresentable' });
      const exact = yield* buildCoreQuery({ ...input, intent, lexicalPlan });
      expect(exact.lexical).toBeUndefined();
      expect(exact.codes?.probes).toEqual([longSku]);
      expect(exact.filters).toEqual((yield* buildCoreQuery(input)).filters);
      // The other tokens of a multi-token input are not dropped: it is the whole input's exact probe.
      const spaced = `drill ${longSku}`;
      const multi = yield* buildCoreQuery({
        ...input,
        intent: yield* decodeListing({ filters: { brands: [brandRef] }, languageTag, query: spaced }),
        lexicalPlan: yield* plan(spaced, input.policy),
      });
      expect(multi.lexical).toBeUndefined();
      expect(multi.codes?.probes).toEqual([spaced.toUpperCase()]);
      // Without an exact code probe the input is invalid, never a browse of everything.
      const categoryUnit = { ...input.unit, resourceType: categoryRef.resourceType };
      const lexicalOnly = yield* buildCoreQuery({
        ...input,
        group: 'CATEGORIES',
        intent: yield* decodeFullSearch({ languageTag, query: longSku }),
        lexicalPlan,
        unit: categoryUnit,
      }).pipe(Effect.flip);
      expect(Schema.is(QueryInvalid)(lexicalOnly)).toBe(true);
      expect(Schema.is(QueryInvalid)(yield* buildCoreQuery({ ...input, lexicalPlan }).pipe(Effect.flip))).toBe(true);
    }),
  );

  it.effect('uses the projection facet encoder for merchandising and bypasses it outside relevance', () =>
    Effect.gen(function* scenario() {
      const input = yield* fixture();
      const lexicalPlan = yield* planLexical(
        sku,
        {
          ...input.policy,
          lexicon: [],
          protectedIdentityTerms: [],
        },
        { capability: { kind: 'not_installed' } },
      );
      const merchandising = yield* validateMerchandising({
        rules: [
          {
            amount: 10,
            id: 'public-brand',
            kind: 'BOOST',
            priority: 1,
            revision: '1',
            selector: { kind: 'BRAND', ref: brandRef },
          },
        ],
        tenantId,
      });
      const page = yield* buildCoreQuery({ ...input, lexicalPlan, merchandising });
      expect(page.lexical?.query).toBe(sku);
      expect(page.order).toMatchObject({
        adjustments: [
          {
            amount: 10,
            kind: 'boost',
            selector: {
              facet: facetKeyOf({ kind: 'brand' }),
              kind: 'term',
              value: facetTermOf({ brandRef, kind: 'brand' }),
            },
          },
        ],
        kind: 'relevance',
      });
      const intent = yield* decodeListing({
        filters: { brands: [brandRef] },
        languageTag,
        query: sku,
        sort: 'TITLE_ASC',
      });
      expect((yield* buildCoreQuery({ ...input, intent, lexicalPlan, merchandising })).order).toEqual({
        direction: 'asc',
        kind: 'name',
      });
    }),
  );

  it('binds all four revision inputs without delimiter ambiguity or truncation', () => {
    const digest = discoveryRequestBinding(binding);
    expect(digest.length).toBeLessThanOrEqual(300);
    expect(discoveryRequestBinding({ ...binding })).toBe(digest);
    expect(
      Object.keys(binding).every((key) => discoveryRequestBinding({ ...binding, [key]: 'x'.repeat(350) }) !== digest),
    ).toBe(true);
    expect(discoveryRequestBinding({ ...binding, configGeneration: 'a:b', lexiconRevision: 'c' })).not.toBe(
      discoveryRequestBinding({ ...binding, configGeneration: 'a', lexiconRevision: 'b:c' }),
    );
    const sharedPrefix = 'x'.repeat(300);
    expect(discoveryRequestBinding({ ...binding, configGeneration: `${sharedPrefix}a` })).not.toBe(
      discoveryRequestBinding({ ...binding, configGeneration: `${sharedPrefix}b` }),
    );
  });
});
