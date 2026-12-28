import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '@app/communications-contracts/communication-intake';
import {
  ObservationTenantIdSchema,
  ProviderObservationKeySchema,
  ProviderRefSchema,
} from '@app/communications-contracts/message-handoff';
import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Duration, Effect, Match, Option, Result, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Base64 } from 'effect/encoding';

import { providerKeyOf } from './configuration.ts';
import { providerReferenceOf } from './provider-reference.ts';
import { signingKeyOf } from './signing-secret.ts';

/**
 * The inbound half of the Messaging Adapter (#1598): it proves that a Resend webhook request is the one Resend signed
 * (#1651), correlates it with one Delivery Attempt (#1652) and says what its event proves (#1653). It asks nothing, keeps
 * nothing and sends nothing; it never logs or returns the body, a header, a signature or a secret.
 */

/**
 * Largest callback body read: the captured-notification limit of the Payment provider ingress
 * (`PAYMENT_NOTIFICATION_MAXIMUM_BYTES`, `@app/payment/payment-gateway-relay`), restated because that is another owner.
 */
export const RESEND_CALLBACK_MAXIMUM_BYTES = 65_536;

/**
 * How far the signed time may be from the server's, both ways: the Svix libraries' own tolerance
 * (`WEBHOOK_TOLERANCE_IN_SECONDS`, standard-webhooks; https://docs.svix.com/receiving/verifying-payloads/why). It judges
 * the time of this delivery of the webhook, never the age of the e-mail event.
 */
const TIMESTAMP_TOLERANCE = Duration.minutes(5);

const SIGNATURE_VERSION = 'v1';
const TIMESTAMP_PATTERN = /^\d{1,15}$/u;

const rejectedFields = {
  reason: Schema.Literals([
    /** Larger than the capture limit; nothing of it was read as evidence. */
    'TOO_LARGE',
    /** A signature header is missing or not of its form. */
    'HEADERS_INVALID',
    /** No signature of the request was made with a secret of this route. */
    'SIGNATURE_INVALID',
    /** Authentic, but signed too long ago or too far ahead. */
    'TIMESTAMP_OUTSIDE_TOLERANCE',
    /** The route has no usable signing secret. */
    'SECRET_UNUSABLE',
  ]),
};
const rejectedContract = Schema.TaggedStruct('ResendCallbackRejected', rejectedFields);

/** A callback that is not taken as evidence. The closed reason is all it carries. */
export const ResendCallbackRejected = Schema.TaggedError<typeof rejectedContract.Type>()(
  'ResendCallbackRejected',
  rejectedFields,
);
type Rejection = InstanceType<typeof ResendCallbackRejected>;
const rejected = (reason: Rejection['reason']) => new ResendCallbackRejected({ reason });

/** The three headers Svix signs a delivery with, exactly as received. */
export interface ResendCallbackHeaders {
  readonly id?: string | undefined;
  readonly signature?: string | undefined;
  readonly timestamp?: string | undefined;
}

export interface ResendCallbackRequest {
  readonly headers: ResendCallbackHeaders;
  /** The body exactly as received: a re-encoded one cannot verify. */
  readonly rawBody: Uint8Array;
  /** The server's own time of receipt. */
  readonly receivedAt: DateTime.Utc;
  /** Every secret of the route; more than one only while it is rotated. */
  readonly secrets: readonly Redacted.Redacted[];
}

/** A request proven to be one Resend signed. Being authentic grants no Tenant, attempt or Action authority. */
export interface VerifiedResendCallback {
  /** `svix-id`: the identity of the event, the same on every delivery of it. */
  readonly eventId: string;
  readonly rawBody: Uint8Array;
}

/** Compares every byte and never stops at the first difference, so the time taken says nothing about it. */
const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  let mismatch = false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      mismatch = true;
    }
  }
  return !mismatch;
};

/** The `v1` signatures of the space separated header; another version or an unreadable entry is no signature. */
const signaturesOf = (header: string): readonly Uint8Array[] =>
  header.split(' ').flatMap((entry) => {
    const separator = entry.indexOf(',');
    if (entry.slice(0, separator) !== SIGNATURE_VERSION) {
      return [];
    }
    const decoded = Base64.decode(entry.slice(separator + 1));
    return Result.isSuccess(decoded) ? [decoded.success] : [];
  });

const anyMatch = (candidates: readonly Uint8Array[], keys: readonly Uint8Array[], content: Uint8Array): boolean => {
  let matched = false;
  for (const key of keys) {
    const expected = hmac(sha256, key, content);
    for (const candidate of candidates) {
      if (sameBytes(candidate, expected)) {
        matched = true;
      }
    }
  }
  return matched;
};

