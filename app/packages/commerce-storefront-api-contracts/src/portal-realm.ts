/**
 * Demo divergence (demo/sales-crm only): what the portal groups (`portal-account`, `portal-account-changes`) share.
 * They relay a demo storefront's shopper to the Commerce Portal realm of Commerce Customer Context, one fixed operation
 * per route (ADR-0039, decision 5): the edge admits the storefront, hands the realm only the portal-realm cookies of
 * `Ontos-Customer-Session` and, where the realm guards a change against CSRF, the admitted `Origin`; the realm proves
 * the session itself. The realm's own cookie updates come back in `Ontos-Portal-Set-Cookies`, never as `Set-Cookie`, so
 * no browser applies them to the edge's host: the storefront backend sets them on its own.
 */
import { Schema } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import type { StorefrontAudienceFacts } from './annotations.ts';
import { CUSTOMER_CONTEXT, edgeTest } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { StorefrontLocationSchema } from './request-headers.ts';

/** A shopper of a demo storefront whose portal session, if any, the Commerce Portal realm proves itself. */
export const portalShopper = { actors: ['portal'], channels: ['B2C'] } as const satisfies StorefrontAudienceFacts;

/** The response header that carries the realm's `Set-Cookie` values of the answer, as a JSON array of strings. */
export const PORTAL_SET_COOKIES_HEADER = 'ontos-portal-set-cookies';

/** One `Set-Cookie` value of the Commerce Portal realm: its own cookies only, one line. */
const PortalSetCookieSchema = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^(?:__Secure-)?commerce-portal\.[\w.-]+=[^\r\n]*$/u),
);
export const PortalSetCookiesSchema = Schema.Array(PortalSetCookieSchema).check(Schema.isMaxLength(16));

const portalCookieHeaders = {
  [PORTAL_SET_COOKIES_HEADER]: PortalSetCookiesSchema.pipe(Schema.fromJsonString, Schema.optionalKey),
};

/** A realm answer of `200` with the cookies the realm set. */
export const portalAnswer = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, Schema.Struct(portalCookieHeaders));

/** A realm answer that created something the storefront reads at `Location`, with the cookies the realm set. */
export const portalCreated = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(
    body.pipe(HttpApiSchema.status(201)),
    Schema.Struct({ location: StorefrontLocationSchema, ...portalCookieHeaders }),
  );

/** A realm answer that removed something, with no body and the cookies the realm set (or cleared). */
export const PortalRemovedSchema = HttpApiSchema.WithHeaders(
  HttpApiSchema.NoContent,
  Schema.Struct(portalCookieHeaders),
);

/** The realm operations, by the routes of the Commerce Portal realm they are. */
const realm = (operation: string) => `${CUSTOMER_CONTEXT}.portal-auth.${operation}`;
/** A realm read; the edge sends it no Idempotency-Key. */
const realmRead = (operation: string) => `${CUSTOMER_CONTEXT}.api.portal-auth.${operation}`;
export const portalOperations = {
  addressBookChange: realm('customer-address-book.change'),
  addressBookRead: realmRead('customer-address-book'),
  catalogPagePrices: realmRead('catalog-page-prices'),
  changePassword: realm('change-password'),
  consentRead: realmRead('customer-consent'),
  consentUpdate: realm('customer-consent.update'),
  customerAccount: realmRead('customer-account'),
  enrollmentCurrent: realmRead('enrollment.current'),
  enrollmentRestart: realm('enrollment.current.restart'),
  enrollmentResume: realm('enrollment.current.resume'),
  profileRead: realmRead('customer-profile'),
  profileUpdate: realm('customer-profile.update'),
  requestPasswordReset: realm('request-password-reset'),
  resetPassword: realm('reset-password'),
  sendVerificationEmail: realm('send-verification-email'),
  signIn: realm('sign-in.email'),
  signOut: realm('sign-out'),
  verifyEmail: realm('verify-email'),
} as const;

/** The refusals any portal route can answer before or instead of the realm. */
const portalBoundaryCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

/** A read of the signed-in shopper's own data: the realm proves the session and admits the customer. */
export const portalReadCodes = [
  ...portalBoundaryCodes,
  'CUSTOMER_DATA_UNAVAILABLE',
  'OWNER_SERVICE_TIMEOUT',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'PROFILE_ACCESS_DENIED',
] as const satisfies readonly StorefrontProblemCode[];

/** A change at the realm, sent once with the storefront's Idempotency-Key, which the realm itself does not read. */
export const portalChangeCodes = [
  ...portalBoundaryCodes,
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_RATE_LIMITED',
  'ACTION_SERVICE_UNAVAILABLE',
] as const satisfies readonly StorefrontProblemCode[];

/** A change of the signed-in shopper's own account. */
export const portalAccountChangeCodes = [
  ...portalChangeCodes,
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'PROFILE_ACCESS_DENIED',
] as const satisfies readonly StorefrontProblemCode[];

/** The edge test that drives every portal route against a scripted realm. */
export const portalRoutesTest = (...rows: readonly string[]) => edgeTest('portal-routes', ...rows);
