import { ReadHandlerUnavailable, ReadInputValidationError } from '@app/core-runtime';
import type { ReadPermissionDenied, ReadHandlerResult, ReadServiceFactory } from '@app/core-runtime';
import { readAnswer } from '@app/core-runtime/sdk/read';
import { Effect, Option, Schema } from 'effect';

import { CommerceSearchCapabilities } from '../src/capabilities/registry.ts';
import { configurationStorageCodecs } from '../src/configuration/lifecycle/operations.ts';
import { makeConfigurationRepository } from '../src/configuration/persistence/configuration-persistence.ts';
import { makeQueryConfigurationReads } from '../src/query/configuration.ts';
import type { EffectiveSearchConfiguration, QueryConfigurationReads } from '../src/query/configuration.ts';
import type { DiscoveryContext } from '../src/query/context.ts';
import type { DiscoveryFilter } from '../src/facets/model.ts';
import { unavailableCounts } from '../src/query/core-query.ts';
import type { DiscoveryListingTerms } from '../src/query/core-query.ts';
import { QueryUnavailable } from '../src/query/outcome.ts';
import type { DiscoveryResponse, QueryInvalid } from '../src/query/outcome.ts';
import { storefrontGroupRoutineReads } from '../src/query/group-readers.ts';
import type { GroupRoutineReads } from '../src/query/group-readers.ts';
import { makeSliceDirectory, makeStorefrontFenceReads } from '../src/query/slice-directory.ts';
import type { SliceDirectory, StorefrontFenceReads } from '../src/query/slice-directory.ts';
import type { StorefrontListingRequest } from '@app/commerce-search-contracts/domain/storefront-search';

const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const terms = 'terms';

/**
 * Plan inputs from installed sources only. Catalog identity terms come from the attested scope; no
 * price or availability capability is installed, so no metric is bound. An input without a source
 * fails closed instead of being invented.
 */
const resolveScopeTerms = Effect.fnUntraced(function* resolveScopeTerms(
  _discovery: DiscoveryContext,
  configuration: EffectiveSearchConfiguration,
) {
  const capabilities = yield* CommerceSearchCapabilities;
  const facts = Option.getOrUndefined(capabilities.scopeEvidence(configuration.scope));
  if (facts?.catalog === undefined) {
    return yield* unavailable();
  }
  const states = yield* capabilities.read;
  return {
    analyzer:
      facts.morphologyIdentity === undefined
        ? { capability: states['morphology.cs'] }
        : { capability: states['morphology.cs'], identity: facts.morphologyIdentity },
    metrics: {},
    protectedIdentityTerms: facts.catalog.protectedIdentityTerms,
  };
});

/**
 * Category and Brand predicates are the request's own refs; Core still checks them against the
 * enabled facet selections and the Tenant. Attribute predicates and the counts of enabled facets need
 * the lane's authorized facet dictionary or a metric source, which no installed source provides yet.
 * An Attribute predicate therefore fails closed; the counts are `unavailable`, and the listing still
 * answers its Products. With every facet disabled, `facets: 'include'` requests no count at all.
 */
const compileListingTerms = (request: StorefrontListingRequest, configuration: EffectiveSearchConfiguration) =>
  Effect.suspend(() => {
    const { attributes = [], brands = [], categories = [] } = request.filters ?? {};
    if (attributes.length > 0) {
      return Effect.fail(unavailable());
    }
    const countsRequested =
      request.facets === 'include' && configuration.options.facetSelections.some(({ enabled }) => enabled);
    const brandFilter: DiscoveryFilter = {
      key: { kind: 'brand' },
      kind: terms,
      values: brands.map((brandRef) => ({ brandRef, kind: 'brand' })),
    };
    const categoryFilter: DiscoveryFilter = {
      key: { kind: 'category' },
      kind: terms,
      values: categories.map((categoryRef) => ({ categoryRef, kind: 'category' })),
    };
    const listingTerms: DiscoveryListingTerms = {
      counts: countsRequested ? unavailableCounts : [],
      filters: [brandFilter, categoryFilter].filter(({ values }) => values.length > 0),
      metricFilters: [],
    };
    return Effect.succeed(listingTerms);
  });

/** Production options of the Product listing read; its public contract carries `total`. */
export const storefrontListingQueryOptions = (request: StorefrontListingRequest) => ({
  resolveTerms: (discovery: DiscoveryContext, configuration: EffectiveSearchConfiguration) =>
    resolveScopeTerms(discovery, configuration).pipe(
      Effect.flatMap((scopeTerms) =>
        compileListingTerms(request, configuration).pipe(
          Effect.map((listingTerms) => ({ ...scopeTerms, listingTerms })),
        ),
      ),
    ),
  total: true,
});

/** Production options of the Full Search read; its public contract carries `total`. */
export const storefrontFullSearchQueryOptions = { resolveTerms: resolveScopeTerms, total: true };

/** Production options of the suggestions read; suggestions never report a total. */
export const storefrontSuggestionsQueryOptions = { resolveTerms: resolveScopeTerms };

/**
 * The Search transaction services of the discovery pipeline: lane directory, configuration reads and the storefront
 * fast path's owner-function fence reads.
 */
export interface DiscoveryQueryServices {
  readonly configuration: QueryConfigurationReads;
  readonly directory: SliceDirectory;
  readonly groups?: GroupRoutineReads;
  readonly storefrontFence?: StorefrontFenceReads;
}

export const discoveryQueryServiceFactory: ReadServiceFactory<DiscoveryQueryServices> = (transaction, scope) =>
  Effect.sync(() => ({
    configuration: makeQueryConfigurationReads(
      makeConfigurationRepository(transaction, {
        codecs: configurationStorageCodecs,
        principalId: scope.principalId,
      }),
    ),
    directory: makeSliceDirectory(transaction),
    groups: storefrontGroupRoutineReads(transaction),
    storefrontFence: makeStorefrontFenceReads(transaction),
  }));

const resultCount = (response: DiscoveryResponse): number => {
  if (response.state === 'suggestions') {
    return response.groups.reduce((count, { hits }) => count + hits.length, 0);
  }
  if (response.state !== 'results') {
    return 0;
  }
  const groups = 'categories' in response ? [response.categories, response.content] : [];
  return groups.reduce(
    (count, group) => count + (group.state === 'ready' ? group.hits.length : 0),
    response.products.hits.length,
  );
};

/**
 * The public answer of a storefront read. Pipeline failures become the generated retryable 503 or
 * the 400 problem; their reasons never carry request text, refs, counts or stages.
 */
export const answerStorefrontQuery = <S extends Schema.Top, R>(
  query: Effect.Effect<
    DiscoveryResponse,
    QueryInvalid | InstanceType<typeof QueryUnavailable> | ReadPermissionDenied,
    R
  >,
  responseSchema: S,
): Effect.Effect<
  ReadHandlerResult<S['Type']>,
  ReadHandlerUnavailable | ReadInputValidationError | ReadPermissionDenied,
  R
> =>
  query.pipe(
    Effect.flatMap((response) =>
      Schema.is(responseSchema)(response) ? Effect.succeed(response) : Effect.fail(unavailable()),
    ),
    Effect.catchTags({
      QueryInvalid: () =>
        Effect.fail(
          new ReadInputValidationError({ code: 'read_input_invalid', reason: 'The search request is not valid' }),
        ),
      QueryUnavailable: () =>
        Effect.fail(
          new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason: 'Commerce Search is temporarily unavailable',
          }),
        ),
    }),
    Effect.map((response) => readAnswer(response, { resultCount: resultCount(response) })),
  );