/**
 * The Svix scheme (https://docs.svix.com/receiving/verifying-payloads/how-manual): HMAC-SHA256 over
 * `svix-id.svix-timestamp.rawBody` with the key of the secret, any `v1` entry of the signature header.
 */
export const verifyResendCallback = ({
  headers,
  rawBody,
  receivedAt,
  secrets,
}: ResendCallbackRequest): Effect.Effect<VerifiedResendCallback, Rejection> =>
  Effect.suspend(() => {
    if (rawBody.length > RESEND_CALLBACK_MAXIMUM_BYTES) {
      return Effect.fail(rejected('TOO_LARGE'));
    }
    const { id, signature, timestamp } = headers;
    if (id === undefined || id === '' || signature === undefined || timestamp === undefined) {
      return Effect.fail(rejected('HEADERS_INVALID'));
    }
    const signatures = signaturesOf(signature);
    if (!TIMESTAMP_PATTERN.test(timestamp) || signatures.length === 0) {
      return Effect.fail(rejected('HEADERS_INVALID'));
    }
    const keys = secrets.flatMap(signingKeyOf);
    if (keys.length === 0) {
      return Effect.fail(rejected('SECRET_UNUSABLE'));
    }
    if (!anyMatch(signatures, keys, concatBytes(utf8ToBytes(`${id}.${timestamp}.`), rawBody))) {
      return Effect.fail(rejected('SIGNATURE_INVALID'));
    }
    // whole seconds on both sides, as the signed time is
    const received = receivedAt.pipe(DateTime.startOf('second'), DateTime.toEpochMillis);
    return Math.abs(received - Number(timestamp) * 1000) > Duration.toMillis(TIMESTAMP_TOLERANCE)
      ? Effect.fail(rejected('TIMESTAMP_OUTSIDE_TOLERANCE'))
      : Effect.succeed({ eventId: id, rawBody });
  });

/** The server-owned scope of the route that received the callback. Nothing of a payload can choose it. */
export interface ResendCallbackScope {
  readonly accountRef: string;
  readonly environment: string;
  readonly tenantId: string;
}

export type ResendCallbackReading =
  | { readonly kind: 'OBSERVATION'; readonly observation: ProviderObservationInput }
  /**
   * Authentic, but not a readable event of its type: nothing is guessed from it. It is acknowledged, because a request
   * that can never be read again would only be redelivered until the provider disables the endpoint (T3-28).
   */
  | {
      /** The known type it named, if any: an unknown string is never carried. */
      readonly eventType?: MappedType;
      /** The tag of the decoding failure; never its message, which quotes the body. */
      readonly failure: string;
      readonly kind: 'UNREADABLE';
    }
  /** Authentic, and deliberately no evidence. */
  | {
      readonly kind: 'IGNORED';
      readonly reason:
        /** An event type that proves nothing the published observation can say. */
        | 'UNSUPPORTED_EVENT'
        /** A bounce whose type does not say what happened. */
        | 'UNQUALIFIED_BOUNCE'
        /** No usable correlation tags: not a submission of this adapter, or one that cannot be told apart. */
        | 'UNCORRELATED'
        /** The tags name another Tenant than the route's. */
        | 'FOREIGN_TENANT';
    }
  /**
   * Authentic evidence of the exact attempt that no closed outcome of the owner contract can say (#1653 GOLD F5, AC6): it is
   * reported as such and never translated into an observation. The contract for it is a named handoff to #1402/#1396.
   */
  | {
      readonly attemptId: string;
      readonly eventType: UnqualifiedEventType;
      readonly kind: 'UNQUALIFIED';
      readonly reason:
        /** Delivery was delayed by a temporary issue: no failure and no delivery, and the attempt's state stays. */
        | 'DELIVERY_DELAYED'
        /** The provider says it failed to send, for a reason not proven here to be a drop after acceptance. */
        | 'FAILURE_REASON_UNPROVEN';
    };

const DELIVERY_DELAYED = 'email.delivery_delayed';
const FAILED = 'email.failed';

/** The event types whose meaning is only partly in the owner contract. */
export const UnqualifiedEventTypeSchema = Schema.Literals([DELIVERY_DELAYED, FAILED]);
export type UnqualifiedEventType = typeof UnqualifiedEventTypeSchema.Type;

const ignored = (reason: Extract<ResendCallbackReading, { readonly kind: 'IGNORED' }>['reason']) =>
  ({ kind: 'IGNORED', reason }) as const;

const EventTypeSchema = Schema.fromJsonString(Schema.Struct({ type: Schema.String }));

