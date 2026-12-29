/**
 * The consumer view of the Commerce Portal Enrollment routes the Storefront API edge relays (ADR-0039): starting a
 * Retail self-enrollment and reading one Attempt back. The owner asserts that its own schemas conform to this.
 */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

// Branded identifiers, published as the plain strings the consumer view is read and written with.
const attemptId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('EnrollmentAttemptId')));
const legalEntityId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')));

/** Company details a visitor declares for a B2B registration; the edge states them and the owner validates them. */
const PortalEnrollmentCompanyIcoSchema = Schema.toEncoded(
  Schema.String.check(Schema.isTrimmed(), Schema.isMaxLength(8), Schema.isPattern(/^\d{8}$/u)).pipe(
    Schema.brand('PortalEnrollmentCompanyIco'),
  ),
);
const PortalEnrollmentCompanyDicSchema = Schema.toEncoded(
  Schema.String.check(Schema.isTrimmed(), Schema.isMaxLength(12), Schema.isPattern(/^CZ\d{8,10}$/u)).pipe(
    Schema.brand('PortalEnrollmentCompanyDic'),
  ),
);
export const PortalEnrollmentCompanyRegistrationSchema = Schema.Struct({
  dic: Schema.optionalKey(PortalEnrollmentCompanyDicSchema),
  ico: PortalEnrollmentCompanyIcoSchema,
  name: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300)),
});
export type PortalEnrollmentCompanyRegistration = typeof PortalEnrollmentCompanyRegistrationSchema.Type;

/**
 * What the edge starts for the storefront's own Selling Legal Entity: a Retail self-enrollment of a new account, or the
 * enrollment of an account the shopper already holds and is signed in to (the realm proves it from the portal session).
 */
export const PortalEnrollmentStartViewRequestSchema = Schema.Union([
  Schema.Struct({
    company: Schema.optionalKey(PortalEnrollmentCompanyRegistrationSchema),
    displayName: Schema.String,
    email: Schema.String,
    journey: Schema.Literal('RETAIL_SELF_ENROLLMENT'),
    /** The visitor's password: a secret from decode to the realm request, never logged. */
    password: Schema.Redacted(Schema.String),
    /** Demo divergence: the visitor's phone, which Party's normalizer validates before any write. */
    phone: Schema.optionalKey(Schema.String),
    sellingLegalEntityId: legalEntityId,
  }),
  Schema.Struct({
    email: Schema.String,
    journey: Schema.Literal('EXISTING_ACCOUNT'),
    sellingLegalEntityId: legalEntityId,
  }),
]);
export type PortalEnrollmentStartViewRequest = typeof PortalEnrollmentStartViewRequestSchema.Type;

/**
 * The shopper's `Origin`, which the realm checks against its trusted origins, and for an existing account the shopper's
 * portal session cookies, which the realm proves.
 */
export const PortalEnrollmentStartViewHeadersSchema = Schema.Struct({
  cookie: Schema.optionalKey(Schema.String),
  origin: Schema.String,
});

/** The owner's projection of one Attempt, as far as the edge answers it. */
export const PortalEnrollmentAttemptViewSchema = Schema.Struct({
  portalEnrollmentAttemptId: attemptId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: Schema.Literals(['IN_PROGRESS', 'VERIFICATION_REQUIRED', 'COMPLETE', 'RECONCILIATION_REQUIRED', 'TERMINATED']),
});
export type PortalEnrollmentAttemptView = typeof PortalEnrollmentAttemptViewSchema.Type;

export const PortalEnrollmentStartedViewSchema = Schema.Struct({
  attempt: PortalEnrollmentAttemptViewSchema,
  outcome: Schema.Literals(['CREATED', 'EXISTING']),
  /** The answer to a repeat of an earlier start under the same Idempotency-Key. */
  replayed: Schema.optionalKey(Schema.Literal(true)),
});
export type PortalEnrollmentStartedView = typeof PortalEnrollmentStartedViewSchema.Type;

const code = (...codes: readonly [string, ...string[]]) => ({ code: Schema.Literals(codes) });

/** The declared problems of the enrollment routes, by the owner's own tags, statuses and codes. */
export const PortalEnrollmentInvalidProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentInvalidProblem',
  400,
  code('invalid_request'),
);
/** `session_required`: the relayed assertion is accepted, but the existing account's portal session is not live. */
export const PortalEnrollmentAuthenticationProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentAuthenticationProblem',
  401,
  code('authentication_required', 'session_required'),
);
export const PortalEnrollmentForbiddenProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentForbiddenProblem',
  403,
  code('enrollment_rejected', 'origin_not_trusted'),
);
export const PortalEnrollmentNotFoundProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentNotFoundProblem',
  404,
  code('attempt_not_found'),
);
export const PortalEnrollmentJourneyUnavailableProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentJourneyUnavailableProblem',
  422,
  code('enrollment_journey_unavailable'),
);
/** The Idempotency-Key already started a different enrollment. */
export const PortalEnrollmentIdempotencyConflictProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentIdempotencyConflictProblem',
  422,
  code('idempotency_key_reused'),
);
export const PortalEnrollmentRateLimitedProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthEnrollmentRateLimitedProblem',
  429,
  { ...code('rate_limited'), retryAfterSeconds: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)) },
);
export const PortalEnrollmentUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'CommercePortalAuthEnrollmentUnavailableProblem',
  503,
  code('enrollment_unavailable'),
);

export const PortalEnrollmentApi = HttpApi.make('PortalEnrollmentApi').add(
  HttpApiGroup.make('portalAuthEnrollment')
    .add(
      HttpApiEndpoint.post('startEnrollment', '/api/portal-auth/enrollment/start', {
        error: [
          PortalEnrollmentInvalidProblemSchema,
          PortalEnrollmentAuthenticationProblemSchema,
          PortalEnrollmentForbiddenProblemSchema,
          PortalEnrollmentJourneyUnavailableProblemSchema,
          PortalEnrollmentIdempotencyConflictProblemSchema,
          PortalEnrollmentNotFoundProblemSchema,
          PortalEnrollmentRateLimitedProblemSchema,
          PortalEnrollmentUnavailableProblemSchema,
        ],
        headers: PortalEnrollmentStartViewHeadersSchema,
        payload: PortalEnrollmentStartViewRequestSchema,
        success: PortalEnrollmentStartedViewSchema,
      }),
    )
    .add(
      HttpApiEndpoint.get('readEnrollment', '/api/portal-auth/enrollment/:attemptId', {
        error: [
          PortalEnrollmentInvalidProblemSchema,
          PortalEnrollmentAuthenticationProblemSchema,
          PortalEnrollmentForbiddenProblemSchema,
          PortalEnrollmentNotFoundProblemSchema,
          PortalEnrollmentUnavailableProblemSchema,
        ],
        headers: Schema.Struct({ cookie: Schema.optionalKey(Schema.String) }),
        params: Schema.Struct({ attemptId }),
        success: PortalEnrollmentAttemptViewSchema,
      }),
    ),
);
