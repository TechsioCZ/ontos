import type { AccessDeclaration, OperationalScope } from '@app/core-runtime';
import { decideModuleStateAccess } from '@app/core-runtime';
import type { GateInput } from '@app/core-runtime/access/enforcement';
import { Context, DateTime, Effect, Exit, Layer, Redacted } from 'effect';

import type { ResourceRef, ShellSearchResponse } from '../../shared/browser-api.ts';
import type { ShellAccessDecision } from '../modules/shell-access-decisions.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type {
  OntosSearchRequest,
  ShellProviderDependencies,
  ShellSearchProviderHandler,
  ShellSearchProviderRequest,
} from './provider-contracts.ts';
import { compareSearchResults, decodeProviderResults, resultBelongsToProvider } from './provider-results.ts';
import { providerLegalEntityScope, searchProviders } from './providers.ts';
import type { SearchProvider } from './providers.ts';

const unavailable = (cause?: unknown) => new ShellProviderUnavailableError(cause === undefined ? {} : { cause });

const resourceKey = ({ moduleId, resourceId, resourceType }: ResourceRef): string =>
  `${moduleId}:${resourceType}:${resourceId}`;

/**
 * One contribution's own declaration as the one gate question (one entrypoint, one capability).
 * Every answer stays the gate's: ALLOWED, NEEDS_APPROVAL, DENIED or UNAVAILABLE — the Shell never
 * turns a missing declaration into an allow (O62).
 */
const contributionGate = (input: {
  readonly contribution: { readonly accessDeclaration?: AccessDeclaration };
  readonly legalEntityScope: GateInput['legalEntityScope'];
  readonly now: Date;
  readonly scope: OperationalScope;
}): GateInput => ({
  carrier: { accessDeclaration: input.contribution.accessDeclaration },
  legalEntityScope: input.legalEntityScope,
  now: input.now,
  scope: input.scope,
});

type OntosSearchArguments = readonly [dependencies: ShellProviderDependencies, gateway: ShellSearchProviderHandler];

