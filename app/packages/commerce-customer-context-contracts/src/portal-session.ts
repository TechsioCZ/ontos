/**
 * The consumer view of the Commerce Portal Auth session read, `GET /api/portal-auth/get-session`: which session and
 * subject a presented portal cookie belongs to. The owner asserts that its own schemas conform to this.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import type { Headers } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

/** The authentication namespace every Commerce Portal subject and session belongs to. */
export const COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID = 'ontos.commerce.portal.better-auth.v1';
/** The name prefix of every cookie of the portal realm, with or without the `__Secure-` prefix. */
export const COMMERCE_PORTAL_COOKIE_PREFIX = 'commerce-portal.';
/**
 * Names what a channel is about to read or change for the session it presents, by its own route, never by a word of the
 * shopper's request. The realm admits and records it, before it happens, for a staff member acting as the customer, and
 * refuses such a session without it; for the customer's own session it means nothing.
 */
export const CUSTOMER_OPERATION_HEADER = 'x-ontos-customer-operation';
/**
 * The shopper's browser as the storefront's own server saw it, relayed hop by hop to the realm's record of a staff
 * member acting as a customer. The storefront states it: evidence for an investigation, no identity and no input to any
 * decision. `device` is the browser's device cookie, which the realm keeps only as a digest.
 */
export const SHOPPER_CLIENT_HEADERS = {
  address: 'ontos-shopper-address',
  agent: 'ontos-shopper-agent',
  device: 'ontos-shopper-device',
} as const;
/** The shopper's client headers of a request, and no other header of it. */
export const shopperClientHeadersOf = (headers: Headers.Headers) =>
  Object.fromEntries(
    Object.values(SHOPPER_CLIENT_HEADERS).flatMap((name) => {
      const value = headers[name];
      return value === undefined ? [] : [[name, value.slice(0, 512)] as const];
    }),
  );
/**
 * How the token of a staff member's portal session starts. It admits nobody: it only tells a channel that the realm
 * will ask this session for the shop's own proof and a named operation, so a customer's request never pays for them.
 */
export const STAFF_SESSION_TOKEN_PREFIX = 'staff-';
/** Whether the portal cookies of a request carry a staff member's session. */
export const presentsStaffSession = (cookie: string): boolean =>
  cookie.split(';').some((pair) => {
    const [name = '', ...value] = pair.trim().split('=');
    return (
      name.replace(/^__Secure-/u, '') === `${COMMERCE_PORTAL_COOKIE_PREFIX}session_token` &&
      value.join('=').startsWith(STAFF_SESSION_TOKEN_PREFIX)
    );
  });

// Branded identifiers, published as the plain strings the consumer view is read with.
const providerSubjectId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).pipe(Schema.brand('ProviderSubjectId')),
);
const sessionRef = Schema.toEncoded(
  Schema.String.check(
    Schema.isPattern(/^better-auth-session:ontos\.commerce\.portal\.better-auth\.v1:[A-Za-z0-9_-]{1,200}$/u),
  ).pipe(Schema.brand('SessionReference')),
);

export const PortalSessionViewSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('anonymous') }),
  Schema.Struct({
    session: Schema.Struct({
      authenticationNamespaceId: Schema.Literal(COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID),
      providerSubjectId,
      sessionRef,
      subjectType: Schema.Literal('user'),
    }),
    state: Schema.Literal('authenticated'),
  }),
]);
export type PortalSessionView = typeof PortalSessionViewSchema.Type;

const sessionRefusalCode = { code: Schema.String };

/** The declared problems of the session read, by the owner's own tags and statuses. */
export const portalSessionProblems = [
  makeProblemDetailsSchema('CommercePortalAuthSessionAuthenticationProblem', 401, sessionRefusalCode),
  makeProblemDetailsSchema('CommercePortalAuthSessionForbiddenProblem', 403, sessionRefusalCode),
  makeRetryableProblemDetailsSchema('CommercePortalAuthSessionUnavailableProblem', 503, sessionRefusalCode),
] as const;

export const PortalSessionApi = HttpApi.make('PortalSessionApi').add(
  HttpApiGroup.make('portalAuthSession').add(
    HttpApiEndpoint.get('getSession', '/api/portal-auth/get-session', {
      error: portalSessionProblems,
      success: PortalSessionViewSchema,
    }),
  ),
);
