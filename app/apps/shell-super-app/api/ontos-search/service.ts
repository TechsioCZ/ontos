import { CoreDatabase } from '@app/core-runtime/db/client';
import { DatabaseIdentityEnrollmentContext } from '@app/core-runtime';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { Context, Effect, Layer, Option, Redacted, Ref } from 'effect';

import type {
  OntosSearchRequest,
  OntosSearchResponse,
  OntosSearchSuggestionsResponse,
} from '../../shared/browser-api.ts';
import type { OntosSearchRequestRejected } from './contracts.ts';
import { OntosSearchCorpus } from './corpus.ts';
import { OntosSearchOwnerGateway } from './owner-gateway.ts';
import type { OntosSearchCorpusService } from './corpus.ts';
import { ontosSearchRelease, pageOntosSearch, prepareOntosSearch, suggestOntosSearch } from './discovery.ts';
import type {
  OntosSearchAdmission,
  OntosSearchAdmissionDependencies,
  OntosSearchOperation,
  OntosSearchOwnerVisibility,
  OntosSearchPageAdmission,
  OntosSearchRelease,
} from './discovery.ts';
import type { ShellProviderAssertionIssuer } from '../modules/shell-resources.ts';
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

type PagesArguments = readonly [corpus: OntosSearchCorpusService, owners: OntosSearchOwnerVisibility];

export const makeOntosSearchPages = (...[corpus, owners]: PagesArguments): OntosSearchPages => ({
  page: (admission) => pageOntosSearch(corpus, owners, admission),
  suggest: (admission) => suggestOntosSearch(corpus, owners, admission),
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

/** The transaction-bound dependencies a host hands the factory; the release view is the factory's own. */
type FactoryAdmissionArguments = readonly [dependencies: Omit<OntosSearchAdmissionDependencies, 'release'>];

export class OntosSearchFactory extends Context.Service<
  OntosSearchFactory,
  {
    readonly admission: (...[dependencies]: FactoryAdmissionArguments) => OntosSearchAdmissionService;
    /** The pages over the live corpus, asking owners as the caller through the Shell's assertion issuer. */
    readonly pages: (issuer: ShellProviderAssertionIssuer) => OntosSearchPages;
  }
>()('@app/shell-super-app/api/ontos-search/service/OntosSearchFactory') {}

/** The release view of the latest composition revision asked for; another revision replaces it. */
interface KeptRelease {
  readonly compositionRevision: string;
  readonly release: OntosSearchRelease;
}

/**
 * The release view of each request's catalog, computed once per composition revision: every request of
 * one release shares its adoption and fingerprints instead of classifying the catalog again.
 */
const makeOntosSearchReleases = Effect.gen(function* makeReleases() {
  const kept = yield* Ref.make(Option.none<KeptRelease>());
  return Effect.fn('OntosSearch.releaseOf')(function* releaseOf(
    catalog: Parameters<OntosSearchAdmissionDependencies['release']>[0],
  ) {
    const { revision } = catalog.composition;
    const known = yield* Ref.get(kept);
    if (Option.isSome(known) && known.value.compositionRevision === revision) {
      return known.value.release;
    }
    const release = yield* ontosSearchRelease(catalog);
    yield* Ref.set(kept, Option.some({ compositionRevision: revision, release }));
    return release;
  });
});

export const OntosSearchFactoryLive = Layer.effect(
  OntosSearchFactory,
  Effect.gen(function* makeOntosSearchFactory() {
    const corpus = yield* OntosSearchCorpus;
    const gateway = yield* OntosSearchOwnerGateway;
    const release = yield* makeOntosSearchReleases;
    return {
      admission: (...[dependencies]: FactoryAdmissionArguments) =>
        makeOntosSearchAdmission({ ...dependencies, release }),
      // The owners' visibility reads as the searching caller: the caller's assertion for the owner
      // deployment at the admitted release, then the relayed question.
      pages: (issuer: ShellProviderAssertionIssuer) =>
        makeOntosSearchPages(corpus, {
          visible: ({ appId, compositionRevision, path, refs, scope }) =>
            issuer.issueAssertion({ appId, compositionRevision, context: scope }).pipe(
              Effect.flatMap((authorization) =>
                gateway.visible({
                  appId,
                  authorization: Redacted.make(authorization),
                  compositionRevision,
                  path,
                  refs,
                  scope,
                }),
              ),
            ),
        }),
    };
  }),
);
