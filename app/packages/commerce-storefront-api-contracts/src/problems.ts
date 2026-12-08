import {
  makeProblemDetailsSchema,
  makeRetryableProblemDetailsSchema,
  problemDetailsContentType,
  problemDetailsFields,
} from '@app/shared-contracts/problem-details';
import { Effect, Schema } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { storefrontProblemCatalogue } from './error-catalogue.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { StorefrontCorrelationIdSchema } from './request-headers.ts';

/**
 * RFC 9457 Problem Details of the Storefront edge. Following the platform convention, a response
 * that may be repeated carries `retryable: true`; every other response omits the member.
 */
const invocationId = Schema.String.check(Schema.isPattern(/^\P{Cc}{1,200}$/u));

const extensions = <const Codes extends readonly StorefrontProblemCode[]>(codes: Codes) => ({
  code: Schema.Literals(codes),
  correlationId: StorefrontCorrelationIdSchema,
  messageKey: Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(/^storefront\./u)),
  severity: Schema.Literal('error'),
});

export const StorefrontInvalidRequestProblemSchema = makeProblemDetailsSchema(
  'StorefrontInvalidRequestProblem',
  400,
  extensions(['ACTION_INVALID_INPUT', 'REQUEST_INVALID']),
);
export const StorefrontAuthenticationProblemSchema = makeProblemDetailsSchema(
  'StorefrontAuthenticationProblem',
  401,
  extensions([
    'ACTION_AUTHENTICATION_REQUIRED',
    'CUSTOMER_SESSION_EXPIRED',
    'CUSTOMER_SESSION_INVALID',
    'CUSTOMER_SESSION_REQUIRED',
    'STOREFRONT_AUTHENTICATION_FAILED',
  ]),
);
export const StorefrontForbiddenProblemSchema = makeProblemDetailsSchema(
  'StorefrontForbiddenProblem',
  403,
  extensions([
    'ACTION_APPROVAL_REQUIRED',
    'ACTION_PERMISSION_DENIED',
    'INVITATION_NOT_AUTHORIZED',
    'PROFILE_ACCESS_DENIED',
    'STOREFRONT_CHANNEL_FORBIDDEN',
    'STOREFRONT_NOT_CURRENT',
    'STOREFRONT_NOT_PERMITTED',
  ]),
);
/** Hidden and absent resources share this one answer. */
export const StorefrontNotFoundProblemSchema = makeProblemDetailsSchema(
  'StorefrontNotFoundProblem',
  404,
  extensions(['CUSTOMER_DATA_NOT_FOUND', 'PRODUCT_NOT_FOUND_OR_VISIBLE']),
);
export const StorefrontConflictProblemSchema = makeProblemDetailsSchema(
  'StorefrontConflictProblem',
  409,
  extensions([
    'ACTION_IDEMPOTENCY_CONFLICT',
    'ACTION_REVISION_CONFLICT',
    'MARKET_SELECTION_REQUIRED',
    'PROFILE_RECONCILIATION_REQUIRED',
    'SEARCH_RESTART_REQUIRED',
  ]),
);
export const StorefrontActionAlreadyCommittedProblemSchema = makeProblemDetailsSchema(
  'StorefrontActionAlreadyCommittedProblem',
  409,
  {
    ...extensions(['ACTION_ALREADY_COMMITTED']),
    invocationId,
    resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
    retryCommand: Schema.Literal(false),
  },
);
/** The shared helpers do not offer 413, so this one member is declared from their parts. */
export const StorefrontRequestTooLargeProblemSchema = Schema.TaggedStruct('StorefrontRequestTooLargeProblem', {
  ...problemDetailsFields,
  ...extensions(['REQUEST_TOO_LARGE']),
  status: Schema.Literal(413),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(413));
export const StorefrontIneligibleProblemSchema = makeProblemDetailsSchema(
  'StorefrontIneligibleProblem',
  422,
  extensions([
    'ACTION_INVALID_INPUT',
    'CONSENT_UPDATE_REJECTED',
    'INVITATION_EXPIRED',
    'MARKET_UNAVAILABLE_FOR_SELECTION',
    'SAVED_ADDRESS_RECONCILIATION_REQUIRED',
  ]),
);
export const StorefrontPreconditionProblemSchema = makeProblemDetailsSchema(
  'StorefrontPreconditionProblem',
  428,
  extensions(['ACTION_IDEMPOTENCY_KEY_REQUIRED']),
);
export const StorefrontRateLimitedProblemSchema = makeProblemDetailsSchema(
  'StorefrontRateLimitedProblem',
  429,
  extensions(['ACTION_RATE_LIMITED']),
);
export const StorefrontRetryableRateLimitedProblemSchema = makeRetryableProblemDetailsSchema(
  'StorefrontRetryableRateLimitedProblem',
  429,
  extensions(['ACTION_RATE_LIMITED', 'REQUEST_LIMIT_EXCEEDED']),
);
export const StorefrontInternalProblemSchema = makeProblemDetailsSchema(
  'StorefrontInternalProblem',
  500,
  extensions(['INTERNAL_ERROR']),
);
export const StorefrontUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'StorefrontUnavailableProblem',
  503,
  extensions([
    'ACTION_SERVICE_UNAVAILABLE',
    'ASSORTMENT_VERIFICATION_UNAVAILABLE',
    'AUTHORIZATION_UNAVAILABLE',
    'CUSTOMER_DATA_UNAVAILABLE',
    'PRODUCT_DATA_UNAVAILABLE',
    'SEARCH_UNAVAILABLE',
    'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  ]),
);
export const StorefrontActionUnavailableProblemSchema = makeProblemDetailsSchema(
  'StorefrontActionUnavailableProblem',
  503,
  extensions(['ACTION_SERVICE_UNAVAILABLE']),
);
/** The change may or may not have happened. `invocationId` is absent when the owner never answered. */
export const StorefrontActionCommitUnconfirmedProblemSchema = makeProblemDetailsSchema(
  'StorefrontActionCommitUnconfirmedProblem',
  503,
  {
    ...extensions(['ACTION_COMMIT_UNCONFIRMED']),
    invocationId: Schema.optionalKey(invocationId),
    resolution: Schema.Literal('RESOLVE_COMMIT'),
    retryCommand: Schema.Literal(false),
  },
);
export const StorefrontTimeoutProblemSchema = makeRetryableProblemDetailsSchema(
  'StorefrontTimeoutProblem',
  504,
  extensions(['ACTION_SERVICE_UNAVAILABLE', 'OWNER_SERVICE_TIMEOUT']),
);
export const StorefrontActionTimeoutProblemSchema = makeProblemDetailsSchema(
  'StorefrontActionTimeoutProblem',
  504,
  extensions(['ACTION_SERVICE_UNAVAILABLE']),
);

/** Every declared answer, for the `error` list of a published endpoint. */
export const storefrontProblemSchemas = [
  StorefrontInvalidRequestProblemSchema,
  StorefrontAuthenticationProblemSchema,
  StorefrontForbiddenProblemSchema,
  StorefrontNotFoundProblemSchema,
  StorefrontConflictProblemSchema,
  StorefrontActionAlreadyCommittedProblemSchema,
  StorefrontRequestTooLargeProblemSchema,
  StorefrontIneligibleProblemSchema,
  StorefrontPreconditionProblemSchema,
  StorefrontRateLimitedProblemSchema,
  StorefrontRetryableRateLimitedProblemSchema,
  StorefrontInternalProblemSchema,
  StorefrontUnavailableProblemSchema,
  StorefrontActionUnavailableProblemSchema,
  StorefrontActionCommitUnconfirmedProblemSchema,
  StorefrontTimeoutProblemSchema,
  StorefrontActionTimeoutProblemSchema,
] as const;

export const StorefrontProblemSchema = Schema.Union(storefrontProblemSchemas);
export type StorefrontProblem = typeof StorefrontProblemSchema.Type;

/** The success answer of a change that was parked for approval; never a committed change. */
export const StorefrontActionProposalAcceptedSchema = Schema.Struct({
  outcome: Schema.Literal('PROPOSAL_ACCEPTED'),
}).pipe(HttpApiSchema.status(202));
export type StorefrontActionProposalAccepted = typeof StorefrontActionProposalAcceptedSchema.Type;

/** Codes whose answer needs facts beyond the code itself. */
const VariableProblemCodeSchema = Schema.Literals([
  'ACTION_ALREADY_COMMITTED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_INVALID_INPUT',
  'ACTION_RATE_LIMITED',
  'ACTION_SERVICE_UNAVAILABLE',
]);
type VariableProblemCode = typeof VariableProblemCodeSchema.Type;

/** A public code together with exactly the facts its answer needs. */
export type StorefrontProblemCause =
  | { readonly code: Exclude<StorefrontProblemCode, VariableProblemCode> }
  | { readonly code: 'ACTION_ALREADY_COMMITTED'; readonly invocationId: string }
  | { readonly code: 'ACTION_COMMIT_UNCONFIRMED'; readonly invocationId?: string }
  | { readonly code: 'ACTION_INVALID_INPUT'; readonly status: 400 | 422 }
  | { readonly code: 'ACTION_RATE_LIMITED'; readonly retryable: boolean }
  | { readonly code: 'ACTION_SERVICE_UNAVAILABLE'; readonly retryable: boolean; readonly status: 503 | 504 };

const tagByStatus = new Map<number, string>([
  [400, 'StorefrontInvalidRequestProblem'],
  [401, 'StorefrontAuthenticationProblem'],
  [403, 'StorefrontForbiddenProblem'],
  [404, 'StorefrontNotFoundProblem'],
  [409, 'StorefrontConflictProblem'],
  [413, 'StorefrontRequestTooLargeProblem'],
  [422, 'StorefrontIneligibleProblem'],
  [428, 'StorefrontPreconditionProblem'],
  [500, 'StorefrontInternalProblem'],
]);

/** Statuses served both with and without the retry marker. */
const retryableTagByStatus = new Map<number, { readonly final: string; readonly retryable: string }>([
  [429, { final: 'StorefrontRateLimitedProblem', retryable: 'StorefrontRetryableRateLimitedProblem' }],
  [503, { final: 'StorefrontActionUnavailableProblem', retryable: 'StorefrontUnavailableProblem' }],
  [504, { final: 'StorefrontActionTimeoutProblem', retryable: 'StorefrontTimeoutProblem' }],
]);

const tagFor = (code: StorefrontProblemCode, status: number, retryable: boolean): string | undefined => {
  if (code === 'ACTION_ALREADY_COMMITTED') {
    return 'StorefrontActionAlreadyCommittedProblem';
  }
  if (code === 'ACTION_COMMIT_UNCONFIRMED') {
    return 'StorefrontActionCommitUnconfirmedProblem';
  }
  const repeatable = retryableTagByStatus.get(status);
  if (repeatable === undefined) {
    return tagByStatus.get(status);
  }
  return retryable ? repeatable.retryable : repeatable.final;
};

const actionRecovery = (cause: StorefrontProblemCause) => {
  if (cause.code === 'ACTION_ALREADY_COMMITTED') {
    return { invocationId: cause.invocationId, resolution: 'REFRESH_GOVERNED_READS', retryCommand: false };
  }
  if (cause.code !== 'ACTION_COMMIT_UNCONFIRMED') {
    return {};
  }
  const unconfirmed = { resolution: 'RESOLVE_COMMIT', retryCommand: false };
  return cause.invocationId === undefined ? unconfirmed : { ...unconfirmed, invocationId: cause.invocationId };
};

const decodeProblem = Schema.decodeUnknownEffect(StorefrontProblemSchema);

/**
 * Builds the declared answer of a public code. Text, key and status come from the catalogue only,
 * so no owner or provider diagnostic can reach a response. An invalid combination is a defect.
 */
export const makeStorefrontProblem = (
  cause: StorefrontProblemCause,
  correlationId: string,
): Effect.Effect<StorefrontProblem> => {
  const { code } = cause;
  const entry = storefrontProblemCatalogue[code];
  const status = 'status' in cause ? cause.status : entry.statuses[0];
  const retryable = 'retryable' in cause ? cause.retryable : entry.retry === 'yes';
  const words = code.toLowerCase().split('_');
  const body = {
    ...actionRecovery(cause),
    _tag: tagFor(code, status, retryable),
    code,
    correlationId,
    detail: entry.csCZ,
    messageKey: entry.messageKey,
    severity: 'error',
    status,
    title: words.join(' '),
    type: `https://ontos.dev/problems/commerce-storefront/${words.join('-')}`,
  };
  return decodeProblem(retryable ? { ...body, retryable } : body).pipe(Effect.orDie);
};
