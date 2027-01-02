import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { getCookies } from 'better-auth/cookies';
import { makeSignature } from 'better-auth/crypto';
import {
  CUSTOMER_OPERATION_HEADER,
  SHOPPER_CLIENT_HEADERS,
} from '@app/commerce-customer-context-contracts/portal-session';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { Data, DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';
import { empty as emptyCookies, setUnsafe, toSetCookieHeaders } from 'effect/http/Cookies';

import { StaffImpersonations } from '../../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { staffImpersonationEnabled } from '../../../src/portal-auth/impersonation/staff-impersonation-switch.ts';
import { StaffImpersonationUnavailable } from '../../../src/portal-auth/impersonation/staff-impersonation-unavailable.ts';
import { StaffStanding } from '../../../src/portal-auth/impersonation/staff-standing-service.ts';
import type { StaffAttempt, StaffRequestClient } from '../../../src/portal-auth/audit/audit-contracts.ts';
import { isStaffSessionOperation, STAFF_SESSION_OPERATIONS } from '../../../shared/domain/acting-as-customer.ts';
import type { StaffSessionOperation } from '../../../shared/domain/acting-as-customer.ts';
import type { CommercePortalAuthRequestHeaders } from '../http-transport.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from '../provider/config.ts';
import type { CommercePortalAuthConfigValue } from '../provider/config.ts';
import { encodeCommerceSessionReference } from '../provider/session-reference.ts';
import { StaffServingShop } from './staff-serving-shop-service.ts';

/*
 * The portal transport's half of a staff member acting as a customer. Every function here is reached only for a session
 * (or a one-time code) of that kind, so a realm composed without the impersonation store serves every customer as
 * before and refuses a staff session as unavailable, never as an ordinary one.
 */

const notComposed = () => Effect.fail(new StaffImpersonationUnavailable({ operation: 'realm-composition' }));
const impersonations = Effect.serviceOption(StaffImpersonations).pipe(
  Effect.flatMap(Option.match({ onNone: notComposed, onSome: Effect.succeed })),
);
const standings = Effect.serviceOption(StaffStanding).pipe(
  Effect.flatMap(Option.match({ onNone: notComposed, onSome: Effect.succeed })),
);
const servingShops = Effect.serviceOption(StaffServingShop).pipe(
  Effect.flatMap(Option.match({ onNone: notComposed, onSome: Effect.succeed })),
);

const isAddress = Schema.is(Schema.toEncoded(Schema.IpAddressFromString).check(Schema.isMaxLength(45)));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID()));
const isDevice = Schema.is(Schema.String.check(Schema.isUUID(4)));

/**
 * The correlation the edge made for a staff member's request. It goes on to the owner of the change, whose Core record
 * keeps it, so it is what joins that record, which names the customer, with the realm's, which names both people.
 */
export const staffRequestCorrelationOf = (headers: CommercePortalAuthRequestHeaders): string | undefined => {
  const correlation = headers['x-correlation-id'];
  return isCorrelation(correlation) ? correlation : undefined;
};

/** The browser behind a request, as the shop's own server relayed it; what it does not state stays null. */
export const staffRequestClientOf = (headers: CommercePortalAuthRequestHeaders): StaffRequestClient => {
  const address = headers[SHOPPER_CLIENT_HEADERS.address];
  const agent = headers[SHOPPER_CLIENT_HEADERS.agent];
  const device = headers[SHOPPER_CLIENT_HEADERS.device];
  return {
    deviceId: isDevice(device) ? computeCanonicalValueHash(device) : null,
    ip: isAddress(address) ? address : null,
    userAgent: agent === undefined || agent === '' ? null : agent.slice(0, 512),
  };
};

/** Ends the session of a staff member who signs out; whoever holds its cookie may always end it. */
export const endStaffImpersonation = (sessionId: string, headers: CommercePortalAuthRequestHeaders) =>
  impersonations.pipe(Effect.flatMap((store) => store.end(sessionId, 'ENDED', staffRequestClientOf(headers))));

/** A staff session the realm does not serve: gone for good (`ENDED`), or not for this request (`FORBIDDEN`). */
export class StaffSessionRefused extends Data.TaggedError('StaffSessionRefused')<{
  readonly kind: 'ENDED' | 'FORBIDDEN';
}> {}

/**
 * What a realm route does for its session: its own operation, or the one the shop states for the work that follows. The
 * ones only the customer does are named as well, so their refusal says what was refused.
 */
export type RealmOperation =
  | 'company.claim'
  | 'consent.update'
  | 'password.change'
  | 'profile.update'
  | 'stated'
  | StaffSessionOperation;
const REDEEM = 'redeem-code';

/**
 * Admits one request of a staff member's session, for one named operation: the shop that asks is proven and is the
 * session's own, the operation is on the closed list, the staff member may still act, and the request is on record
 * before anything is read or done. A right that is gone ends the session here; every refusal is on record by itself.
 */
