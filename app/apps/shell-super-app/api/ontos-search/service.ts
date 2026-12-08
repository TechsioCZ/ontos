import { Context, Effect, Layer } from 'effect';

import type { OntosSearchRequest, OntosSearchRequestRejected, OntosSearchResponse } from './contracts.ts';
import { OntosSearchCorpus } from './corpus.ts';
import { discoverOntosSearch } from './discovery.ts';
import type { OntosSearchDependencies, OntosSearchOperation } from './discovery.ts';
import type { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * The OntOS Search module as the Shell runs it: one discovery (`discovery.ts`) per governed read.
 * The answer the governed read returns is the module's own response: the released hits, the exact
 * total, the continuation and every coverage report, so a caller sees which unit is blocked, exact
 * lookup only, not ready or needs a company, and why.
 */

/** What the Shell's governed read hands the module for one request; the corpus is the module's own. */
export type OntosSearchShellDependencies = Omit<OntosSearchDependencies, 'corpus'>;

/** The module as its governed read runs it: one discovery per request, at the read's trusted time. */
export interface OntosSearch {
  readonly search: (
    operation: OntosSearchOperation,
    request: OntosSearchRequest,
  ) => Effect.Effect<OntosSearchResponse, OntosSearchRequestRejected | ShellProviderUnavailableError>;
}

type OntosSearchArguments = readonly [dependencies: OntosSearchDependencies];

export const makeOntosSearch = (...[dependencies]: OntosSearchArguments): OntosSearch => ({
  search: (operation, request) => discoverOntosSearch(dependencies, operation, request),
});

type OntosSearchShellArguments = readonly [dependencies: OntosSearchShellDependencies];

export class OntosSearchFactory extends Context.Service<
  OntosSearchFactory,
  { readonly create: (...[dependencies]: OntosSearchShellArguments) => OntosSearch }
>()('@app/shell-super-app/api/ontos-search/service/OntosSearchFactory') {}

export const OntosSearchFactoryLive = Layer.effect(
  OntosSearchFactory,
  Effect.gen(function* makeOntosSearchFactory() {
    const corpus = yield* OntosSearchCorpus;
    return {
      create: (...[dependencies]: OntosSearchShellArguments) => makeOntosSearch({ ...dependencies, corpus }),
    };
  }),
);
