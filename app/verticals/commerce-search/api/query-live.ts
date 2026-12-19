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
import { resolveLaneListing } from '../src/query/listing-facets.ts';
import type { ReadLaneFacets } from '../src/query/listing-facets.ts';
import type { SignedInSelectionDenied } from '../shared/domain/signed-in-selection-denied.ts';
import { QueryUnavailable } from '../src/query/outcome.ts';
import type { DiscoveryResponse, QueryInvalid } from '../src/query/outcome.ts';
import { storefrontGroupRoutineReads } from '../src/query/group-readers.ts';
import type { GroupHitChecks, GroupRoutineReads } from '../src/query/group-readers.ts';
import { makeGroupHitChecks } from '../src/query/group-hit-checks.ts';
import { makeReleasedPopulationReader } from '../src/query/released-population.ts';
import type { ReleasedPopulationReader } from '../src/query/released-population.ts';
import { makeSliceDirectory, makeStorefrontFenceReads } from '../src/query/slice-directory.ts';
import type { SliceDirectory, StorefrontFenceReads } from '../src/query/slice-directory.ts';
import type { StorefrontListingRequest } from '@app/commerce-search-contracts/domain/storefront-search';

const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });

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

/** Defer predicates and counts until the pipeline has validated and opened the serving lane. */
export const storefrontListingQueryOptions = (request: StorefrontListingRequest) => ({
  resolveTerms: (discovery: DiscoveryContext, configuration: EffectiveSearchConfiguration) =>
    resolveScopeTerms(discovery, configuration).pipe(
      Effect.map((terms) => ({
        ...terms,
        resolveListing: (read: ReadLaneFacets) => resolveLaneListing(request, configuration, read),
      })),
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
  readonly groupHits?: GroupHitChecks;
  readonly groups?: GroupRoutineReads;
  readonly releasedPopulation?: ReleasedPopulationReader;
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
    groupHits: makeGroupHitChecks(transaction),
    groups: storefrontGroupRoutineReads(transaction),
    releasedPopulation: makeReleasedPopulationReader(transaction),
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
 * the 400 problem; their reasons never carry request text, refs, counts or stages. Customer Context's denial of the
 * selected Retail profile passes as the read's one declared domain refusal.
 */
export const answerStorefrontQuery = <S extends Schema.Top, R>(
  query: Effect.Effect<
    DiscoveryResponse,
    QueryInvalid | InstanceType<typeof QueryUnavailable> | ReadPermissionDenied | SignedInSelectionDenied,
    R
  >,
  responseSchema: S,
): Effect.Effect<
  ReadHandlerResult<S['Type']>,
  ReadHandlerUnavailable | ReadInputValidationError | ReadPermissionDenied | SignedInSelectionDenied,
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
