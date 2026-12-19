import type { DateTime } from 'effect';

import type { EligibleMarketTuplesRequest } from '../../shared/apis/eligible-market-tuples.ts';
import type {
  GuestProjectionMarketTupleOutcome,
  GuestProjectionMarketTupleRequest,
} from '../../shared/apis/guest-projection-market-tuple.ts';
import { projectionMarketTupleResolver } from './projection-market-tuple.ts';
import type { ProjectionMarketSnapshot, ProjectionSnapshotInput } from './projection-market-tuple.ts';

/** Only the atomic projection adapter may attest this time basis. */
export type GuestProjectionMarketSnapshot = ProjectionMarketSnapshot;

/** The Guest B2C projection read: its Channel and the outcome names its contract publishes. */
export const guestProjectionMarketTupleSpec = {
  channel: 'B2C',
  outcomes: {
    current: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
    notEligible: 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
    unavailable: 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
  },
} as const;

const guest = projectionMarketTupleResolver(guestProjectionMarketTupleSpec);

/**
 * Live Guest admission uses the B2C associations of the Storefront for the requested seller only, with no purchasing
 * subject. The build replays that predicate at the already established owner instant.
 */
export const guestProjectionMarketSnapshotRequest: (
  request: GuestProjectionMarketTupleRequest,
  ownerInstant: DateTime.Utc,
) => EligibleMarketTuplesRequest = guest.snapshotRequest;

/**
 * Resolves exactly the requested B2C Guest tuple over one atomic owner snapshot, as live Guest admission would decide
 * the same explicit selection. There is no sole-eligible or first-eligible default.
 */
export const resolveGuestProjectionMarketTuple: (
  request: GuestProjectionMarketTupleRequest,
  snapshot: ProjectionSnapshotInput,
) => GuestProjectionMarketTupleOutcome = guest.resolve;
