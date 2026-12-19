/**
 * Why the last reclamation step of a retired lane failed (#1703), as `slice_lanes.reclaim_failure` stores it and the
 * projection status reports it: a stored reclamation record that does not decode, Core refusing the empty generation
 * or its removal, or a store or lease that was unavailable. None of them names the company or a Product.
 */
export const LANE_RECLAMATION_FAILURES = ['CORE_REFUSED', 'MALFORMED_RECORD', 'UNAVAILABLE'] as const;
export type LaneReclamationFailure = (typeof LANE_RECLAMATION_FAILURES)[number];
