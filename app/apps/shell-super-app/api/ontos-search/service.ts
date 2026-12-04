import type { AccessDeclaration, OperationalScope } from '@app/core-runtime';
import { decideModuleStateAccess } from '@app/core-runtime';
import type { GateInput } from '@app/core-runtime/access/enforcement';
import { Context, DateTime, Effect, Layer } from 'effect';

import type { ShellSearchResponse } from '../../shared/browser-api.ts';
import type { ShellAccessDecision } from '../modules/shell-access-decisions.ts';
import type { GovernedSearchGateway } from './governed-search/retrieval.ts';
import { GovernedSearchRegistry, runOntosGovernedSearch } from './governed-search/retrieval.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type { OntosSearchRequest, ShellProviderDependencies } from './provider-contracts.ts';
import { providerLegalEntityScope, searchProviders } from './providers.ts';
import type { SearchProvider } from './providers.ts';

const unavailable = () => new ShellProviderUnavailableError();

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

type OntosSearchArguments = readonly [dependencies: ShellProviderDependencies, gateway: GovernedSearchGateway];

export const makeOntosSearch = (...[dependencies, gateway]: OntosSearchArguments) => ({
  search: Effect.fn('OntosSearch.search')(function* ontosSearch(
    context: OperationalScope,
    request: OntosSearchRequest,
  ): Effect.fn.Return<ShellSearchResponse, ShellProviderUnavailableError> {
    const normalizedQuery = request.query.trim();
    if (normalizedQuery.length === 0 && request.includeArchived === undefined && request.role === undefined) {
      return { partial: false, results: [] };
    }
    const catalog = yield* dependencies.catalog.pipe(
      Effect.mapError((error) => new ShellProviderUnavailableError({ cause: { kind: error._tag } })),
    );
    const providers = searchProviders(catalog);
    const moduleIds = [...new Set(providers.map(({ moduleId }) => moduleId))].toSorted();
    if (moduleIds.length === 0) {
      return { partial: false, results: [] };
    }
    const states = yield* dependencies.moduleStates
      .getTenantModuleStates(context.tenantId, moduleIds)
      .pipe(Effect.mapError((error) => new ShellProviderUnavailableError({ cause: { kind: error._tag } })));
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
    const { response } = yield* runOntosGovernedSearch({
      catalog,
      context,
      issueAssertion: dependencies.issueAssertion,
      providers: eligible,
      request,
    }).pipe(Effect.provideContext(Context.make(GovernedSearchRegistry, gateway)));
    return response;
  }),
});

export class OntosSearchFactory extends Context.Service<
  OntosSearchFactory,
  { readonly create: typeof makeOntosSearch }
>()('@app/shell-super-app/api/ontos-search/service/OntosSearchFactory') {}

export const OntosSearchFactoryLive = Layer.succeed(OntosSearchFactory, { create: makeOntosSearch });
