import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';

export const CommercePortalAuthSessionInvalidProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthSessionInvalidProblem',
  400,
  { code: Schema.Literal('invalid_request') },
);
export const CommercePortalAuthSessionAuthenticationProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthSessionAuthenticationProblem',
  401,
  { code: Schema.Literals(['authentication_failed', 'session_expired', 'session_revoked']) },
);
export const CommercePortalAuthSessionForbiddenProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthSessionForbiddenProblem',
  403,
  {
    code: Schema.Literals([
      'account_disabled',
      'origin_not_trusted',
      /** The concurrent-device cap: distinct from the 429 throttle because waiting never clears it. */
      'session_limit_reached',
      /** A staff member acting as the customer asked for something only the customer does. */
      'staff_session_refused',
      'verification_required',
    ]),
  },
);
export const CUSTOMER_ADDRESS_BOOK_CONFLICT_STATUS = 409;
export const CustomerOwnAddressBookConflictProblemSchema = makeProblemDetailsSchema(
  'CustomerOwnAddressBookConflictProblem',
  CUSTOMER_ADDRESS_BOOK_CONFLICT_STATUS,
  { code: Schema.Literal('address_conflict') },
);
export const CommercePortalAuthSessionRateLimitedProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthSessionRateLimitedProblem',
  429,
  {
    code: Schema.Literal('rate_limited'),
    retryAfterSeconds: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  },
);
export const CommercePortalAuthSessionUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'CommercePortalAuthSessionUnavailableProblem',
  503,
  { code: Schema.Literal('authentication_unavailable') },
);