const MAPPED_TYPES = [
  'email.bounced',
  'email.delivered',
  DELIVERY_DELAYED,
  FAILED,
  'email.sent',
  'email.suppressed',
] as const;

/**
 * The `email.failed` reasons that prove the provider accepted the e-mail and then did not send it
 * (https://resend.com/docs/webhooks/emails/failed: the event fires before anything is sent). Only the documented reason is
 * named; any other stays unqualified evidence.
 */
type MappedType = (typeof MAPPED_TYPES)[number];

const DROP_AFTER_ACCEPTANCE_REASONS: ReadonlySet<string> = new Set(['reached_daily_quota']);

/** Only the fields the correlation and the mapping read: addresses, subject and the rest are never decoded. */
const EmailEventSchema = Schema.fromJsonString(
  Schema.Struct({
    created_at: Schema.DateTimeUtcFromString,
    data: Schema.Struct({
      bounce: Schema.optionalKey(
        Schema.Struct({ subType: Schema.optionalKey(Schema.String), type: Schema.optionalKey(Schema.String) }),
      ),
      /** Absent, the observation still names its attempt by the tags and carries no provider reference (#1650 GOLD G). */
      email_id: Schema.optionalKey(Schema.String),
      failed: Schema.optionalKey(Schema.Struct({ reason: Schema.optionalKey(Schema.String) })),
      tags: Schema.optionalKey(
        Schema.Struct({
          ontos_attempt: Schema.optionalKey(Schema.String),
          ontos_intent: Schema.optionalKey(Schema.String),
          ontos_tenant: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
    type: Schema.Literals(MAPPED_TYPES),
  }),
);
type EmailEvent = typeof EmailEventSchema.Type;

type Evidence = ProviderObservationInput['evidence'];

const failedWith = (failureClass: 'BOUNCED_PERMANENT' | 'BOUNCED_TRANSIENT' | 'DROPPED_BY_PROVIDER') =>
  Option.some<Evidence>({ basis: 'PROVIDER_EVENT', failureClass, kind: 'DELIVERY_FAILED' });

/** A drop by the provider's own suppression list is a drop like any other (AD-5); its subtype stays with the provider. */
const droppedBySuppressionList = failedWith('DROPPED_BY_PROVIDER');

/** The permanent bounce subtypes that name the provider's suppression list (the official example is `Suppressed`). */
const SUPPRESSION_LIST_SUBTYPES: ReadonlySet<string> = new Set(['OnAccountSuppressionList', 'Suppressed']);

/**
 * What a bounce proves (https://resend.com/docs/webhooks/emails/bounced, .../dashboard/emails/email-bounces; #1653 GOLD F3).
 * A permanent bounce is the recipient server's permanent rejection, whatever its subtype says or whether it has one; only a
 * subtype that names the provider's own suppression list proves a drop by the provider instead. The two pages name the
 * temporary type differently.
 */
const bounceEvidenceOf = (bounce: EmailEvent['data']['bounce']): Option.Option<Evidence> => {
  if (bounce?.type === 'Permanent') {
    return bounce.subType !== undefined && SUPPRESSION_LIST_SUBTYPES.has(bounce.subType)
      ? droppedBySuppressionList
      : failedWith('BOUNCED_PERMANENT');
  }
  return bounce?.type === 'Transient' || bounce?.type === 'Temporary' ? failedWith('BOUNCED_TRANSIENT') : Option.none();
};

type Qualification =
  | { readonly evidence: Evidence; readonly kind: 'EVIDENCE' }
  | Omit<Extract<ResendCallbackReading, { readonly kind: 'UNQUALIFIED' }>, 'attemptId'>
  | { readonly kind: 'UNQUALIFIED_BOUNCE' };

const proven = (evidence: Option.Option<Evidence>): Qualification =>
  Option.match(evidence, {
    onNone: () => ({ kind: 'UNQUALIFIED_BOUNCE' }),
    onSome: (value) => ({ evidence: value, kind: 'EVIDENCE' }),
  });

/**
 * What one event proves about the attempt (#1653). `delivered` is the recipient's mail server taking the message, never
 * the inbox. No event proves a non-acceptance. A delay or a failure of an unproven reason is said as unqualified evidence.
 */
const qualificationOf = ({ data, type }: EmailEvent): Qualification =>
  Match.value(type).pipe(
    Match.when('email.sent', () =>
      proven(Option.some<Evidence>({ basis: 'PROVIDER_EVENT', kind: 'ACCEPTANCE_PROVEN' })),
    ),
    Match.when('email.delivered', () =>
      proven(Option.some<Evidence>({ basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' })),
    ),
    Match.when('email.bounced', () => proven(bounceEvidenceOf(data.bounce))),
    Match.when('email.suppressed', () => proven(droppedBySuppressionList)),
    Match.when(DELIVERY_DELAYED, (eventType): Qualification => ({
      eventType,
      kind: 'UNQUALIFIED',
      reason: 'DELIVERY_DELAYED',
    })),
    Match.when(FAILED, (eventType): Qualification => {
      const reason = data.failed?.reason;
      return reason !== undefined && DROP_AFTER_ACCEPTANCE_REASONS.has(reason)
        ? proven(failedWith('DROPPED_BY_PROVIDER'))
        : { eventType, kind: 'UNQUALIFIED', reason: 'FAILURE_REASON_UNPROVEN' };
    }),
    Match.exhaustive,
  );

const isMappedType = Schema.is(Schema.Literals(MAPPED_TYPES));
const isAttemptId = Schema.is(DeliveryAttemptIdSchema);
const isIntentId = Schema.is(MessageIntentIdSchema);
const isTenantId = Schema.is(ObservationTenantIdSchema);

const utf8 = new TextDecoder();

const unreadable = (failure: string, eventType?: MappedType): ResendCallbackReading =>
  eventType === undefined ? { failure, kind: 'UNREADABLE' } : { eventType, failure, kind: 'UNREADABLE' };

/**
 * The one attempt the server tagged the submission with, in the route's own Tenant (#1652). A tag never selects a scope,
 * and nothing is ever correlated by an address, a subject or a time.
 */
const readingOf = (
  event: EmailEvent,
  eventId: string,
  { accountRef, environment, tenantId }: ResendCallbackScope,
): ResendCallbackReading => {
  const { tags } = event.data;
  const attemptId = tags?.ontos_attempt?.toLowerCase();
  const intentId = tags?.ontos_intent?.toLowerCase();
  const claimed = tags?.ontos_tenant?.toLowerCase();
  if (!isAttemptId(attemptId) || !isIntentId(intentId) || !isTenantId(claimed)) {
    return ignored('UNCORRELATED');
  }
  if (claimed !== tenantId.toLowerCase()) {
    return ignored('FOREIGN_TENANT');
  }
  const qualification = qualificationOf(event);
  if (qualification.kind === 'UNQUALIFIED_BOUNCE') {
    return ignored('UNQUALIFIED_BOUNCE');
  }
  if (qualification.kind === 'UNQUALIFIED') {
    return { ...qualification, attemptId };
  }
  // the same function as the receipt of the submission, so both name one e-mail by one reference; a long id is its hash. An
  // e-mail id no reference can stand for (empty, or over the bound) names nothing: the tags already name the attempt, so the
  // event is still its observation, only without a reference
  const { email_id: emailId } = event.data;
  const providerRef = emailId === undefined ? Option.none<string>() : providerReferenceOf(emailId);
  const observationKey = providerReferenceOf(eventId);
  if (Option.isNone(observationKey)) {
    return unreadable('REFERENCE_UNREPRESENTABLE', event.type);
  }
  const observation: ProviderObservationInput = {
    attemptId,
    evidence: qualification.evidence,
    intentId,
    observationKey: ProviderObservationKeySchema.make(observationKey.value),
    // when the event was created, never when this delivery of it was signed
    observedAt: event.created_at,
    providerKey: providerKeyOf('resend', accountRef, environment),
    tenantId: claimed,
  };
  return {
    kind: 'OBSERVATION',
    observation: Option.match(providerRef, {
      onNone: () => observation,
      onSome: (reference) => ({ ...observation, providerRef: ProviderRefSchema.make(reference) }),
    }),
  };
};

/**
 * What a verified callback says to the owner of the history: one observation, unqualified evidence, deliberately nothing,
 * or that it cannot be read. Being authentic already, it is never refused.
 */
export const readResendCallback = (
  { eventId, rawBody }: VerifiedResendCallback,
  scope: ResendCallbackScope,
): ResendCallbackReading => {
  // the signature covered these very bytes; a parse failure quotes them, so only its tag leaves here
  const text = utf8.decode(rawBody);
  const typed = Schema.decodeUnknownResult(EventTypeSchema)(text);
  if (Result.isFailure(typed)) {
    return unreadable(typed.failure._tag);
  }
  const { type } = typed.success;
  if (!isMappedType(type)) {
    return ignored('UNSUPPORTED_EVENT');
  }
  const event = Schema.decodeUnknownResult(EmailEventSchema)(text);
  return Result.isFailure(event) ? unreadable(event.failure._tag, type) : readingOf(event.success, eventId, scope);
};
