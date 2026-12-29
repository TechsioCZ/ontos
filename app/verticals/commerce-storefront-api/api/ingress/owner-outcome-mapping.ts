import type { StorefrontProductListingResponse } from '@app/assortment-storefront-contracts/storefront-product-listing';
import type { StorefrontProductVisibilityResponse } from '@app/assortment-storefront-contracts/storefront-product-visibility';
import type { StorefrontNoticeCode, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontPrice } from '@app/commerce-storefront-api-contracts/price';
import type { CurrentPricingDecisionResponse } from '@app/pricing-contracts/current-pricing-decision';
import { Option, Predicate, Schema, Struct } from 'effect';

/**
 * Pure mappings from owner outcomes to public codes. Inputs are matched by name against closed
 * tables, so an answer this build does not know is never a success. Availability publishes no
 * contract package yet, so its vocabulary is restated here and everything outside it is
 * unverifiable.
 */
type PriceNoticeCode = Extract<StorefrontNoticeCode, `PRICE_${string}`>;
type PriceOutcome = Exclude<StorefrontPrice['outcome'], 'PRICED'>;
type PriceComponent =
  | { readonly status: 'RESOLVED' }
  | { readonly noticeCode: PriceNoticeCode; readonly priceOutcome: PriceOutcome; readonly status: 'UNRESOLVED' };

const unresolved = <const Code extends StorefrontNoticeCode>(noticeCode: Code) => ({
  noticeCode,
  status: 'UNRESOLVED' as const,
});
const unpriced = (noticeCode: PriceNoticeCode, priceOutcome: PriceOutcome) => ({
  noticeCode,
  priceOutcome,
  status: 'UNRESOLVED' as const,
});

/** Each Pricing owner outcome keeps its own public outcome and notice; none is written over another. */
const pricingComponents = {
  NO_APPLICABLE_PRICE: unpriced('PRICE_NOT_APPLICABLE', 'NO_PRICE'),
  PRICE_RESOLVED: { status: 'RESOLVED' },
  PRICING_CONFIGURATION_ERROR: unpriced('PRICE_CONFIGURATION_ERROR', 'CONFIGURATION_ERROR'),
  PRICING_CONFLICT: unpriced('PRICE_CONTEXT_CONFLICT', 'CONFLICT'),
  PRICING_INDETERMINATE: unpriced('PRICE_TEMPORARILY_UNAVAILABLE', 'INDETERMINATE'),
  PRICING_STALE: unpriced('PRICE_STALE', 'STALE'),
} as const satisfies Record<CurrentPricingDecisionResponse['outcome'], PriceComponent>;

const isPricingOutcome = Schema.is(Schema.Literals(Struct.keys(pricingComponents)));

/** The price component of a composed answer. An unanswered or unknown owner has no amount. */
export const mapPricingOutcome = (outcome: string): PriceComponent =>
  isPricingOutcome(outcome) ? pricingComponents[outcome] : pricingComponents.PRICING_INDETERMINATE;

interface AvailabilityDecisionFacts {
  readonly authority: string;
  readonly currentness: string;
  readonly outcome: string;
}

type AvailabilityComponent =
  | { readonly authority: 'CURRENT_EXACT_USE' | 'INFORMATIONAL_ONLY'; readonly status: 'RESOLVED' }
  | { readonly noticeCode: 'AVAILABILITY_INDETERMINATE' | 'PRODUCT_NOT_AVAILABLE'; readonly status: 'UNRESOLVED' };

/**
 * Only an owner-verified current answer says anything. A negative needs proof for the exact use;
 * a positive keeps its authority, so an informational answer is never read as a reservation.
 */
export const mapAvailabilityDecision = (decision?: AvailabilityDecisionFacts): AvailabilityComponent => {
  if (decision?.currentness !== 'OWNER_VERIFIED_CURRENT') {
    return unresolved('AVAILABILITY_INDETERMINATE');
  }
  const { authority, outcome } = decision;
  if (outcome === 'AVAILABLE' && (authority === 'CURRENT_EXACT_USE' || authority === 'INFORMATIONAL_ONLY')) {
    return { authority, status: 'RESOLVED' };
  }
  return unresolved(
    outcome === 'UNAVAILABLE' && authority === 'CURRENT_EXACT_USE'
      ? 'PRODUCT_NOT_AVAILABLE'
      : 'AVAILABILITY_INDETERMINATE',
  );
};

/**
 * Availability's owner-verified Current informational negative. The public `outcome` stays `INDETERMINATE` for it; only
 * the optional `informationalOutcome` states it.
 */
