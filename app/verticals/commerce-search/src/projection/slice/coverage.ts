import {
  CounterpartyCoverageBuildRequestSchema,
  CounterpartyCoverageSliceSchema,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import type {
  CounterpartyCoverageBuildRequest,
  CounterpartyCoverageSlice,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import {
  GuestCoverageBuildRequestSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type {
  GuestCoverageBuildRequest,
  GuestCoverageBuildResponse,
  GuestCoverageSlice,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import type { DiscoverySliceKey } from './identity.ts';

/**
 * The Assortment coverage slice a discovery lane is sealed for: the Guest slice of a B2C tuple, or the slice of exactly
 * one company on a B2B tuple. Tenant and seller are never part of it; they come from the verified workload.
 */
export const DiscoveryCoverageSliceSchema = Schema.Union([GuestCoverageSliceSchema, CounterpartyCoverageSliceSchema]);
export type DiscoveryCoverageSlice = GuestCoverageSlice | CounterpartyCoverageSlice;

/** One coverage build request of either audience; PAGE and SEAL continue the build their BEGIN named. */
export type DiscoveryCoverageBuildRequest = GuestCoverageBuildRequest | CounterpartyCoverageBuildRequest;
export type DiscoveryCoverageStatusRequest = Extract<DiscoveryCoverageBuildRequest, { step: 'STATUS' }>;

type Unavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;
type CoverageCall<Request> = (request: Request) => Effect.Effect<GuestCoverageBuildResponse, Unavailable>;

/** The protected Assortment build operation of each audience, as the delivery's owner sources call it. */
export interface AudienceCoverageCalls {
  readonly counterparty: CoverageCall<CounterpartyCoverageBuildRequest>;
  readonly guest: CoverageCall<GuestCoverageBuildRequest>;
}

const unavailable = (reason: string) =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

const isGuestRequest = Schema.is(GuestCoverageBuildRequestSchema);
const isCounterpartyRequest = Schema.is(CounterpartyCoverageBuildRequestSchema);

/** A request that names a slice must name exactly the bound one; PAGE and SEAL name none. */
const namesOnly = (request: DiscoveryCoverageBuildRequest, slice: DiscoveryCoverageSlice) =>
  !('slice' in request) || coreSearchStableJson(request.slice) === coreSearchStableJson(slice);

/**
 * The coverage build operation of one lane's audience. A Guest lane only ever calls the Guest operation and a company
 * lane only the Counterparty operation of its own company: a request naming any other slice is refused before it
 * leaves Search, so no step of one build can reach another audience's set.
 */
export const audienceCoverage =
  (calls: AudienceCoverageCalls, slice: DiscoveryCoverageSlice): CoverageCall<DiscoveryCoverageBuildRequest> =>
  (request) => {
    if (!namesOnly(request, slice)) {
      return Effect.fail(unavailable('A coverage request names another slice than its lane'));
    }
    if (slice.channel === 'B2C') {
      return isGuestRequest(request)
        ? calls.guest(request)
        : Effect.fail(unavailable('A Guest lane can only call the Guest coverage build'));
    }
    return isCounterpartyRequest(request)
      ? calls.counterparty(request)
      : Effect.fail(unavailable('A company lane can only call the Counterparty coverage build'));
  };

const decodeSlice = Schema.decodeUnknownEffect(DiscoveryCoverageSliceSchema, { onExcessProperty: 'error' });

/** The Assortment coverage slice of a stored slice key: its tuple, and its company for a B2B slice. */
export const coverageSliceOf = (
  key: Pick<DiscoverySliceKey, 'languageTag' | 'marketId' | 'storefrontAppId'> & {
    readonly counterpartyId: string | null;
  },
) =>
  decodeSlice(
    key.counterpartyId === null
      ? { channel: 'B2C', languageTag: key.languageTag, marketId: key.marketId, storefrontAppId: key.storefrontAppId }
      : {
          channel: 'B2B',
          counterpartyId: key.counterpartyId,
          languageTag: key.languageTag,
          marketId: key.marketId,
          storefrontAppId: key.storefrontAppId,
        },
  );

type SealReference = DiscoveryCoverageStatusRequest['seal'];
type BeginFields = Omit<Extract<GuestCoverageBuildRequest, { step: 'BEGIN' }>, 'slice' | 'step'>;
type GuestStatus = Extract<GuestCoverageBuildRequest, { step: 'STATUS' }>;
type CompanyStatus = Extract<CounterpartyCoverageBuildRequest, { step: 'STATUS' }>;
type GuestBegin = Extract<GuestCoverageBuildRequest, { step: 'BEGIN' }>;
type CompanyBegin = Extract<CounterpartyCoverageBuildRequest, { step: 'BEGIN' }>;

const guestStatus = (slice: GuestCoverageSlice, seal: SealReference): GuestStatus => ({ seal, slice, step: 'STATUS' });
const companyStatus = (slice: CounterpartyCoverageSlice, seal: SealReference): CompanyStatus => ({
  seal,
  slice,
  step: 'STATUS',
});
const guestBegin = (slice: GuestCoverageSlice, begin: BeginFields): GuestBegin => ({ ...begin, slice, step: 'BEGIN' });
const companyBegin = (slice: CounterpartyCoverageSlice, begin: BeginFields): CompanyBegin => ({
  ...begin,
  slice,
  step: 'BEGIN',
});

/** The STATUS question about one seal of exactly this slice's audience. */
export const statusRequest = (slice: DiscoveryCoverageSlice, seal: SealReference): DiscoveryCoverageStatusRequest =>
  slice.channel === 'B2C' ? guestStatus(slice, seal) : companyStatus(slice, seal);

/** The BEGIN of a build for exactly this slice's audience. */
export const beginRequest = (slice: DiscoveryCoverageSlice, begin: BeginFields): GuestBegin | CompanyBegin =>
  slice.channel === 'B2C' ? guestBegin(slice, begin) : companyBegin(slice, begin);
