import '../d24/server-only.ts';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Mac } from 'effect/crypto';

import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { CSRF_COOKIE } from './cookie-names.ts';
import { readCookie } from './cookies.ts';
import { CsrfTokens } from './csrf-token.ts';
import type { CsrfBinding } from './csrf-token.ts';
import { sessionOfCookie } from './customer-session.ts';
import { hostOfRequest } from './request-context.ts';

export const CSRF_HEADER = 'x-csrf-token';

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export const GuardRefusalSchema = Schema.Literals(['CSRF_MISMATCH', 'ORIGIN_MISSING', 'ORIGIN_NOT_APPROVED']);
export type GuardRefusal = typeof GuardRefusalSchema.Type;

export type GuardVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: GuardRefusal };

/** Equal texts, compared in a time that does not depend on where they first differ. */
const sameText = (left: string, right: string): boolean => {
  const encoder = new TextEncoder();
  return Mac.timingSafeEqual(encoder.encode(left), encoder.encode(right));
};

/** What a request's token has to be bound to: its approved host and the one valid session cookie it carries, if any. */
export const csrfBindingOf = (profile: StorefrontDeploymentProfile, headers: Headers): CsrfBinding | undefined => {
  const host = hostOfRequest(profile, headers);
  if (host === undefined) {
    return undefined;
  }
  const session = sessionOfCookie(headers.get('cookie'));
  return Option.isSome(session) ? { host, session: Redacted.value(session.value) } : { host };
};

/**
 * Whether a request may change something. A read is always allowed. Anything else must come from one of the
 * application's own approved origins and must repeat its anti-forgery cookie in a header, and the token it repeats has
 * to be one this deployment minted for this host and this session: no cross-site form, script or redirect can do all of
 * it, and neither can a page on a sibling host that plants a cookie of its own. A cookie sent twice is ambiguous and is
 * refused. No route that changes anything is shipped by this library; this is the guard such a route uses.
 */
export const guardStateChange = Effect.fn('StorefrontBff.guardStateChange')(function* guard(
  profile: StorefrontDeploymentProfile,
  request: { readonly headers: Headers; readonly method: string },
) {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return { allowed: true } as const satisfies GuardVerdict;
  }
  const origin = request.headers.get('origin');
  if (origin === null) {
    return { allowed: false, reason: 'ORIGIN_MISSING' } as const satisfies GuardVerdict;
  }
  if (!profile.approvedHosts.some((approved) => approved.origin === origin)) {
    return { allowed: false, reason: 'ORIGIN_NOT_APPROVED' } as const satisfies GuardVerdict;
  }
  const refused = { allowed: false, reason: 'CSRF_MISMATCH' } as const satisfies GuardVerdict;
  const cookie = readCookie(request.headers.get('cookie'), CSRF_COOKIE);
  const header = request.headers.get(CSRF_HEADER);
  const binding = csrfBindingOf(profile, request.headers);
  if (cookie.outcome !== 'PRESENT' || header === null || header === '' || binding === undefined) {
    return refused;
  }
  if (!sameText(Redacted.value(cookie.value), header)) {
    return refused;
  }
  const tokens = yield* CsrfTokens;
  return (yield* tokens.verify(header, binding)) ? ({ allowed: true } as const satisfies GuardVerdict) : refused;
});
