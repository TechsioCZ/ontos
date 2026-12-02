import {
  StorefrontChannelSchema,
  StorefrontCorrelationIdSchema,
  storefrontNoticeCatalogue,
  storefrontProblemCatalogue,
} from '@app/commerce-storefront-api-contracts';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts';
import { Effect, Option, Schema, Struct } from 'effect';

import { channelRouteKeys } from './channel-routes.ts';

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
  ACTION_SERVICE_UNAVAILABLE: 'owner_unavailable',
  ASSORTMENT_VERIFICATION_UNAVAILABLE: 'owner_unavailable',
  AUTHORIZATION_UNAVAILABLE: 'owner_unavailable',
  CONSENT_UPDATE_REJECTED: 'rejected',
  CUSTOMER_DATA_NOT_FOUND: 'rejected',
  CUSTOMER_DATA_UNAVAILABLE: 'owner_unavailable',
  CUSTOMER_SESSION_EXPIRED: 'rejected',
  CUSTOMER_SESSION_INVALID: 'rejected',
  CUSTOMER_SESSION_REQUIRED: 'rejected',
  INTERNAL_ERROR: 'defect',
  INVITATION_EXPIRED: 'rejected',
  INVITATION_NOT_AUTHORIZED: 'rejected',
  MARKET_SELECTION_REQUIRED: 'rejected',
  MARKET_UNAVAILABLE_FOR_SELECTION: 'rejected',
  OWNER_SERVICE_TIMEOUT: 'limit',
  PARTIAL: 'partial',
  PRODUCT_DATA_UNAVAILABLE: 'owner_unavailable',
  PRODUCT_NOT_FOUND_OR_VISIBLE: 'rejected',
  PROFILE_ACCESS_DENIED: 'rejected',
  PROFILE_RECONCILIATION_REQUIRED: 'rejected',
  PROPOSAL_ACCEPTED: 'accepted',
  REQUEST_INVALID: 'rejected',
  REQUEST_LIMIT_EXCEEDED: 'limit',
  REQUEST_TOO_LARGE: 'limit',
  SAVED_ADDRESS_RECONCILIATION_REQUIRED: 'rejected',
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

/**
 * The complete allowlist of one request's operational record. It has no field for a credential,
 * body, address or query value, and any other property is dropped. It is a diagnostic, never proof
 * of a commit and never an authorization.
 */
const ChannelRequestRecordSchema = Schema.Struct({
  actorKind: Schema.Literals(['application', 'b2b', 'guest', 'retail']),
  channel: Schema.optionalKey(StorefrontChannelSchema),
  clientPrincipalId: omittedWhenUnusable(clientPrincipalId),
  compositionRevision: omittedWhenUnusable(identifier),
  correlationId: StorefrontCorrelationIdSchema,
  invocationId: omittedWhenUnusable(invocationId),
  latencyMillis: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  noticeCodes: Schema.optionalKey(Schema.Array(noticeCode).check(Schema.isMaxLength(10))),
  outcomeCode: Schema.Literals([...Struct.keys(storefrontProblemCatalogue), 'PARTIAL', 'PROPOSAL_ACCEPTED', 'SUCCESS']),
  ownerCapability: omittedWhenUnusable(identifier),
  routeKey: Schema.Literals([...channelRouteKeys, 'unmatched']),
  status: Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 100 })),
  storefrontAppId: omittedWhenUnusable(storefrontAppId),
  tenantId: omittedWhenUnusable(tenantId),
});
export type ChannelRequestRecord = typeof ChannelRequestRecordSchema.Type;

const noticed = { notices: Schema.optionalKey(Schema.Array(Schema.Struct({ code: noticeCode }))) };

/** What a successful answer states it could not resolve: notices of its resources, or an unavailable section. */
const decodeAnswerGaps = Schema.decodeUnknownOption(
  Schema.Struct({
    ...noticed,
    completeness: Schema.optionalKey(Schema.String),
    items: Schema.optionalKey(Schema.Array(Schema.Struct(noticed))),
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
  return { outcomeCode: gaps?.completeness === 'PARTIAL' ? 'PARTIAL' : 'SUCCESS', status: 200 };
};

/** Writes through the existing Effect logger. An unusable record never changes the request result. */
export const recordChannelRequest = (record: ChannelRequestRecord): Effect.Effect<void> =>
  Schema.decodeEffect(ChannelRequestRecordSchema)(record).pipe(
    Effect.flatMap((safe) =>
      Effect.logInfo('Commerce storefront request').pipe(
        Effect.annotateLogs({ ...safe, outcomeClass: outcomeClasses[safe.outcomeCode] }),
      ),
    ),
    Effect.catchTag('SchemaError', () => Effect.logWarning('Commerce storefront request record rejected')),
  );
