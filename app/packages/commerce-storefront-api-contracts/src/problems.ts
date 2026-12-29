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

/**
 * Why the Registry says the application does not serve. Only the application's own authenticated client is told, and only
 * when the Registry states it: an application it does not know at all has no lifecycle to tell.
 */
export const StorefrontLifecycleSchema = Schema.Literals(['DRAFT', 'NOT_EFFECTIVE', 'RETIRED', 'SUSPENDED']);
export type StorefrontLifecycle = typeof StorefrontLifecycleSchema.Type;

const extensions = <const Codes extends readonly StorefrontProblemCode[]>(codes: Codes) => ({
  code: Schema.Literals(codes),
  correlationId: StorefrontCorrelationIdSchema,
  messageKey: Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(/^storefront\./u)),
  severity: Schema.Literal('error'),
});

/*
 * Each answer carries its tag as its schema identifier, so the generated OpenAPI document states it once as a component
 * and every operation refers to it.
 */
const problemSchema = <
  const Tag extends string,
  const Status extends Parameters<typeof makeProblemDetailsSchema>[1],
  const Fields extends Schema.Struct.Fields,
>(
  tag: Tag,
  status: Status,
  fields: Fields,
) => makeProblemDetailsSchema(tag, status, fields).annotate({ identifier: tag });

const retryableProblemSchema = <
  const Tag extends string,
  const Status extends Parameters<typeof makeRetryableProblemDetailsSchema>[1],
  const Fields extends Schema.Struct.Fields,
>(
  tag: Tag,
  status: Status,
  fields: Fields,
) => makeRetryableProblemDetailsSchema(tag, status, fields).annotate({ identifier: tag });

export const StorefrontInvalidRequestProblemSchema = problemSchema(
  'StorefrontInvalidRequestProblem',
  400,
  extensions(['ACTION_INVALID_INPUT', 'PORTAL_CURRENT_PASSWORD_INVALID', 'PORTAL_LINK_INVALID', 'REQUEST_INVALID']),
);
export const StorefrontAuthenticationProblemSchema = problemSchema(
  'StorefrontAuthenticationProblem',
  401,
  extensions([
    'ACTION_AUTHENTICATION_REQUIRED',
    'CUSTOMER_SESSION_EXPIRED',
    'CUSTOMER_SESSION_INVALID',
    'CUSTOMER_SESSION_REQUIRED',
    'PORTAL_CREDENTIALS_INVALID',
    'STOREFRONT_AUTHENTICATION_FAILED',
  ]),
);
export const StorefrontForbiddenProblemSchema = problemSchema('StorefrontForbiddenProblem', 403, {
  ...extensions([
    'ACTION_APPROVAL_REQUIRED',
    'ACTION_PERMISSION_DENIED',
    'INVITATION_EMAIL_UNVERIFIED',
    'INVITATION_NOT_AUTHORIZED',
    'INVITATION_RECIPIENT_MISMATCH',
    'ORIGIN_NOT_ALLOWED',
    'PORTAL_ACCOUNT_DISABLED',
    'PORTAL_EMAIL_UNVERIFIED',
    'PORTAL_SESSION_LIMIT_REACHED',
    'PROFILE_ACCESS_DENIED',
    'STOREFRONT_CHANNEL_FORBIDDEN',
    'STOREFRONT_NOT_CURRENT',
    'STOREFRONT_NOT_PERMITTED',
  ]),
  /** Only with `STOREFRONT_NOT_CURRENT`. */
  storefrontLifecycle: Schema.optionalKey(StorefrontLifecycleSchema),
});
/** Hidden and absent resources share this one answer. */
export const StorefrontNotFoundProblemSchema = problemSchema(
  'StorefrontNotFoundProblem',
  404,
  extensions([
    'CONSENT_NOT_FOUND',
    'CONTENT_LANGUAGE_MISSING',
    'CONTENT_NOT_FOUND',
    'CUSTOMER_DATA_NOT_FOUND',
    'CUSTOMER_ENROLLMENT_NOT_FOUND',
    'INVITATION_NOT_FOUND',
    'PRODUCT_NOT_FOUND_OR_VISIBLE',
  ]),
);
/** Why a change was refused, as a class the owner decided; with `ACTION_INVALID_INPUT` (a product that cannot be bought) or `ACTION_REVISION_CONFLICT` (price
 * terms the Cart no longer holds). No owner, id or rule is named. */
