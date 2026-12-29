import {
  StorefrontChannelSchema,
  StorefrontCorrelationIdSchema,
  storefrontNoticeCatalogue,
  storefrontProblemCatalogue,
} from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts';
import { Context, Effect, Metric, Option, References, Schema, Struct } from 'effect';

import { channelRouteBody, channelRouteKeys, channelRoutes } from './channel-routes.ts';

const OutcomeClassSchema = Schema.Literals([
  'accepted',
  'commit_unconfirmed',
  'defect',
  'limit',
  'owner_unavailable',
  'partial',
  'rejected',
  'success',
]);
type OutcomeClass = typeof OutcomeClassSchema.Type;

/** Low-cardinality grouping for error, refusal, limit, outage and partial rates. */
const outcomeClasses = {
  ACTION_ALREADY_COMMITTED: 'rejected',
  ACTION_APPROVAL_REQUIRED: 'rejected',
  ACTION_AUTHENTICATION_REQUIRED: 'rejected',
  ACTION_COMMIT_UNCONFIRMED: 'commit_unconfirmed',
  ACTION_IDEMPOTENCY_CONFLICT: 'rejected',
  ACTION_IDEMPOTENCY_KEY_REQUIRED: 'rejected',
  ACTION_INVALID_INPUT: 'rejected',
  ACTION_PERMISSION_DENIED: 'rejected',
  ACTION_RATE_LIMITED: 'limit',
  ACTION_REVISION_CONFLICT: 'rejected',
  ACTION_REVISION_REQUIRED: 'rejected',
  ACTION_SERVICE_UNAVAILABLE: 'owner_unavailable',
  ASSORTMENT_VERIFICATION_UNAVAILABLE: 'owner_unavailable',
  AUTHORIZATION_UNAVAILABLE: 'owner_unavailable',
  CONSENT_NOT_FOUND: 'rejected',
  CONSENT_NOTICE_INVALID: 'rejected',
  CONSENT_UPDATE_REJECTED: 'rejected',
  CONTENT_CHANGES_RESTART_REQUIRED: 'rejected',
  CONTENT_LANGUAGE_MISSING: 'rejected',
  CONTENT_NOT_FOUND: 'rejected',
  CONTENT_UNAVAILABLE: 'owner_unavailable',
  CUSTOMER_DATA_NOT_FOUND: 'rejected',
  CUSTOMER_DATA_UNAVAILABLE: 'owner_unavailable',
  CUSTOMER_ENROLLMENT_NOT_FOUND: 'rejected',
  CUSTOMER_SESSION_EXPIRED: 'rejected',
  CUSTOMER_SESSION_INVALID: 'rejected',
  CUSTOMER_SESSION_REQUIRED: 'rejected',
  INTERNAL_ERROR: 'defect',
  INVITATION_EMAIL_UNVERIFIED: 'rejected',
  INVITATION_EXPIRED: 'rejected',
  INVITATION_NOT_AUTHORIZED: 'rejected',
  INVITATION_NOT_FOUND: 'rejected',
  INVITATION_RECIPIENT_MISMATCH: 'rejected',
  MARKET_SELECTION_REQUIRED: 'rejected',
  MARKET_UNAVAILABLE_FOR_SELECTION: 'rejected',
  ORIGIN_NOT_ALLOWED: 'rejected',
  OWNER_SERVICE_TIMEOUT: 'limit',
  PARTIAL: 'partial',
  PORTAL_ACCOUNT_DISABLED: 'rejected',
  PORTAL_CREDENTIALS_INVALID: 'rejected',
  PORTAL_CURRENT_PASSWORD_INVALID: 'rejected',
  PORTAL_EMAIL_UNVERIFIED: 'rejected',
  PORTAL_LINK_INVALID: 'rejected',
  PORTAL_SESSION_LIMIT_REACHED: 'rejected',
  PRODUCT_DATA_UNAVAILABLE: 'owner_unavailable',
  PRODUCT_NOT_FOUND_OR_VISIBLE: 'rejected',
  PROFILE_ACCESS_DENIED: 'rejected',
  PROFILE_RECONCILIATION_REQUIRED: 'rejected',
  PROPOSAL_ACCEPTED: 'accepted',
  REQUEST_INVALID: 'rejected',
  REQUEST_LIMIT_EXCEEDED: 'limit',
  REQUEST_TOO_LARGE: 'limit',
  SAVED_ADDRESS_RECONCILIATION_REQUIRED: 'rejected',
  SEARCH_RESTART_REQUIRED: 'rejected',
  SEARCH_UNAVAILABLE: 'owner_unavailable',
  SELECTION_REQUIRED: 'rejected',
  STOREFRONT_AUTHENTICATION_FAILED: 'rejected',
  STOREFRONT_CHANNEL_FORBIDDEN: 'rejected',
  STOREFRONT_CONFIGURATION_UNAVAILABLE: 'defect',
  STOREFRONT_NOT_CURRENT: 'rejected',
  STOREFRONT_NOT_PERMITTED: 'rejected',
  SUCCESS: 'success',
} as const satisfies Record<StorefrontProblemCode | 'PARTIAL' | 'PROPOSAL_ACCEPTED' | 'SUCCESS', OutcomeClass>;

