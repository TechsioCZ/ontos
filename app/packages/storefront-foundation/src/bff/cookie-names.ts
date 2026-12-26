/**
 * The names of the storefront backend's cookies that carry the `__Host-` prefix: a browser takes such a cookie only with
 * `Secure`, `Path=/` and no `Domain`, so no sibling host can plant or overwrite one. This is the only module that may
 * write the prefix: `effect-native/no-manual-cookie-serialization` allows this path and no other (open item 6, approved
 * by the product owner on 13 December 2026). Keep it to names: the allowance switches the whole rule off here.
 */
import '../d24/server-only.ts';

export const CSRF_COOKIE = '__Host-ontos-csrf';
export const CUSTOMER_SESSION_COOKIE = '__Host-ontos-session';
export const CUSTOMER_SESSION_ENDED_COOKIE = '__Host-ontos-session-ended';
export const GUEST_SESSION_COOKIE = '__Host-ontos-guest';