export const StorefrontRefusalClassSchema = Schema.Literals([
  'PRODUCT_NOT_PURCHASABLE',
  'QUANTITY_NORMALIZATION_REQUIRED',
  'QUANTITY_NOT_PERMITTED',
  'VOUCHER_BASIS_MISSING',
  'PRICE_TERMS_CHANGED',
  /** Checkout (E33 #2169, #2170): the review named is not the owners' terms now, a changed price needs its consent first, */
  /** what still stops the purchase is not resolved, or the Cart was already submitted. */
  'CART_CLOSED',
  'CHECKOUT_NOT_READY',
  'CHECKOUT_REVIEW_STALE',
  'PRICE_CONSENT_REQUIRED',
]);
export type StorefrontRefusalClass = typeof StorefrontRefusalClassSchema.Type;
/** The one class of a revision conflict (kept narrow: the whole Storefront API definition must stay serializable by the compiler, TS7056). */
export const StorefrontPriceTermsRefusalSchema = Schema.Literal('PRICE_TERMS_CHANGED');
/** Which request parameter names the choice a person holding several subjects must make. */
export const StorefrontSelectionParameterSchema = Schema.Literal('subject');
export type StorefrontSelectionParameter = typeof StorefrontSelectionParameterSchema.Type;
export const StorefrontConflictProblemSchema = problemSchema('StorefrontConflictProblem', 409, {
  ...extensions([
    'ACTION_IDEMPOTENCY_CONFLICT',
    'ACTION_REVISION_CONFLICT',
    'CONTENT_CHANGES_RESTART_REQUIRED',
    'MARKET_SELECTION_REQUIRED',
    'PROFILE_RECONCILIATION_REQUIRED',
    'SEARCH_RESTART_REQUIRED',
    'SELECTION_REQUIRED',
  ]),
  /** Only with `SELECTION_REQUIRED`: the parameter the caller sends to choose. */
  parameter: Schema.optionalKey(StorefrontSelectionParameterSchema),
});
export const StorefrontActionAlreadyCommittedProblemSchema = problemSchema(
  'StorefrontActionAlreadyCommittedProblem',
  409,
  {
    ...extensions(['ACTION_ALREADY_COMMITTED']),
    invocationId,
    resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
    retryCommand: Schema.Literal(false),
  },
);
/** The shared helpers do not offer 412 and 413, so these members are declared from their parts. */
const ownProblemSchema = <
  const Tag extends string,
  const Status extends 412 | 413,
  Fields extends Schema.Struct.Fields,
>(
  tag: Tag,
  status: Status,
  fields: Fields,
) =>
  Schema.TaggedStruct(tag, { ...problemDetailsFields, ...fields, status: Schema.Literal(status) })
    .pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(status))
    .annotate({ identifier: tag });