const identifier = Schema.String.check(Schema.isPattern(/^[\w.:@-]{1,200}$/u));
const clientPrincipalId = identifier.pipe(Schema.brand('ClientPrincipalId'), Schema.decodeTo(Schema.String));
const invocationId = identifier.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String));
const storefrontAppId = identifier.pipe(Schema.brand('StorefrontAppId'), Schema.decodeTo(Schema.String));
const tenantId = identifier.pipe(Schema.brand('TenantId'), Schema.decodeTo(Schema.String));

const noticeCode = Schema.Literals(Struct.keys(storefrontNoticeCatalogue));

/**
 * Other owners admit identifiers this log line does not, such as a client binding's Storefront name. Such a value is
 * left out by itself, so the request is still recorded.
 */
const omittedWhenUnusable = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

const searchMillis = omittedWhenUnusable(Schema.Int.check(Schema.isBetween({ maximum: 60_000, minimum: 0 })));

/**
 * The complete allowlist of one request's operational record. It has no field for a credential,
 * body, address or query value, and any other property is dropped. It is a diagnostic, never proof
 * of a commit and never an authorization.
 */
/** The edge configurations a request can find missing or too small, named for the operator who sets them. */
export const StorefrontConfigurationReasonSchema = Schema.Literals(['route_limits']);
export type StorefrontConfigurationReason = typeof StorefrontConfigurationReasonSchema.Type;

/**
 * Why a priced listing answered its verified Products without prices, for the operator, never the shopper, who gets one
 * answer for each: Pricing refused (`pricing_denied`), Shell issued no Pricing grant (`pricing_grant_unavailable`),
 * Pricing could not decide the set (`pricing_incomplete`), answered nothing usable in time (`pricing_unavailable`), or
 * answered what does not pair with the purchases asked (`pricing_mismatch`), which can be another customer's answer.
 */
export const StorefrontPartialReasonSchema = Schema.Literals([
  'pricing_denied',
  'pricing_grant_unavailable',
  'pricing_incomplete',
  'pricing_mismatch',
  'pricing_unavailable',
]);
export type StorefrontPartialReason = typeof StorefrontPartialReasonSchema.Type;

const ChannelRequestRecordSchema = Schema.Struct({
  actorKind: Schema.Literals(['application', 'b2b', 'guest', 'retail']),
  channel: Schema.optionalKey(StorefrontChannelSchema),
  clientPrincipalId: omittedWhenUnusable(clientPrincipalId),
  compositionRevision: omittedWhenUnusable(identifier),
  /**
   * Which edge configuration a `STOREFRONT_CONFIGURATION_UNAVAILABLE` answer lacked, for the operator: the route's
   * limit entry, or an owner attempt budget too small for a business buyer's question. Never customer data.
   */
  configurationReason: Schema.optionalKey(StorefrontConfigurationReasonSchema),
  correlationId: StorefrontCorrelationIdSchema,
  /** The owner whose answer ended the request as it did: a delegation audience, never a customer value. */
  failedOwner: omittedWhenUnusable(identifier),
  invocationId: omittedWhenUnusable(invocationId),
  latencyMillis: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  noticeCodes: Schema.optionalKey(Schema.Array(noticeCode).check(Schema.isMaxLength(10))),
  outcomeCode: Schema.Literals([...Struct.keys(storefrontProblemCatalogue), 'PARTIAL', 'PROPOSAL_ACCEPTED', 'SUCCESS']),
  ownerCapability: omittedWhenUnusable(identifier),
  /** Every owner the request called, in the order it first asked each of them. */
  ownersCalled: Schema.optionalKey(Schema.Array(identifier).check(Schema.isMaxLength(20))),
  /** Why a `PARTIAL` answer is partial, where the edge chose it: a closed cause, never a value of the request. */
  partialReason: Schema.optionalKey(StorefrontPartialReasonSchema),
  routeKey: Schema.Literals([...channelRouteKeys, 'unmatched']),
  searchDelegationMillis: searchMillis,
  searchOwnerMillis: searchMillis,
  searchPreRegistryMillis: searchMillis,
  searchRegistryMillis: searchMillis,
  status: Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 })),
  storefrontAppId: omittedWhenUnusable(storefrontAppId),
  tenantId: omittedWhenUnusable(tenantId),
});
export type ChannelRequestRecord = typeof ChannelRequestRecordSchema.Type;

