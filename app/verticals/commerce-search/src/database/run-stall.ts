/**
 * Why a RUNNING projection run is stalled (#1697 section D), as `slice_runs.stall_code` stores it and the staff
 * projection status reports it: the class of the owner's declared failure, never its text, a Product or a company.
 */
export const RUN_STALL_CODES = [
  'CONFLICT',
  'INTERNAL',
  'INVALID',
  'NOT_FOUND',
  'REFUSED',
  'TIMEOUT',
  'UNAVAILABLE',
  'UNKNOWN',
] as const;
export type RunStallCode = (typeof RUN_STALL_CODES)[number];

/** The owner module a stall is attributed to, as `slice_runs.stall_owner` stores it; none when it is not an owner's. */
export const RUN_STALL_OWNERS = ['assortment', 'catalog', 'commerce-customer-context'] as const;
export type RunStallOwner = (typeof RUN_STALL_OWNERS)[number];
