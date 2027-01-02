/**
 * The consumer view of the Commerce Portal Auth session read, `GET /api/portal-auth/get-session`: which session and
 * subject a presented portal cookie belongs to. The owner asserts that its own schemas conform to this.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

/** The authentication namespace every Commerce Portal subject and session belongs to. */
export const COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID = 'ontos.commerce.portal.better-auth.v1';
/** The name prefix of every cookie of the portal realm, with or without the `__Secure-` prefix. */
export const COMMERCE_PORTAL_COOKIE_PREFIX = 'commerce-portal.';
/**
 * Names the change a channel is about to make for the session it presents. The realm records it, before it is made, for
 * a staff member acting as the customer; for the customer's own session it means nothing.
 */
export const CUSTOMER_WRITE_HEADER = 'x-ontos-customer-write';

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