/** The `If-Match` revision is no longer the owner's current one; nothing was changed. */
export const StorefrontPreconditionFailedProblemSchema = ownProblemSchema('StorefrontPreconditionFailedProblem', 412, {
  ...extensions(['ACTION_REVISION_CONFLICT']),
  /** Only of a price confirmation whose named terms are not the Cart's now (additive). */
  refusal: Schema.optionalKey(StorefrontPriceTermsRefusalSchema),
});
export const StorefrontRequestTooLargeProblemSchema = ownProblemSchema(
  'StorefrontRequestTooLargeProblem',
  413,
  extensions(['REQUEST_TOO_LARGE']),
);
export const StorefrontIneligibleProblemSchema = problemSchema('StorefrontIneligibleProblem', 422, {
  ...extensions([
    'ACTION_IDEMPOTENCY_CONFLICT',
    'ACTION_INVALID_INPUT',
    'CONSENT_NOTICE_INVALID',
    'CONSENT_UPDATE_REJECTED',
    'INVITATION_EXPIRED',
    'MARKET_UNAVAILABLE_FOR_SELECTION',
    'SAVED_ADDRESS_RECONCILIATION_REQUIRED',
  ]),
  /** Only with `ACTION_INVALID_INPUT` of a Cart change the owner of purchase eligibility refused (additive, ADR-0037). */
  refusal: Schema.optionalKey(StorefrontRefusalClassSchema),
});
export const StorefrontPreconditionProblemSchema = problemSchema(
  'StorefrontPreconditionProblem',
  428,
  extensions(['ACTION_IDEMPOTENCY_KEY_REQUIRED', 'ACTION_REVISION_REQUIRED']),
);
export const StorefrontRateLimitedProblemSchema = problemSchema(
  'StorefrontRateLimitedProblem',
  429,
  extensions(['ACTION_RATE_LIMITED']),
);
export const StorefrontRetryableRateLimitedProblemSchema = retryableProblemSchema(
  'StorefrontRetryableRateLimitedProblem',
  429,
  extensions(['ACTION_RATE_LIMITED', 'REQUEST_LIMIT_EXCEEDED']),
);
export const StorefrontInternalProblemSchema = problemSchema(
  'StorefrontInternalProblem',
  500,
  extensions(['INTERNAL_ERROR']),
);
export const StorefrontUnavailableProblemSchema = retryableProblemSchema(
  'StorefrontUnavailableProblem',
  503,
  extensions([
    'ACTION_SERVICE_UNAVAILABLE',
    'ASSORTMENT_VERIFICATION_UNAVAILABLE',
    'AUTHORIZATION_UNAVAILABLE',
    'CONTENT_UNAVAILABLE',
    'CUSTOMER_DATA_UNAVAILABLE',
    'PRODUCT_DATA_UNAVAILABLE',
    'SEARCH_UNAVAILABLE',
    'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  ]),
);
export const StorefrontActionUnavailableProblemSchema = problemSchema(
  'StorefrontActionUnavailableProblem',
  503,
  extensions(['ACTION_SERVICE_UNAVAILABLE']),
);
/**
 * The change may or may not have happened. The same request, with the same Idempotency-Key, is repeated: for the 16
 * address and access changes the edge asks the owner first whether it recorded the change, so the repeat answers the
 * first outcome or sends the change at most once (ADR-0037, decision 4). The other seven change routes (the invitation
 * create, delivery and revoke, the payment term preference set and clear, the Consent change and, as the ADR's
 * amendment of 8 December 2026 allows, the invitation acceptance) send the repeat straight to the owner Action, whose
 * own idempotency answers it. `invocationId` is absent when the owner never answered.
 */
export const StorefrontActionCommitUnconfirmedProblemSchema = retryableProblemSchema(
  'StorefrontActionCommitUnconfirmedProblem',
  503,
  {
    ...extensions(['ACTION_COMMIT_UNCONFIRMED']),
    invocationId: Schema.optionalKey(invocationId),
    resolution: Schema.Literal('RETRY_READ'),
    retryCommand: Schema.Literal(true),
  },
);
export const StorefrontTimeoutProblemSchema = retryableProblemSchema(
  'StorefrontTimeoutProblem',
  504,
  extensions(['ACTION_SERVICE_UNAVAILABLE', 'OWNER_SERVICE_TIMEOUT']),
);
export const StorefrontActionTimeoutProblemSchema = problemSchema(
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
  StorefrontPreconditionFailedProblemSchema,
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
  'SELECTION_REQUIRED',
]);
type VariableProblemCode = typeof VariableProblemCodeSchema.Type;

/** A public code together with exactly the facts its answer needs. */
export type StorefrontProblemCause =
  | { readonly code: Exclude<StorefrontProblemCode, VariableProblemCode> }
  | { readonly code: 'ACTION_ALREADY_COMMITTED'; readonly invocationId: string }
  | { readonly code: 'ACTION_COMMIT_UNCONFIRMED'; readonly invocationId?: string }
  /** The request parameter the caller must send to choose among several subjects. */
  | { readonly code: 'SELECTION_REQUIRED'; readonly parameter: StorefrontSelectionParameter }
  /** The REST answers of a change; without `status` these codes keep their first (`409`) answer. */
  | { readonly code: 'ACTION_IDEMPOTENCY_CONFLICT'; readonly status: 409 | 422 }
  | { readonly code: 'ACTION_REVISION_CONFLICT'; readonly refusal?: 'PRICE_TERMS_CHANGED'; readonly status: 412 }
  | { readonly code: 'ACTION_REVISION_CONFLICT'; readonly status: 409 }
  | { readonly code: 'ACTION_INVALID_INPUT'; readonly refusal?: StorefrontRefusalClass; readonly status: 400 | 422 }
  | { readonly code: 'ACTION_RATE_LIMITED'; readonly retryable: boolean }
  | { readonly code: 'ACTION_SERVICE_UNAVAILABLE'; readonly retryable: boolean; readonly status: 503 | 504 }
  /** The one code whose extra fact is optional, so it also stays among the codes answered from the code alone. */
  | { readonly code: 'STOREFRONT_NOT_CURRENT'; readonly storefrontLifecycle?: StorefrontLifecycle };

const tagByStatus = new Map<number, string>([
  [400, 'StorefrontInvalidRequestProblem'],
  [401, 'StorefrontAuthenticationProblem'],
  [403, 'StorefrontForbiddenProblem'],
  [404, 'StorefrontNotFoundProblem'],
  [409, 'StorefrontConflictProblem'],
  [412, 'StorefrontPreconditionFailedProblem'],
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
  const unconfirmed = { resolution: 'RETRY_READ', retryCommand: true };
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
    ...('storefrontLifecycle' in cause ? { storefrontLifecycle: cause.storefrontLifecycle } : undefined),
    ...('parameter' in cause ? { parameter: cause.parameter } : undefined),
    ...('refusal' in cause && cause.refusal !== undefined ? { refusal: cause.refusal } : undefined),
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