/** The capability prefix of each owner a request delegates to, by the audience it asks for. */
const ownerCapabilityPrefixes = {
  assortment: 'commerce.assortment.',
  availability: 'commerce.availability.',
  catalog: 'commerce.catalog.',
  'commerce-cart': 'commerce.cart.',
  'commerce-customer-context': 'commerce.customer-context.',
  'commerce-market-catalog': 'commerce.market-catalog.',
  'commerce-order': 'commerce.order.',
  'commerce-search': 'commerce.search.',
  content: 'commerce.content.',
  inventory: 'commerce.inventory.',
  'payment-term-catalog': 'payment.term-catalog.',
  pricing: 'commerce.pricing.',
  privacy: 'privacy.core.',
  promotion: 'commerce.promotion.',
  'storefront-registry': 'commerce.storefront-registry.',
  // Demo divergence: the owners only the demo storefronts reach (`demo-storefront-groups.ts`).
  merchandise: 'demo.merchandise.',
  'shell-super-app': 'shell-super-app.',
  tax: 'commerce.tax.',
  'work-tasks': 'work.tasks.',
} as const;

/** Only a declared capability of this owner can disambiguate a failure. */
export const ownerCapabilityOf = (
  declared: readonly string[],
  owner: string,
  explicit?: string,
): string | undefined => {
  const prefix = Object.entries(ownerCapabilityPrefixes).find(([audience]) => audience === owner)?.[1];
  const own = prefix === undefined ? [] : declared.filter((capability) => capability.startsWith(prefix));
  if (explicit !== undefined) {
    return own.find((capability) => capability === explicit);
  }
  return own.length === 1 ? own[0] : undefined;
};

/** Whether a declared capability belongs to an owner this edge names, so a new owner cannot be left unnamed. */
export const isNamedOwnerCapability = (capability: string): boolean =>
  Object.values(ownerCapabilityPrefixes).some((prefix) => capability.startsWith(prefix));

/**
 * The owners one request called, in order, and the owner whose answer ended it with the public code that answer became.
 * The code lets the record ignore a failure the request recovered from, such as an optional read.
 */
export interface OwnerTrail {
  readonly called: readonly string[];
  readonly failed?: { readonly capability?: string; readonly code: string; readonly owner: string };
}

export const ownerFailureOf = (trail: OwnerTrail, code: string, capability?: string): OwnerTrail => {
  const owner = trail.called.at(-1);
  return owner === undefined
    ? trail
    : { ...trail, failed: { code, owner, ...(capability === undefined ? undefined : { capability }) } };
};

type OwnerFacts = Pick<ChannelRequestRecord, 'failedOwner' | 'ownerCapability' | 'ownersCalled'>;

/** What a request's owner trail adds to its record: the owners called, and the owner behind a failure it ended with. */
export const ownerFactsOf = (
  trail: OwnerTrail,
  { outcomeCode, routeKey }: Pick<ChannelRequestRecord, 'outcomeCode' | 'routeKey'>,
): OwnerFacts => {
  const facts: { -readonly [Key in keyof OwnerFacts]: OwnerFacts[Key] } = {};
  if (trail.called.length > 0) {
    facts.ownersCalled = [...new Set(trail.called)];
  }
  if (trail.failed?.code === outcomeCode) {
    facts.failedOwner = trail.failed.owner;
    const declared = routeKey === 'unmatched' ? [] : channelRoutes[routeKey].ownerCalls;
    const capability = ownerCapabilityOf(declared, trail.failed.owner, trail.failed.capability);
    if (capability !== undefined) {
      facts.ownerCapability = capability;
    }
  }
  return facts;
};

const noticed = { notices: Schema.Struct({ code: noticeCode }).pipe(Schema.Array, Schema.optionalKey) };

/**
 * What a successful answer states it could not resolve: notices of its resources, an unavailable section, or prices a
 * priced listing could not release.
 */
const decodeAnswerGaps = Schema.decodeUnknownOption(
  Schema.Struct({
    ...noticed,
    completeness: Schema.optionalKey(Schema.String),
    items: Schema.Struct(noticed).pipe(Schema.Array, Schema.optionalKey),
    pricing: Schema.optionalKey(Schema.Struct({ state: Schema.String })),
  }),
);

