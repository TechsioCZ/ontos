import type { DateTime } from 'effect';

import type {
  B2bProjectionMarketTupleOutcome,
  B2bProjectionMarketTupleRequest,
} from '../../shared/apis/b2b-projection-market-tuple.ts';
import type { EligibleMarketTuplesRequest } from '../../shared/apis/eligible-market-tuples.ts';
import { projectionMarketTupleResolver } from './projection-market-tuple.ts';
import type { ProjectionSnapshotInput } from './projection-market-tuple.ts';

/** The B2B projection read: its Channel and the outcome names its contract publishes. */
export const b2bProjectionMarketTupleSpec = {
  channel: 'B2B',
  outcomes: {
    current: 'B2B_PROJECTION_MARKET_TUPLE_CURRENT',
    notEligible: 'B2B_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
    unavailable: 'B2B_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
  },
} as const;

const b2b = projectionMarketTupleResolver(b2bProjectionMarketTupleSpec);

/**
 * A business buyer's discovery admission certifies the Market leg with the B2B associations of the Storefront for the
 * requested seller only, with no purchasing subject. The build replays that predicate at the established owner instant.
 */
export const b2bProjectionMarketSnapshotRequest: (
  request: B2bProjectionMarketTupleRequest,
  ownerInstant: DateTime.Utc,
) => EligibleMarketTuplesRequest = b2b.snapshotRequest;

/**
 * Resolves exactly the requested B2B tuple over one atomic owner snapshot, as B2B admission would decide the same
 * explicit selection. There is no sole-eligible or first-eligible default.
 */
export const resolveB2bProjectionMarketTuple: (
  request: B2bProjectionMarketTupleRequest,
  snapshot: ProjectionSnapshotInput,
) => B2bProjectionMarketTupleOutcome = b2b.resolve;
