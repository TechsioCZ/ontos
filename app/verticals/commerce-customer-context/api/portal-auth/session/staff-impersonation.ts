import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { getCookies } from 'better-auth/cookies';
import { makeSignature } from 'better-auth/crypto';
import { CUSTOMER_WRITE_HEADER } from '@app/commerce-customer-context-contracts/portal-session';
import { DateTime, Duration, Effect, Option, Redacted } from 'effect';
import { empty as emptyCookies, setUnsafe, toSetCookieHeaders } from 'effect/http/Cookies';

import { StaffImpersonations } from '../../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { staffImpersonationEnabled } from '../../../src/portal-auth/impersonation/staff-impersonation-switch.ts';
import { StaffImpersonationUnavailable } from '../../../src/portal-auth/impersonation/staff-impersonation-unavailable.ts';
import type { CommercePortalAuthRequestHeaders } from '../http-transport.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from '../provider/config.ts';
import type { CommercePortalAuthConfigValue } from '../provider/config.ts';

/*
 * The portal transport's half of a staff member acting as a customer. Every function here is reached only for a session
 * (or a one-time code) of that kind, so a realm composed without the impersonation store serves every customer as
 * before and refuses a staff session as unavailable, never as an ordinary one.
 */

const impersonations = Effect.serviceOption(StaffImpersonations).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.fail(new StaffImpersonationUnavailable({ operation: 'realm-composition' })),
      onSome: Effect.succeed,
    }),
  ),
);

export const readLiveStaffImpersonation = (sessionId: string) =>
  impersonations.pipe(Effect.flatMap((store) => store.find(sessionId)));

export const endStaffImpersonation = (sessionId: string) =>
  impersonations.pipe(Effect.flatMap((store) => store.end(sessionId)));

/** Only a bounded operation name reaches the audit row; any other text is recorded as an unnamed change. */
const operationOf = (stated: string) => (/^[a-z][a-z0-9./-]{0,79}$/u.test(stated) ? stated : 'unnamed-change');

export const recordStaffImpersonationWrite = (
  headers: CommercePortalAuthRequestHeaders,
  session: { readonly providerSubjectId: string; readonly sessionRef: string },
) => {
  const stated = headers[CUSTOMER_WRITE_HEADER];
  return stated === undefined
    ? Effect.void
    : impersonations.pipe(Effect.flatMap((store) => store.recordWrite({ ...session, operation: operationOf(stated) })));
};

const cookieUnavailable = (cause: unknown) =>
  Object.defineProperty(new StaffImpersonationUnavailable({ operation: 'session-cookie' }), 'cause', {
    configurable: true,
    value: cause,
  });

const remainingMillis = (expiresAt: Date) =>
  DateTime.now.pipe(
    Effect.map((now) => DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)) - DateTime.toEpochMillis(now)),
  );

/** The realm's own signed session cookie, exactly as its provider signs one, living no longer than the session. */
const sessionCookie = Effect.fn('StaffImpersonation.sessionCookie')(function* sessionCookie(
  configuration: CommercePortalAuthConfigValue,
  token: string,
  remaining: number,
) {
  const [current] = configuration.versionedSecrets;
  const secret = Redacted.value(current === undefined ? configuration.secret : current.value);
  const signature = yield* Effect.tryPromise({
    catch: cookieUnavailable,
    try: makeSignature.bind(undefined, token, secret),
  }).pipe(Effect.timeout('5 seconds'), Effect.mapError(cookieUnavailable));
  const attributes = {
    httpOnly: COMMERCE_PORTAL_AUTH_POLICY.cookie.httpOnly,
    path: COMMERCE_PORTAL_AUTH_POLICY.cookie.path,
    sameSite: COMMERCE_PORTAL_AUTH_POLICY.cookie.sameSite,
    secure: configuration.secureCookies,
  };
  const { sessionToken } = getCookies({
    advanced: {
      cookiePrefix: COMMERCE_PORTAL_AUTH_POLICY.cookie.namePrefix,
      defaultCookieAttributes: attributes,
      useSecureCookies: configuration.secureCookies,
    },
    baseURL: configuration.baseUrl,
  });
  return emptyCookies.pipe(
    setUnsafe(sessionToken.name, `${token}.${signature}`, {
      ...attributes,
      maxAge: Duration.seconds(Math.max(1, Math.floor(remaining / 1000))),
    }),
    toSetCookieHeaders,
  );
});

/** Redeems the one-time code once; its session's cookies, or none for a used, late or unknown code, or switched off. */
export const openStaffImpersonationSession = Effect.fn('StaffImpersonation.open')(function* open(
  code: string,
  configuration: CommercePortalAuthConfigValue,
) {
  if (!(yield* staffImpersonationEnabled)) {
    return Option.none<readonly string[]>();
  }
  const store = yield* impersonations;
  const opened = yield* store.open(bytesToHex(sha256(utf8ToBytes(code))));
  if (Option.isNone(opened)) {
    return Option.none<readonly string[]>();
  }
  const remaining = yield* remainingMillis(opened.value.expiresAt);
  const cookies = yield* sessionCookie(configuration, opened.value.token, remaining);
  // The expiry is on record the moment it happens. A process that ends first leaves it to the next start or audit view.
  yield* store.settleExpired.pipe(
    Effect.delay(Duration.millis(Math.max(0, remaining) + 1000)),
    Effect.tapError((failure) => Effect.logWarning('A staff impersonation expiry was not recorded', failure)),
    Effect.ignore,
    Effect.forkDetach,
  );
  return Option.some(cookies);
});