/** The outcome of a request that was answered successfully: an answer that states a gap is partial, not a success. */
export const answeredOutcome = <Answer>(
  answer: Answer,
): Pick<ChannelRequestRecord, 'noticeCodes' | 'outcomeCode' | 'status'> => {
  const gaps = Option.getOrUndefined(decodeAnswerGaps(answer));
  const notices = [gaps, ...(gaps?.items ?? [])].flatMap((resource) => resource?.notices ?? []);
  if (notices.length > 0) {
    return { noticeCodes: [...new Set(notices.map(({ code }) => code))], outcomeCode: 'PARTIAL', status: 200 };
  }
  const partial = gaps?.completeness === 'PARTIAL' || gaps?.pricing?.state === 'unavailable';
  return { outcomeCode: partial ? 'PARTIAL' : 'SUCCESS', status: 200 };
};

/*
 * The edge's rates, by route. A metric is tagged with the route key and, for an error, the outcome class: both are
 * closed sets, so no profile, Counterparty, Tenant, client or request value can become a tag.
 */
const requestsTotal = Metric.counter('ontos_storefront_requests_total', {
  description: 'Requests the Commerce Storefront edge answered, by route.',
  incremental: true,
});
const errorsTotal = Metric.counter('ontos_storefront_errors_total', {
  description:
    'Requests the edge answered with a refusal, outage, defect or unconfirmed commit, by route and outcome class.',
  incremental: true,
});
const limitsReachedTotal = Metric.counter('ontos_storefront_limit_reached_total', {
  description: 'Requests the edge refused or ended at one of its limits, by route.',
  incremental: true,
});
const partialsTotal = Metric.counter('ontos_storefront_partial_total', {
  description:
    'Requests the edge answered with a partial answer, such as Products without the prices asked for, by route and, where the edge chose it, the closed reason.',
  incremental: true,
});

/** The outcome classes that count as an error; a limit is its own rate, and a partial answer is an answer. */
const errorClasses: ReadonlySet<OutcomeClass> = new Set([
  'commit_unconfirmed',
  'defect',
  'owner_unavailable',
  'rejected',
]);

const countRequest = (
  { partialReason, routeKey }: Pick<ChannelRequestRecord, 'partialReason' | 'routeKey'>,
  outcomeClass: OutcomeClass,
) =>
  requestsTotal.pipe(
    Metric.withAttributes({ routeKey }),
    Metric.update(1),
    Effect.andThen(
      errorClasses.has(outcomeClass)
        ? errorsTotal.pipe(Metric.withAttributes({ outcomeClass, routeKey }), Metric.update(1))
        : Effect.void,
    ),
    Effect.andThen(
      outcomeClass === 'limit'
        ? limitsReachedTotal.pipe(Metric.withAttributes({ routeKey }), Metric.update(1))
        : Effect.void,
    ),
    Effect.andThen(
      outcomeClass === 'partial'
        ? partialsTotal.pipe(
            Metric.withAttributes(partialReason === undefined ? { routeKey } : { partialReason, routeKey }),
            Metric.update(1),
          )
        : Effect.void,
    ),
  );

/**
 * Effect merges ambient annotations, log span names and metric labels into the output after schema validation.
 * A question starts with none of them: only the edge's own fields may reach a log, its trace event or a counter.
 */
const questionDiagnostics = Context.make(References.CurrentLogAnnotations, {}).pipe(
  Context.add(References.CurrentLogSpans, []),
  Context.add(Metric.CurrentMetricAttributes, {}),
);
const questionRoutes = new Set<ChannelRequestRecord['routeKey']>(
  channelRouteKeys.filter((key) => channelRouteBody(key) === 'question'),
);

export const channelDiagnosticContext = (routeKey: ChannelRequestRecord['routeKey']) =>
  questionRoutes.has(routeKey) ? questionDiagnostics : Context.empty();

/**
 * Writes through the existing Effect logger. An unusable record never changes the request result. A Pricing answer
 * that does not pair with the purchases asked can be another customer's, so it is an error to alert on, though the
 * shopper got the verified Products without any price.
 */
export const recordChannelRequest = (record: ChannelRequestRecord): Effect.Effect<void> =>
  Schema.decodeEffect(ChannelRequestRecordSchema)(record).pipe(
    Effect.flatMap((safe) =>
      (safe.partialReason === 'pricing_mismatch'
        ? Effect.logError('Commerce storefront request')
        : Effect.logInfo('Commerce storefront request')
      ).pipe(
        Effect.annotateLogs({ ...safe, outcomeClass: outcomeClasses[safe.outcomeCode] }),
        Effect.andThen(countRequest(safe, outcomeClasses[safe.outcomeCode])),
      ),
    ),
    Effect.catchTag('SchemaError', () => Effect.logWarning('Commerce storefront request record rejected')),
    Effect.provideContext(channelDiagnosticContext(record.routeKey)),
  );
