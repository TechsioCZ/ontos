import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';

const providerRejectionCode = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const CommercePortalAuthRecoveryAuthenticationProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthRecoveryAuthenticationProblem',
  401,
  { code: Schema.Literal('authentication_required') },
);

export const CommercePortalAuthRecoveryInvalidProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthRecoveryInvalidProblem',
  400,
  {
    code: Schema.Literal('invalid_request'),
  },
);
/** Carries the owner rejection code verbatim; the raw provider body never reaches the client. */
export const CommercePortalAuthRecoveryRejectedProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthRecoveryRejectedProblem',
  400,
  {
    code: providerRejectionCode,
  },
);
export const CommercePortalAuthRecoveryForbiddenProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthRecoveryForbiddenProblem',
  403,
  {
    code: Schema.Literals(['origin_not_trusted', 'invalid_callback_url']),
  },
);
export const CommercePortalAuthRecoveryRateLimitedProblemSchema = makeProblemDetailsSchema(
  'CommercePortalAuthRecoveryRateLimitedProblem',
  429,
  {
    code: Schema.Literal('rate_limited'),
  },
);
export const CommercePortalAuthRecoveryUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'CommercePortalAuthRecoveryUnavailableProblem',
  503,
  {
    code: Schema.Literal('authentication_unavailable'),
  },
);

type CommercePortalAuthRecoveryProblem =
  | typeof CommercePortalAuthRecoveryInvalidProblemSchema.Type
  | typeof CommercePortalAuthRecoveryRejectedProblemSchema.Type
  | typeof CommercePortalAuthRecoveryForbiddenProblemSchema.Type
  | typeof CommercePortalAuthRecoveryRateLimitedProblemSchema.Type
  | typeof CommercePortalAuthRecoveryUnavailableProblemSchema.Type;

/** Every failure the owner recovery service can surface, without the transport-only origin guard. */
export type CommercePortalAuthRecoveryServiceProblem = Exclude<
  CommercePortalAuthRecoveryProblem,
  typeof CommercePortalAuthRecoveryForbiddenProblemSchema.Type
>;
