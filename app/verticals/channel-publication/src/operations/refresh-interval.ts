/*
 * The bounds of a target's own refresh interval (#1738, #1743). The values are provisional: no owner has stated a
 * system default or limits yet (DEV-07). An interval is how often a routine rebuild is asked for, never how long a
 * revision stays valid: an invalidation or an expired owner bound takes effect whatever the interval is.
 */

export const DEFAULT_REFRESH_INTERVAL_SECONDS = 86_400;
export const MIN_REFRESH_INTERVAL_SECONDS = 900;
export const MAX_REFRESH_INTERVAL_SECONDS = 604_800;