export const isInformationalShortage = ({ authority, currentness, outcome }: AvailabilityDecisionFacts): boolean =>
  currentness === 'OWNER_VERIFIED_CURRENT' && authority === 'INFORMATIONAL_ONLY' && outcome === 'UNAVAILABLE';

type VisibilityRefusal = Exclude<
  StorefrontProductListingResponse['outcome'] | StorefrontProductVisibilityResponse['outcome'],
  'DISCLOSABLE' | 'EVALUATED'
>;

/** What an Assortment answer that discloses nothing means publicly. A hidden and an absent Product are one answer. */
export const productVisibilityRefusals = {
  MARKET_SELECTION_REQUIRED: { code: 'MARKET_SELECTION_REQUIRED' },
  MARKET_UNAVAILABLE: { code: 'MARKET_UNAVAILABLE_FOR_SELECTION' },
  NOT_DISCLOSABLE: { code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' },
} as const satisfies Record<VisibilityRefusal, StorefrontProblemCause>;

/**
 * A public cause with the delay the owner's own typed problem stated, when it did. The boundary answers the delay as
 * `Retry-After`; it is a hint of the owner and never part of the public body.
 */
export type OwnerCause = StorefrontProblemCause & { readonly retryAfterSeconds?: number };

/** The causes of a limit or an outage a client may repeat after waiting; no other answer states a delay. */
const delayedCodes: ReadonlySet<string> = new Set([
  'ACTION_RATE_LIMITED',
  'ACTION_SERVICE_UNAVAILABLE',
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'CUSTOMER_DATA_UNAVAILABLE',
  'PRODUCT_DATA_UNAVAILABLE',
  'REQUEST_LIMIT_EXCEEDED',
]);

/**
 * The whole seconds an owner's typed problem states for a client to wait, at least one: the owner's declared problem
 * carries `retryAfterSeconds`, as the Shell's does, because the generated clients drop response headers. Anything that
 * is not a finite number of seconds states none.
 */
export const retryAfterSecondsOf = <Failure>(failure: Failure): number | undefined =>
  Predicate.hasProperty(failure, 'retryAfterSeconds') &&
  Predicate.isNumber(failure.retryAfterSeconds) &&
  Number.isFinite(failure.retryAfterSeconds) &&
  failure.retryAfterSeconds >= 0
    ? Math.max(1, Math.ceil(failure.retryAfterSeconds))
    : undefined;

/** `cause`, with the delay the owner stated for the limit or outage it maps. */
const withOwnerDelay = <Failure>(cause: StorefrontProblemCause, failure: Failure): OwnerCause => {
  const delay = delayedCodes.has(cause.code) ? retryAfterSecondsOf(failure) : undefined;
  return delay === undefined ? cause : { ...cause, retryAfterSeconds: delay };
};

const unconfirmed: StorefrontProblemCause = { code: 'ACTION_COMMIT_UNCONFIRMED' };
const permissionDenied: StorefrontProblemCause = { code: 'ACTION_PERMISSION_DENIED' };
const revisionConflict: StorefrontProblemCause = { code: 'ACTION_REVISION_CONFLICT' };
const invalidRequest: StorefrontProblemCause = { code: 'ACTION_INVALID_INPUT', status: 400 };
const ineligible: StorefrontProblemCause = { code: 'ACTION_INVALID_INPUT', status: 422 };
const keyRequired: StorefrontProblemCause = { code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' };
const internal: StorefrontProblemCause = { code: 'INTERNAL_ERROR' };
/**
 * A refusal of the edge's own assertion chain: nothing was committed, and signing in again would not
 * help. `ACTION_AUTHENTICATION_REQUIRED` belongs to the edge's own customer session check only.
 */
const assertionRefused: StorefrontProblemCause = {
  code: 'ACTION_SERVICE_UNAVAILABLE',
  retryable: false,
  status: 503,
};

const commitReference = Schema.String.check(Schema.isMaxLength(200)).pipe(
  Schema.brand('ActionInvocationId'),
  Schema.decodeTo(Schema.String),
);

const commitUnconfirmed = (invocationId: string | undefined): StorefrontProblemCause =>
  invocationId === undefined ? unconfirmed : { code: 'ACTION_COMMIT_UNCONFIRMED', invocationId };

/** Owner answers that prove the change was refused, by the typed problem the owner declared. */
const definiteCategoryCauses = {
  authentication: assertionRefused,
  conflict: revisionConflict,
  forbidden: permissionDenied,
  ineligible,
  internal,
  invalid: invalidRequest,
  not_found: { code: 'CUSTOMER_DATA_NOT_FOUND' },
  precondition: keyRequired,
} as const satisfies Record<string, StorefrontProblemCause>;

const ownerCodeCauses = {
  action_approval_required: { code: 'ACTION_APPROVAL_REQUIRED' },
  /** The same meaning as the Core `ActionInvocationNotFound`: the commit state cannot be resolved. */
  action_invocation_not_found: unconfirmed,
  /** A terminal invocation committed nothing: the answer the change lookup gives as `REJECTED`, whatever its category. */
  action_invocation_state_invalid: revisionConflict,
  action_request_hash_conflict: { code: 'ACTION_IDEMPOTENCY_CONFLICT' },
  administrative_scope_exceeded: permissionDenied,
  /** A price confirmation that named terms the Cart no longer holds: the page can name it and show the new terms. */
  cart_price_terms_changed: { code: 'ACTION_REVISION_CONFLICT', refusal: 'PRICE_TERMS_CHANGED' },
  grantor_not_authorized: permissionDenied,
  privacy_action_rejected: { code: 'CONSENT_UPDATE_REJECTED' },
  /** Privacy's refusals of a customer's own Consent change (#332); a stale revision stays the conflict it is. */
  privacy_own_consent_denied: permissionDenied,
  privacy_own_consent_not_found: { code: 'CONSENT_NOT_FOUND' },
  privacy_own_consent_notice_invalid: { code: 'CONSENT_NOTICE_INVALID' },
  privacy_own_consent_stale: revisionConflict,
  saved_address_reconciliation_required: { code: 'SAVED_ADDRESS_RECONCILIATION_REQUIRED' },
} as const satisfies Record<string, StorefrontProblemCause>;

/** Invitation wording, which takes precedence for an invitation operation and applies to no other. */
const invitationCodeCauses = {
  administrative_scope_exceeded: { code: 'INVITATION_NOT_AUTHORIZED' },
  grantor_not_authorized: { code: 'INVITATION_NOT_AUTHORIZED' },
  invitation_expired: { code: 'INVITATION_EXPIRED' },
  permission_not_delegable: { code: 'INVITATION_NOT_AUTHORIZED' },
} as const satisfies Record<string, StorefrontProblemCause>;

/**
 * The acceptance's own wording on top of the invitation's. An invitation the administering customer names but the
 * owner does not find stays `CUSTOMER_DATA_NOT_FOUND` on a create, delivery or revoke.
 */
const acceptanceCodeCauses = {
  ...invitationCodeCauses,
  /** The secret is right, but the customer has no verified address to compare with the invited one. */
  invitation_email_unverified: { code: 'INVITATION_EMAIL_UNVERIFIED' },
  /** Every invitation an accepting customer's secret does not open: one answer, whatever the reason. */
  invitation_not_found: { code: 'INVITATION_NOT_FOUND' },
  invitation_recipient_mismatch: { code: 'INVITATION_RECIPIENT_MISMATCH' },
} as const satisfies Record<string, StorefrontProblemCause>;

const isDefiniteCategory = Schema.is(Schema.Literals(Struct.keys(definiteCategoryCauses)));
const isOwnerCode = Schema.is(Schema.Literals(Struct.keys(ownerCodeCauses)));
const isInvitationCode = Schema.is(Schema.Literals(Struct.keys(invitationCodeCauses)));
const isAcceptanceCode = Schema.is(Schema.Literals(Struct.keys(acceptanceCodeCauses)));

/** Unavailability codes that prove nothing was committed. Any other one leaves the commit unknown. */
const uncommittedUnavailableCodes: ReadonlySet<string> = new Set([
  'action_invocation_persistence_failed',
  'action_permission_check_failed',
  'action_policy_evaluation_failed',
  'action_transaction_failed',
  'address_book_unavailable',
  /** Cart's own refusals before any write: the Cart is exactly as it was. */
  'cart_authority_unavailable',
  'cart_change_unverifiable',
  'cart_population_unavailable',
  'counterparty_access_unavailable',
  'module_state_check_unavailable',
  'operation_context_unavailable',
  'privacy_own_consent_unavailable',
]);

type OwnerActionProblem =
  | { readonly category: 'already_committed'; readonly invocationId: string }
  | { readonly category: 'commit_indeterminate'; readonly invocationId?: string }
  | {
      readonly category: keyof typeof definiteCategoryCauses | 'rate_limited' | 'timeout' | 'unavailable';
      readonly code?: string | undefined;
      /** The owner's own retry hint. */
      readonly retryable?: boolean;
    };

/**
 * Maps a declared owner Action problem. The category is the owner's typed problem, never its HTTP
 * status alone; the code only refines it. An unrecognized answer leaves the commit unconfirmed.
 */
export const mapOwnerActionProblem = (
  problem: OwnerActionProblem,
  operation: 'invitation' | 'invitation-acceptance' | 'other',
): StorefrontProblemCause => {
  if (problem.category === 'already_committed') {
    return { code: 'ACTION_ALREADY_COMMITTED', invocationId: problem.invocationId };
  }
  if (problem.category === 'commit_indeterminate') {
    return commitUnconfirmed(problem.invocationId);
  }
  const { category, code = '' } = problem;
  const retryable = problem.retryable === true;
  if (category === 'timeout' || category === 'unavailable') {
    return uncommittedUnavailableCodes.has(code)
      ? { code: 'ACTION_SERVICE_UNAVAILABLE', retryable, status: category === 'timeout' ? 504 : 503 }
      : unconfirmed;
  }
  if (category === 'rate_limited') {
    return { code: 'ACTION_RATE_LIMITED', retryable };
  }
  if (!isDefiniteCategory(category)) {
    return unconfirmed;
  }
  if (operation === 'invitation-acceptance' && isAcceptanceCode(code)) {
    return acceptanceCodeCauses[code];
  }
  if (operation === 'invitation' && isInvitationCode(code)) {
    return invitationCodeCauses[code];
  }
  return isOwnerCode(code) ? ownerCodeCauses[code] : definiteCategoryCauses[category];
};

/** After a change was sent, an elapsed deadline proves neither a commit nor a rollback. */
export const mapOwnerDeadline = (phase: 'action_not_sent' | 'action_sent' | 'read'): StorefrontProblemCause => {
  if (phase === 'read') {
    return { code: 'OWNER_SERVICE_TIMEOUT' };
  }
  return phase === 'action_not_sent'
    ? { code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 504 }
    : unconfirmed;
};

const accessRefusedRead: StorefrontProblemCause = { code: 'PROFILE_ACCESS_DENIED' };
/** A customer read declares only two policy refusals, 409 and 422; each states a profile that cannot be read as it is. */
const reconciliationRequired: StorefrontProblemCause = { code: 'PROFILE_RECONCILIATION_REQUIRED' };
const readStatusCauses = new Map<number, StorefrontProblemCause>([
  [400, { code: 'REQUEST_INVALID' }],
  [403, accessRefusedRead],
  [404, { code: 'CUSTOMER_DATA_NOT_FOUND' }],
  [409, reconciliationRequired],
  [422, reconciliationRequired],
  [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
]);

const isStatusProblem = Schema.is(Schema.Struct({ status: Schema.Number }));

/** A customer read refused or unanswered by its owner. Hidden and refused stay what the owner declared. */
export const mapOwnerReadFailure = <Failure>(failure: Failure): OwnerCause =>
  withOwnerDelay(
    (isStatusProblem(failure) ? readStatusCauses.get(failure.status) : undefined) ?? {
      code: 'CUSTOMER_DATA_UNAVAILABLE',
    },
    failure,
  );

/** The declared problem suffixes of a generated owner Action endpoint, by the category they state. */
const changeProblemCategories = {
  AlreadyCommittedProblem: 'already_committed',
  AuthenticationProblem: 'authentication',
  CommitIndeterminateProblem: 'commit_indeterminate',
  ConflictProblem: 'conflict',
  ForbiddenProblem: 'forbidden',
  IneligibleProblem: 'ineligible',
  InternalProblem: 'internal',
  InvalidProblem: 'invalid',
  NotFoundProblem: 'not_found',
  PreconditionProblem: 'precondition',
  RateLimitedProblem: 'rate_limited',
  UnavailableProblem: 'unavailable',
} as const;

const OwnerChangeProblemSchema = Schema.Struct({
  /** `<Action><category suffix>`: the owner's declared tag, read into the prefix and the category it states. */
  _tag: Schema.TemplateLiteralParser([Schema.String, Schema.Literals(Struct.keys(changeProblemCategories))]),
  code: Schema.optionalKey(Schema.String),
  invocationId: Schema.optionalKey(commitReference),
  retryable: Schema.optionalKey(Schema.Boolean),
});

/**
 * The public meaning of a change the edge already sent. Only the owner's own typed problem proves what happened; a
 * transport failure, an undecodable answer or an unknown tag leaves the commit unconfirmed.
 */
export const mapOwnerChangeFailure = <Failure>(
  failure: Failure,
  operation: 'invitation' | 'invitation-acceptance' | 'other' = 'other',
): OwnerCause => {
  const problem = Option.getOrUndefined(Schema.decodeUnknownOption(OwnerChangeProblemSchema)(failure));
  if (problem === undefined) {
    return unconfirmed;
  }
  const { _tag: tag, code, invocationId, retryable = false } = problem;
  const category = changeProblemCategories[tag[1]];
  if (category === 'already_committed') {
    return invocationId === undefined ? unconfirmed : mapOwnerActionProblem({ category, invocationId }, 'other');
  }
  if (category === 'commit_indeterminate') {
    return commitUnconfirmed(invocationId);
  }
  return withOwnerDelay(mapOwnerActionProblem({ category, code, retryable }, operation), failure);
};

/**
 * What the owner recorded for an earlier send of the same change under the same key, as `customer-change-commit` answers
 * it. `UNRECORDED` is its not-found: no such change, or the key was used for other content, which the owner Action
 * then refuses as an idempotency conflict without running it.
 */
export const ChangeRecordSchema = Schema.Literals(['COMMITTED', 'OPEN', 'REJECTED', 'UNRECORDED']);
export type ChangeRecord = typeof ChangeRecordSchema.Type;

/** The lookup's refusals that state something definite about the caller or the request. */
const changeRecordStatusCauses = new Map<number, StorefrontProblemCause>([
  [400, invalidRequest],
  [401, assertionRefused],
  [403, permissionDenied],
  [429, { code: 'ACTION_RATE_LIMITED', retryable: true }],
]);

/**
 * A change record the owner could not answer. Nothing was sent in this request, so the storefront may repeat it, but
 * the change is never forwarded on an unknown record: an earlier send may still be running or have committed (ACT-05).
 */
export const mapChangeRecordFailure = <Failure>(failure: Failure): OwnerCause => {
  const status = isStatusProblem(failure) ? failure.status : undefined;
  const definite = status === undefined ? undefined : changeRecordStatusCauses.get(status);
  if (definite !== undefined) {
    return withOwnerDelay(definite, failure);
  }
  // A typed 503 or no typed answer at all is an outage; any other declared answer will not change on a repeat.
  const retryable = status === undefined || status === 503;
  return withOwnerDelay({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable, status: 503 }, failure);
};

/**
 * The REST answer of a change refusal (ADR-0037 decision 2): another body under a used key is `422`, and a revision
 * the storefront stated in `If-Match` that is no longer current is `412`. A repeat of a refused change keeps `409` for
 * a conflict: its owner restates a terminal invocation, never a revision it compared again.
 */
export const restChangeCause = (
  cause: OwnerCause,
  { record, versioned }: { readonly record: ChangeRecord; readonly versioned: boolean },
): OwnerCause => {
  if (cause.code === 'ACTION_IDEMPOTENCY_CONFLICT') {
    return { code: 'ACTION_IDEMPOTENCY_CONFLICT', status: 422 };
  }
  if (cause.code === 'ACTION_REVISION_CONFLICT' && versioned && record !== 'REJECTED') {
    return { ...cause, status: 412 };
  }
  return cause;
};

/** The refusals of a Product owner read that mean the same at every owner; anything else leaves the fact unknown. */
const productStatusCauses = new Map<number, StorefrontProblemCause>([
  [400, { code: 'REQUEST_INVALID' }],
  [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
  [429, { code: 'REQUEST_LIMIT_EXCEEDED' }],
]);

const productReadCause = <Failure>(failure: Failure, otherwise: StorefrontProblemCause): OwnerCause =>
  withOwnerDelay(
    (isStatusProblem(failure) ? productStatusCauses.get(failure.status) : undefined) ?? otherwise,
    failure,
  );

/** Visibility that Assortment did not verify is unavailable, never hidden and never visible. */
export const mapAssortmentReadFailure = <Failure>(failure: Failure): OwnerCause =>
  productReadCause(failure, { code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' });

export const mapCatalogProductPageFailure = <Failure>(failure: Failure): OwnerCause =>
  productReadCause(failure, { code: 'PRODUCT_DATA_UNAVAILABLE' });

/** Catalog's not-found, asked only for a disclosable Product, is the same public answer as a hidden one. */
export const mapCatalogProductDetailFailure = <Failure>(failure: Failure): OwnerCause =>
  isStatusProblem(failure) && failure.status === 404
    ? productVisibilityRefusals.NOT_DISCLOSABLE
    : mapCatalogProductPageFailure(failure);
