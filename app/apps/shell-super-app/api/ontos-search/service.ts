import { CoreDatabase } from '@app/core-runtime/db/client';
import { DatabaseIdentityEnrollmentContext } from '@app/core-runtime';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { Context, Effect, Layer } from 'effect';

import type {
  OntosSearchRequest,
  OntosSearchResponse,
  OntosSearchSuggestionsResponse,
} from '../../shared/browser-api.ts';
import type { OntosSearchRequestRejected } from './contracts.ts';
import { OntosSearchCorpus } from './corpus.ts';
import type { OntosSearchCorpusService } from './corpus.ts';
import { pageOntosSearch, prepareOntosSearch, suggestOntosSearch } from './discovery.ts';
import type {
  OntosSearchAdmission,
  OntosSearchAdmissionDependencies,
  OntosSearchOperation,
  OntosSearchPageAdmission,
} from './discovery.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * The OntOS Search module as the Shell runs it, in the two sequential phases of its governed
 * `{ run }` read (`discovery.ts`): the admission, built from the services of the read's governed
 * transaction, and the page, over the module's own live corpus after that transaction ended. The
 * answer is the module's own response: the released hits, the exact total, the continuation and
 * the caller's coverage reports.
 */

/** The admission of one discovery request, bound to the governed transaction it was built in. */
export interface OntosSearchAdmissionService {
  readonly prepare: (
    operation: OntosSearchOperation,
    request: OntosSearchRequest,
  ) => Effect.Effect<OntosSearchAdmission, OntosSearchRequestRejected | ShellProviderUnavailableError>;
}

/** The pages of admitted discoveries over the live corpus; it holds no governed transaction. */
export interface OntosSearchPages {
  readonly page: (
    admission: OntosSearchPageAdmission,
  ) => Effect.Effect<OntosSearchResponse, OntosSearchRequestRejected | ShellProviderUnavailableError>;
  /** The typeahead answer of an admitted request over the same population, without total or continuation. */
  readonly suggest: (
    admission: OntosSearchPageAdmission,
  ) => Effect.Effect<OntosSearchSuggestionsResponse, OntosSearchRequestRejected | ShellProviderUnavailableError>;
}

type AdmissionArguments = readonly [dependencies: OntosSearchAdmissionDependencies];

export const makeOntosSearchAdmission = (...[dependencies]: AdmissionArguments): OntosSearchAdmissionService => ({
  prepare: (operation, request) => prepareOntosSearch(dependencies, operation, request),
});

type PagesArguments = readonly [corpus: OntosSearchCorpusService];

export const makeOntosSearchPages = (...[corpus]: PagesArguments): OntosSearchPages => ({
  page: (admission) => pageOntosSearch(corpus, admission),
  suggest: (admission) => suggestOntosSearch(corpus, admission),
});

/** The corpus of each tenant over the Core database; a tenant outside the Core domains has none. */
export const OntosSearchCorpusLive = Layer.effect(
  OntosSearchCorpus,
  Effect.gen(function* makeOntosSearchCorpus() {
    const database = yield* CoreDatabase;
    const enrollment = yield* DatabaseIdentityEnrollmentContext;
    return {
      forTenant: (tenantId: string) =>
        ontosSearchCorpusDeployment(tenantId).pipe(
          Effect.map((deployment) => makePostgresCoreSearchStaffCorpus(database, { ...deployment, enrollment })),
          Effect.mapError((failure) => new ShellProviderUnavailableError({ cause: { kind: failure._tag } })),
        ),
    };
  }),
);

export class OntosSearchFactory extends Context.Service<
  OntosSearchFactory,
  {
    readonly admission: (...[dependencies]: AdmissionArguments) => OntosSearchAdmissionService;
    readonly pages: OntosSearchPages;
  }
>()('@app/shell-super-app/api/ontos-search/service/OntosSearchFactory') {}

export const OntosSearchFactoryLive = Layer.effect(
  OntosSearchFactory,
  Effect.gen(function* makeOntosSearchFactory() {
    const corpus = yield* OntosSearchCorpus;
    return { admission: makeOntosSearchAdmission, pages: makeOntosSearchPages(corpus) };
  }),
);