export const admitStaffSession = Effect.fn('StaffImpersonation.admit')(function* admit(
  request: HttpServerRequest.HttpServerRequest,
  session: { readonly providerSubjectId: string; readonly sessionId: string; readonly sessionRef: string },
  routeOperation: RealmOperation,
) {
  const store = yield* impersonations;
  const client = staffRequestClientOf(request.headers);
  const stated = routeOperation === 'stated' ? request.headers[CUSTOMER_OPERATION_HEADER] : routeOperation;
  // Only a bounded name reaches the record: the header is the shop's word.
  const operation = stated !== undefined && /^[a-z][a-z0-9.-]{0,79}$/u.test(stated) ? stated : 'unnamed';
  const { sessionRef } = session;
  const refuse = (kind: StaffSessionRefused['kind'], code: string) =>
    store
      .refuse({ client, code, operation, sessionRef })
      .pipe(Effect.andThen(Effect.fail(new StaffSessionRefused({ kind }))));
  const unproven = (failure: StaffImpersonationUnavailable) =>
    store
      .refuse({ client, code: 'standing_unavailable', operation, sessionRef })
      .pipe(Effect.andThen(Effect.fail(failure)));

  const shop = yield* (yield* servingShops)
    .verify(Redacted.make(request.headers['authorization']))
    .pipe(Effect.catch(unproven));
  if (Option.isNone(shop)) {
    return yield* refuse('ENDED', 'shop_unproven');
  }
  const held = yield* store.held(session.sessionId, shop.value);
  if (Option.isNone(held)) {
    return yield* refuse('ENDED', 'session_unknown');
  }
  const standing = yield* (yield* standings).of(held.value.basis).pipe(Effect.catch(unproven));
  if (standing !== 'STANDING') {
    yield* store.end(session.sessionId, standing, client);
    return yield* refuse('ENDED', standing);
  }
  if (!isStaffSessionOperation(operation)) {
    return yield* refuse('FORBIDDEN', 'operation_not_allowed');
  }
  const coreRequestRef = staffRequestCorrelationOf(request.headers);
  // A change nobody could find again in Core's audit is not made.
  if (coreRequestRef === undefined && STAFF_SESSION_OPERATIONS[operation] === 'write') {
    return yield* refuse('FORBIDDEN', 'correlation_missing');
  }
  yield* store.recordOperation({
    client,
    coreRequestRef,
    operation,
    providerSubjectId: session.providerSubjectId,
    sessionRef,
  });
  return held.value.view;
});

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

/**
 * Redeems the one-time code once, in the shop it was made for and while its staff member may still act; its session's
 * cookies, or none. A code that is used, late, unknown, of another shop, not armed or switched off looks the same to the
 * caller, and each refusal is on record without the code.
 */
export const openStaffImpersonationSession = Effect.fn('StaffImpersonation.open')(function* open(
  code: string,
  configuration: CommercePortalAuthConfigValue,
  request: HttpServerRequest.HttpServerRequest,
) {
  const none = Option.none<readonly string[]>();
  const store = yield* impersonations;
  const client = staffRequestClientOf(request.headers);
  const refuse = (reason: string, attempt: StaffAttempt = {}) =>
    store.refuse({ attempt, client, code: reason, operation: REDEEM }).pipe(Effect.as(none));
  if (!(yield* staffImpersonationEnabled)) {
    return yield* refuse('SWITCHED_OFF');
  }
  const unproven = (attempt: StaffAttempt) => (failure: StaffImpersonationUnavailable) =>
    refuse('standing_unavailable', attempt).pipe(Effect.andThen(Effect.fail(failure)));
  const shop = yield* (yield* servingShops)
    .redeem(Redacted.make(request.headers['authorization']))
    .pipe(Effect.catch(unproven({})));
  if (Option.isNone(shop)) {
    return yield* refuse('shop_unproven');
  }
  const handoffDigest = bytesToHex(sha256(utf8ToBytes(code)));
  const started = yield* store.redeemable(handoffDigest, shop.value);
  if (Option.isNone(started)) {
    return yield* refuse('code_unknown', shop.value);
  }
  const basis = started.value;
  const sessionRef = yield* encodeCommerceSessionReference(basis.sessionId).pipe(Effect.mapError(cookieUnavailable));
  const standing = yield* (yield* standings)
    .of(basis)
    .pipe(
      Effect.catch((error: StaffImpersonationUnavailable) =>
        store
          .refuse({ client, code: 'standing_unavailable', operation: REDEEM, sessionRef })
          .pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
  if (standing !== 'STANDING') {
    yield* store.end(basis.sessionId, standing, client);
    yield* store.refuse({ client, code: standing, operation: REDEEM, sessionRef });
    return none;
  }
  const opened = yield* store.open(handoffDigest, shop.value, client);
  if (Option.isNone(opened)) {
    return yield* refuse('code_unknown', shop.value);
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
