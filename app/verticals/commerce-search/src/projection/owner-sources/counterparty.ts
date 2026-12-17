import type {
  CounterpartyCoverageBuildRequest,
  CounterpartyCoverageBuildResponse,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { Context, Effect, Layer } from 'effect';

import type { CounterpartyBasisObservation, EnrolledCounterpartiesObservation } from '../slice/planner.ts';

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

const notPublished = (read: string) =>
  Effect.fail(
    new CoreSearchProjectionUnavailable({
      code: 'core_search_projection_unavailable',
      reason: `The owner has not published ${read} to the discovery build workload`,
    }),
  );

/**
 * The deployed company sources. Customer Context's B2B slice basis and enrolment list and Assortment's Counterparty
 * coverage build are not yet published as operations this workload may call, so every read is unavailable: no
 * company slice is planned, built or kept serving, and Guest lanes are unaffected. Wiring the published operations
 * replaces this layer; nothing else changes.
 */
export const CounterpartyDiscoverySourcesLive = Layer.succeed(CounterpartyDiscoverySourcesService, {
  forDelivery: () => ({
    coverage: () => notPublished('the Counterparty coverage build'),
    enrolledCounterparties: () => notPublished('the B2B discovery enrolment'),
    sliceBasis: () => notPublished('the B2B discovery slice basis'),
  }),
});
