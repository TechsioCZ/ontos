import { Schema } from 'effect';

import { RUN_STALL_CODES, RUN_STALL_OWNERS } from '../../database/run-stall.ts';

/**
 * One owner call of a discovery build failed. It is a Core Search projection unavailability, under the same tag and
 * code, so every step retries it like any other; it also names the owner and the class of the owner's declared failure,
 * which a stalled run records. The failure itself stays the cause, for logs only.
 */
export class DiscoveryOwnerUnavailable extends Schema.TaggedError<DiscoveryOwnerUnavailable>()(
  'CoreSearchProjectionUnavailable',
  {
    cause: Schema.Unknown,
    code: Schema.Literal('core_search_projection_unavailable'),
    failure: Schema.Literals(RUN_STALL_CODES),
    owner: Schema.Literals(RUN_STALL_OWNERS),
    reason: Schema.String,
  },
) {}