export const makeOntosSearch = (...[dependencies, gateway]: OntosSearchArguments) => ({
  search: Effect.fn('OntosSearch.search')(function* ontosSearch(
    context: OperationalScope,
    request: OntosSearchRequest,
  ): Effect.fn.Return<ShellSearchResponse, ShellProviderUnavailableError> {
    const normalizedQuery = request.query.trim();
    if (normalizedQuery.length === 0) {
      return { partial: false, results: [] };
    }
    const catalog = yield* dependencies.catalog.pipe(Effect.mapError(unavailable));
    const providers = searchProviders(catalog);
    const moduleIds = [...new Set(providers.map(({ moduleId }) => moduleId))].toSorted();
    if (moduleIds.length === 0) {
      return { partial: false, results: [] };
    }
    const states = yield* dependencies.moduleStates
      .getTenantModuleStates(context.tenantId, moduleIds)
      .pipe(Effect.mapError(unavailable));
    const stateKeys = states.map(({ moduleKey }) => moduleKey);
    const moduleIdSet = new Set(moduleIds);
    if (new Set(stateKeys).size !== stateKeys.length || stateKeys.some((moduleId) => !moduleIdSet.has(moduleId))) {
      return yield* unavailable();
    }
    const stateByModule = new Map(states.map(({ moduleKey, state }) => [moduleKey, state]));
    const stateEligible = providers.filter(({ contribution, moduleId }) => {
      const state = stateByModule.get(moduleId);
      return state !== undefined && decideModuleStateAccess(state, contribution.entrypoint.access) === 'allow';
    });
    if (stateEligible.length === 0) {
      return { partial: false, results: [] };
    }
    const now = yield* DateTime.nowAsDate;
    // A provider that names record selectors is admitted through the LIST gate (R5b-4): the engine
    // answers a predicate instead of refusing `deny.target_required`, and the owner read applies its
    // own list gate to the rows. A scope-wide provider keeps the one batched engine snapshot (E-BATCH).
    const scopeWide: { readonly index: number; readonly provider: SearchProvider }[] = [];
    const recordScoped: { readonly index: number; readonly provider: SearchProvider }[] = [];
    for (const [index, provider] of stateEligible.entries()) {
      const target = (provider.contribution.accessDeclaration?.selectors.length ?? 0) === 0 ? scopeWide : recordScoped;
      target.push({ index, provider });
    }
    const batched = yield* dependencies.access.decideMany(
      scopeWide.map(({ provider }) =>
        contributionGate({
          contribution: provider.contribution,
          legalEntityScope: providerLegalEntityScope(provider),
          now,
          scope: context,
        }),
      ),
    );
    const listed = yield* Effect.forEach(
      recordScoped,
      ({ provider }) =>
        dependencies.access
          .list(
            contributionGate({
              contribution: provider.contribution,
              legalEntityScope: providerLegalEntityScope(provider),
              now,
              scope: context,
            }),
          )
          .pipe(Effect.map(({ decision }) => decision)),
      { concurrency: 1 },
    );
    const decisionByIndex = new Map<number, ShellAccessDecision>();
    for (const [position, { index }] of scopeWide.entries()) {
      const decision = batched[position];
      if (decision !== undefined) {
        decisionByIndex.set(index, decision);
      }
    }
    for (const [position, { index }] of recordScoped.entries()) {
      const decision = listed[position];
      if (decision !== undefined) {
        decisionByIndex.set(index, decision);
      }
    }
    if (
      decisionByIndex.size !== stateEligible.length ||
      [...decisionByIndex.values()].some(({ outcome }) => outcome === 'UNAVAILABLE')
    ) {
      return yield* unavailable();
    }
    const eligible = stateEligible.filter((_provider, index) => decisionByIndex.get(index)?.outcome === 'ALLOWED');
    if (eligible.length === 0) {
      return { partial: false, results: [] };
    }
    const releaseByModule = new Map(catalog.composition.modules.map((module) => [module.moduleId, module]));
    const attempts = yield* Effect.forEach(
      eligible,
      (provider) =>
        dependencies
          .issueAssertion({ appId: provider.appId, compositionRevision: catalog.composition.revision, context })
          .pipe(
            Effect.flatMap((authorization) => {
              const release = releaseByModule.get(provider.moduleId);
              if (release === undefined || release.deployment.appId !== provider.appId) {
                return Effect.fail(unavailable());
              }
              const requestFilters = new Set(provider.descriptor.requestFilters);
              const providerRequest: ShellSearchProviderRequest = {
                appId: provider.appId,
                authorization: Redacted.make(authorization),
                catalog,
                compositionRevision: catalog.composition.revision,
                contributionKey: provider.contribution.contributionKey,
                correlationId: context.correlationId,
                moduleId: provider.moduleId,
                query: normalizedQuery,
                release,
                resourceType: provider.descriptor.resourceType,
                searchKey: provider.contribution.searchKey,
              };
              const archiveFiltered =
                requestFilters.has('includeArchived') && request.includeArchived !== undefined
                  ? {
                      ...providerRequest,
                      includeArchived: request.includeArchived,
                    }
                  : providerRequest;
              const roleFiltered =
                requestFilters.has('role') && request.role !== undefined
                  ? { ...archiveFiltered, role: request.role }
                  : archiveFiltered;
              return gateway.search(roleFiltered);
            }),
            Effect.flatMap(decodeProviderResults),
            Effect.exit,
            Effect.map((result) => ({ provider, result })),
          ),
      { concurrency: 1 },
    );
    const succeeded = attempts.filter(({ result }) => Exit.isSuccess(result));
    if (succeeded.length === 0) {
      return yield* unavailable();
    }
    const candidates = succeeded.flatMap(({ provider, result }) =>
      Exit.isSuccess(result)
        ? result.value.flatMap((value) =>
            resultBelongsToProvider(context, provider, value) ? [{ provider, value }] : [],
          )
        : [],
    );
    const uniqueCandidates = [
      ...new Map(
        candidates.map(({ provider, value }) => [
          `${value.ref.tenantId ?? context.tenantId}:${resourceKey(value.ref)}`,
          { provider, value },
        ]),
      ).values(),
    ];
    // Every provider filters its own rows through the list predicate of its search read (O25), so a
    // result that reached the Shell is already the caller's to read: the Shell never re-checks rows.
    const results = uniqueCandidates.map(({ value }) => value).toSorted(compareSearchResults);
    return {
      partial: succeeded.length !== attempts.length,
      results,
    };
  }),
});

export class OntosSearchFactory extends Context.Service<
  OntosSearchFactory,
  { readonly create: typeof makeOntosSearch }
>()('@app/shell-super-app/api/ontos-search/service/OntosSearchFactory') {}

export const OntosSearchFactoryLive = Layer.succeed(OntosSearchFactory, {
  create: makeOntosSearch,
});
