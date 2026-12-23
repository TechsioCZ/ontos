import type {
  CounterpartyCoverageBuildRequest,
  CounterpartyCoverageBuildResponse,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import { executeSealCounterpartyDiscoveryCoverageWithAuthorization } from '@app/assortment-contracts/seal-counterparty-discovery-coverage/client';
import { MAX_B2B_DISCOVERY_COUNTERPARTIES_PAGE } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import type {
  B2bDiscoveryCounterpartiesAnswer,
  B2bDiscoveryCounterpartiesQuestion,
} from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import { executeB2bDiscoveryCounterpartiesWithAuthorization } from '@app/commerce-customer-context-contracts/b2b-discovery-counterparties/client';
import type { B2bDiscoverySliceBasisResponse } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import { executeB2bDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis/client';
import type { CoreSearchProjectionUnavailable, OutboxWorkerHandlerContext } from '@app/core-runtime';
import { Context, Effect, Layer } from 'effect';

import { governedDiscoveryCall } from './clients.ts';
import type { DiscoveryBuildDelivery } from './clients.ts';
import { discoveryBuildDestinations } from './requirements.ts';

import type {
  CounterpartyBasisObservation,
  EnrolledCounterpartiesObservation,
  SkippedCounterparty,
} from '../slice/planner.ts';

type Unavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;

/** The B2B tuple whose basis Customer Context attests. Tenant and seller come from the verified workload. */
export interface CounterpartyBasisRequest {
  readonly channel: 'B2B';
  readonly languageTag: string;
  readonly marketId: string;
  readonly storefrontAppId: string;
}

/**
 * The owner reads one verified runner delivery needs to keep one index per company. Every read runs under the
 * delivery's seller-scoped workload authority, exactly like the Guest build reads; a failure is unavailable and
 * proves nothing.
 *
 * - `sliceBasis`: Customer Context's B2B slice basis of one tuple (storefront, Market, language on channel B2B).
 * - `enrolledCounterparties`: Customer Context's complete set of Counterparties enrolled for B2B discovery on one
 *   storefront, every page read at one enrolment generation. A changed generation while paging, a malformed page or
 *   an outage is `UNAVAILABLE`, never a shorter list.
 * - `coverage`: Assortment's protected Counterparty coverage build (BEGIN, PAGE, SEAL, STATUS) for one company.
 */
export interface CounterpartyDiscoverySources {
  readonly coverage: (
    request: CounterpartyCoverageBuildRequest,
  ) => Effect.Effect<CounterpartyCoverageBuildResponse, Unavailable>;
  readonly enrolledCounterparties: (request: {
    readonly storefrontAppId: string;
  }) => Effect.Effect<EnrolledCounterpartiesObservation, Unavailable>;
  readonly sliceBasis: (request: CounterpartyBasisRequest) => Effect.Effect<CounterpartyBasisObservation, Unavailable>;
}

/** The company owner reads of one verified delivery; the runner yields it instead of constructing it. */
export class CounterpartyDiscoverySourcesService extends Context.Service<
  CounterpartyDiscoverySourcesService,
  {
    readonly forDelivery: (delivery: {
      readonly context: OutboxWorkerHandlerContext;
      readonly legalEntityId: string;
    }) => CounterpartyDiscoverySources;
  }
>()('@app/commerce-search/projection/owner-sources/counterparty/CounterpartyDiscoverySourcesService') {}

const enrolmentPageLimit = MAX_B2B_DISCOVERY_COUNTERPARTIES_PAGE;
/** A list longer than this many pages is treated as unreadable now, never as a shorter list. */
const maxEnrolmentPages = 1000;
/** How often a moving enrolment is read again from the first page before the pass gives up for now. */
const maxEnrolmentRestarts = 3;

const unavailableEnrolment: EnrolledCounterpartiesObservation = { outcome: 'UNAVAILABLE' };

type EnrolmentPageRead = (
  question: B2bDiscoveryCounterpartiesQuestion,
) => Effect.Effect<B2bDiscoveryCounterpartiesAnswer, Unavailable>;

type EnrolmentPass =
  | { readonly kind: 'DONE'; readonly observation: EnrolledCounterpartiesObservation }
  | { readonly kind: 'RESTART' };

/**
 * Search keys a company index, and Assortment a company set, by the canonical lowercase Counterparty id. Customer
 * Context enrols a company under its id exactly as stored; a company stored under any other spelling cannot be keyed
 * here, so it gets no index and its buyers are answered unavailable. It is recorded as skipped with a named reason,
 * and it never makes the other companies' list unreadable.
 */
const enrolledObservation = (listed: readonly string[], generation: string): EnrolledCounterpartiesObservation => {
  const counterpartyIds: string[] = [];
  const skipped: SkippedCounterparty[] = [];
  for (const counterpartyId of listed) {
    if (counterpartyId === counterpartyId.toLowerCase()) {
      counterpartyIds.push(counterpartyId);
    } else {
      skipped.push({ counterpartyId, reason: 'NON_CANONICAL_COUNTERPARTY_ID' });
    }
  }
  return skipped.length === 0
    ? { counterpartyIds, generation, outcome: 'ENROLLED' }
    : { counterpartyIds, generation, outcome: 'ENROLLED', skipped };
};

/** The operator-facing diagnostic of a company Search keeps no index for. It names the company id, nothing else. */
export const COMPANY_INDEX_SKIPPED = 'commerce-search.company-index-skipped';

const reportSkipped = (storefrontAppId: string, observation: EnrolledCounterpartiesObservation) =>
  observation.outcome === 'ENROLLED' && observation.skipped !== undefined
    ? Effect.forEach(
        observation.skipped,
        ({ counterpartyId, reason }) =>
          Effect.logWarning(`${COMPANY_INDEX_SKIPPED}: ${reason}`).pipe(
            Effect.annotateLogs({ counterpartyId, reason, storefrontAppId }),
          ),
        { concurrency: 1, discard: true },
      ).pipe(Effect.as(observation))
    : Effect.succeed(observation);

/** Reads every page of one enrolment generation, from the first page; a moved generation restarts the pass. */
const readEnrolmentPass = (read: EnrolmentPageRead, storefrontAppId: string) => {
  const page = (
    after: B2bDiscoveryCounterpartiesQuestion['after'],
    generation: string | undefined,
    ids: readonly string[],
    pages: number,
  ): Effect.Effect<EnrolmentPass, Unavailable> =>
    pages >= maxEnrolmentPages
      ? Effect.succeed({ kind: 'DONE', observation: unavailableEnrolment })
      : read(
          after === undefined
            ? { limit: enrolmentPageLimit, storefrontAppId }
            : { after, limit: enrolmentPageLimit, storefrontAppId },
        ).pipe(
          Effect.flatMap((answer): Effect.Effect<EnrolmentPass, Unavailable> => {
            if (answer.outcome === 'UNAVAILABLE') {
              return Effect.succeed({ kind: 'DONE', observation: unavailableEnrolment });
            }
            if (
              answer.outcome === 'GENERATION_CHANGED' ||
              (generation !== undefined && answer.generation !== generation)
            ) {
              return Effect.succeed({ kind: 'RESTART' });
            }
            const listed = [...ids, ...answer.counterparties.map(({ counterpartyId }) => counterpartyId)];
            return answer.next === undefined
              ? Effect.succeed({
                  kind: 'DONE',
                  observation: enrolledObservation(listed, answer.generation),
                })
              : page(answer.next, answer.generation, listed, pages + 1);
          }),
        );
  return page(undefined, undefined, [], 0);
};

/** The complete enrolled set at one generation, restarted a bounded number of times while it moves. */
const readEnrolment = (read: EnrolmentPageRead, storefrontAppId: string) => {
  const attempt = (restarts: number): Effect.Effect<EnrolledCounterpartiesObservation, Unavailable> =>
    restarts > maxEnrolmentRestarts
      ? Effect.succeed(unavailableEnrolment)
      : readEnrolmentPass(read, storefrontAppId).pipe(
          Effect.flatMap((pass) =>
            pass.kind === 'DONE' ? reportSkipped(storefrontAppId, pass.observation) : attempt(restarts + 1),
          ),
        );
  return attempt(0);
};

/** Customer Context's B2B basis answer in the planner's terms; an unsure owner is UNAVAILABLE. */
const basisObservation = (answer: B2bDiscoverySliceBasisResponse): CounterpartyBasisObservation => {
  if (answer.outcome === 'ELIGIBLE_PROJECTION_BASIS') {
    const { basisKey, storefrontApplicationId, tuple } = answer.basis;
    return { basis: { basisKey, storefrontApplicationId, tuple }, outcome: answer.outcome };
  }
  return answer.outcome === 'NOT_APPLICABLE' ? { outcome: 'NOT_APPLICABLE' } : { outcome: 'UNAVAILABLE' };
};

/**
 * The company owner reads of one verified delivery, each under its own seller-scoped workload assertion: Customer
 * Context's B2B slice basis and enrolment list, and Assortment's company coverage build.
 */
export const makeCounterpartyDiscoverySources = (
  delivery: DiscoveryBuildDelivery,
  acquire?: Parameters<typeof governedDiscoveryCall>[1],
): CounterpartyDiscoverySources => {
  const call = governedDiscoveryCall(delivery, acquire);
  const sliceBasis = call(discoveryBuildDestinations.b2bSliceBasis, executeB2bDiscoverySliceBasisWithAuthorization);
  const enrolmentPage = call(
    discoveryBuildDestinations.b2bEnrolment,
    executeB2bDiscoveryCounterpartiesWithAuthorization,
  );
  return {
    coverage: call(
      discoveryBuildDestinations.companyCoverage,
      executeSealCounterpartyDiscoveryCoverageWithAuthorization,
    ),
    enrolledCounterparties: ({ storefrontAppId }) => readEnrolment(enrolmentPage, storefrontAppId),
    sliceBasis: (request) => sliceBasis(request).pipe(Effect.map(basisObservation)),
  };
};

/** The deployed company sources: the published owner operations, called under the delivery's workload authority. */
export const CounterpartyDiscoverySourcesLive = Layer.succeed(CounterpartyDiscoverySourcesService, {
  forDelivery: (delivery) => makeCounterpartyDiscoverySources(delivery),
});
