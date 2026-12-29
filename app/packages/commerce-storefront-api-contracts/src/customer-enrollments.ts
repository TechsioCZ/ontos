/**
 * A visitor's own Retail customer account, as the storefront registers it (ADR-0039): the storefront's backend
 * forwards the shopper's `Origin`, and the Commerce Portal realm starts the enrollment it owns. The password is a
 * secret the edge reads once into the realm request and never logs; the answer is the realm's projection only.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { CUSTOMER_CONTEXT, edgeTest, publicAction } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontExistingSuccess, storefrontOwnerCreatedSuccess } from './request-headers.ts';

/** The realm's enrollment start and read, owned by Commerce Customer Context. */
export const PORTAL_ENROLLMENT_START = `${CUSTOMER_CONTEXT}.start-portal-enrollment`;

const attemptId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('EnrollmentAttemptId')));

export const StorefrontCustomerEnrollmentParamsSchema = Schema.Struct({ attemptId });

const email = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(3), Schema.isMaxLength(320));

/** Company details a visitor declares for a B2B registration; IČO and DIČ are validated at the edge and owner. */
const StorefrontEnrollmentCompanyIcoSchema = Schema.toEncoded(
  Schema.String.check(Schema.isTrimmed(), Schema.isMaxLength(8), Schema.isPattern(/^\d{8}$/u)).pipe(
    Schema.brand('StorefrontEnrollmentCompanyIco'),
  ),
);
const StorefrontEnrollmentCompanyDicSchema = Schema.toEncoded(
  Schema.String.check(Schema.isTrimmed(), Schema.isMaxLength(12), Schema.isPattern(/^CZ\d{8,10}$/u)).pipe(
    Schema.brand('StorefrontEnrollmentCompanyDic'),
  ),
);
export const StorefrontCustomerEnrollmentCompanySchema = Schema.Struct({
  dic: Schema.optionalKey(StorefrontEnrollmentCompanyDicSchema),
  ico: StorefrontEnrollmentCompanyIcoSchema,
  name: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300)),
});
export type StorefrontCustomerEnrollmentCompany = typeof StorefrontCustomerEnrollmentCompanySchema.Type;

/**
 * What a visitor states to register: a new account's e-mail, password and display name; or, signed in to the Commerce
 * Portal with an account it already holds, that account's e-mail with `journey: EXISTING_ACCOUNT`. An existing account
 * is proven by the realm from the portal session the storefront sends in `Ontos-Customer-Session`.
 */
export const StorefrontCustomerEnrollmentStartRequestSchema = Schema.Union([
  Schema.Struct({
    company: Schema.optionalKey(StorefrontCustomerEnrollmentCompanySchema),
    displayName: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
    email,
    journey: Schema.optionalKey(Schema.Literal('RETAIL_SELF_ENROLLMENT')),
    /** A secret from decode to the realm request, never answered or logged. */
    password: Schema.Redacted(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
    /** Demo divergence: the visitor's phone; Party validates the number before any write. */
    phone: Schema.optionalKey(Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(100))),
  }),
  Schema.Struct({ email, journey: Schema.Literal('EXISTING_ACCOUNT') }),
]);
export type StorefrontCustomerEnrollmentStartRequest = typeof StorefrontCustomerEnrollmentStartRequestSchema.Type;

/**
 * Where the enrollment stands. `COMPLETE` is derived from the owners' durable outcomes, never asserted;
 * `VERIFICATION_REQUIRED` waits on the shopper's e-mail verification.
 */
export const StorefrontCustomerEnrollmentStateSchema = Schema.Literals([
  'IN_PROGRESS',
  'VERIFICATION_REQUIRED',
  'COMPLETE',
  'RECONCILIATION_REQUIRED',
  'TERMINATED',
  'FAILED',
]);

export const StorefrontCustomerEnrollmentSchema = Schema.Struct({
  attemptId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: StorefrontCustomerEnrollmentStateSchema,
});
export type StorefrontCustomerEnrollment = typeof StorefrontCustomerEnrollmentSchema.Type;

/** A start's answer: `CREATED` (`201`), or `EXISTING` (`200`) where this key or an equivalent start already created it. */
const startedEnrollment = <const Outcome extends 'CREATED' | 'EXISTING'>(outcome: Outcome) =>
  Schema.Struct({ ...StorefrontCustomerEnrollmentSchema.fields, outcome: Schema.Literal(outcome) });
export const StorefrontCustomerEnrollmentCreatedSchema = startedEnrollment('CREATED');
export const StorefrontCustomerEnrollmentExistingSchema = startedEnrollment('EXISTING');
export type StorefrontCustomerEnrollmentStarted =
  | typeof StorefrontCustomerEnrollmentCreatedSchema.Type
  | typeof StorefrontCustomerEnrollmentExistingSchema.Type;

export const enrollmentBoundaryCodes = [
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

const startCodes = [
  ...enrollmentBoundaryCodes,
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_SERVICE_UNAVAILABLE',
  'CUSTOMER_ENROLLMENT_NOT_FOUND',
  'CUSTOMER_SESSION_INVALID',
] as const satisfies readonly StorefrontProblemCode[];

const customerEnrollmentsEndpoints = [
  HttpApiEndpoint.post('start', '/storefront/v1/customer-enrollments', {
    error: storefrontProblemSchemas,
    payload: StorefrontCustomerEnrollmentStartRequestSchema,
    success: [
      storefrontOwnerCreatedSuccess(StorefrontCustomerEnrollmentCreatedSchema),
      storefrontExistingSuccess(StorefrontCustomerEnrollmentExistingSchema),
    ],
  }),
] as const;

const enrollmentPermission = `${CUSTOMER_CONTEXT}.portal-enrollment.start; the commerce.storefront-client workload relayed by this edge (accessActor), and the shopper's Origin trusted by the Commerce Portal realm`;

export const CustomerEnrollmentsChannelApi = HttpApi.make('CustomerEnrollmentsChannelApi').add(
  HttpApiGroup.make('customer-enrollments')
    .add(...customerEnrollmentsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(customerEnrollmentsEndpoints, {
        start: publicAction({
          audience: { actors: ['guest'], channels: ['B2C'] },
          errorCodes: startCodes,
          ownerOperations: [PORTAL_ENROLLMENT_START],
          permission: enrollmentPermission,
          positive: [
            edgeTest('storefront-registered-access', 'ACT-01', 'ACT-05'),
            {
              file: 'verticals/commerce-customer-context/tests/integration/enrollment-journeys-http.test.ts',
              rows: ['ACT-05'],
            },
          ],
          purpose:
            'Starts the Retail self-enrollment of a visitor: the Commerce Portal realm creates the account and the continuation binds its Retail customer profile. The storefront forwards the shopper’s `Origin`, which must be one its registration lists and one the realm trusts. An existing account (`journey: EXISTING_ACCOUNT`) also needs the shopper’s portal session in `Ontos-Customer-Session`, whose portal cookies the edge hands to the realm unchanged (`401` `CUSTOMER_SESSION_INVALID` without one). Answers `201` with `Location` of the new enrollment. A repeat with the same Idempotency-Key and body answers `200` `EXISTING` with `Idempotent-Replayed: true` and starts nothing; an equivalent start under another key converges on the same enrollment and answers `200` `EXISTING` too. The password is never answered or logged.',
        }),
      }),
    ),
);
