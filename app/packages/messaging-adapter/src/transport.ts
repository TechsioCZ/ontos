import type { MessageHandoffOutcome, MessageHandoffResult } from '@app/communications-contracts/message-handoff';
import { ProviderRefSchema } from '@app/communications-contracts/message-handoff';
import type {
  BindResult,
  CallAuthorization,
  MessageTransport,
  NotSubmittedOutcome,
  PreparedSubmission,
  ProviderBinding,
} from '@app/communications-contracts/prepared-submission';
import { checkCloudflareEmail, cloudflareSendUrl, makeCloudflareEmailDelivery } from '@app/email-delivery/cloudflare';
import type { CloudflareEmailApiConfig } from '@app/email-delivery/cloudflare';
import { DEFAULT_RESEND_TIMEOUT, makeResendEmailDelivery, RESEND_EMAILS_ENDPOINT } from '@app/email-delivery/resend';
import { EmailDeliveryAcceptanceIndeterminate } from '@app/email-delivery/server';
import type { EmailDeliveryMessage, EmailDeliveryServiceContract } from '@app/email-delivery/server';
import { Cause, Duration, Effect, Exit, Option, Redacted } from 'effect';
import { HttpClient, HttpClientError } from 'effect/http';

import type { ProviderConfiguration, ProviderSender } from './configuration.ts';
import { contentDigestOf } from './content-digest.ts';
import { idempotencyKeyOf } from './idempotency-key.ts';
import { providerReferenceOf } from './provider-reference.ts';

/**
 * The submission half of the Messaging Adapter (#1598): it binds one prepared Delivery Attempt to the Tenant's approved
 * sender without any I/O, and submits exactly that content when asked for exactly that attempt, once. It chooses no content
 * and no recipient, asks no owner, keeps nothing and never retries. Whether a call may be made is Communications' decision
 * (the committed call permit); the idempotency key is a protection at the provider, never an authority to call.
 */

/** A provider that answered; a status outside the range the published outcome holds is not carried. */
const providerStatusOf = (status: number | undefined) =>
  status !== undefined && status >= 100 && status <= 599 ? { providerStatus: status } : {};

/**
 * A client that never makes a request. The email transport over it checks a message exactly as a submission does and stops
 * where the request would start, so `bind` proves a malformed message with the transport's own rules and no I/O (#1602).
 */
const noRequest = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'checked, never sent', request }),
    }),
  ),
);

/** The sender of one Tenant with the email transport built for exactly its account. */
interface Transport {
  readonly callTimeoutMs: number;
  /** The same transport over `noRequest`: it answers whether the message is one the transport would send. */
  readonly check: EmailDeliveryServiceContract['send'];
  readonly send: EmailDeliveryServiceContract['send'];
  readonly sender: ProviderSender;
}

/**
 * The Cloudflare transport's check of a message: its own rules, then the stop where the request would start, as the Resend
 * transport over `noRequest` ends.
 */
const checkCloudflare =
  (configuration: CloudflareEmailApiConfig): EmailDeliveryServiceContract['send'] =>
  (message) =>
    checkCloudflareEmail(configuration, message).pipe(
      Effect.flatMap(() => Effect.fail(new EmailDeliveryAcceptanceIndeterminate({ reason: 'transport' }))),
    );

/** The send and the no-request check of one sender's transport, each over the provider that sender submits through. */
const deliveriesOf = (
  sender: ProviderSender,
  timeout: Duration.Input,
  fetchImpl: typeof globalThis.fetch,
): Effect.Effect<
  readonly [EmailDeliveryServiceContract, EmailDeliveryServiceContract],
  never,
  HttpClient.HttpClient
> => {
  if (sender.provider === 'cloudflare') {
    const configuration = {
      accountId: sender.accountRef,
      apiToken: sender.delivery.apiKey,
      from: sender.delivery.from,
      timeout,
    };
    return Effect.succeed([
      makeCloudflareEmailDelivery(configuration, fetchImpl),
      { send: checkCloudflare(configuration) },
    ]);
  }
  const delivery = { ...sender.delivery, timeout };
  return Effect.all(
    [
      makeResendEmailDelivery(delivery),
      makeResendEmailDelivery(delivery).pipe(Effect.updateService(HttpClient.HttpClient, () => noRequest)),
    ],
    { concurrency: 1 },
  );
};

const transportOf = (fetchImpl: typeof globalThis.fetch) =>
  Effect.fnUntraced(function* transport([tenant, sender]: readonly [string, ProviderSender]) {
    // the transport's own default, handed to it explicitly: the timeout the caller plans with is the one the request is held to
    const timeout = sender.delivery.timeout ?? DEFAULT_RESEND_TIMEOUT;
    const [{ send }, { send: check }] = yield* deliveriesOf(sender, timeout, fetchImpl);
    const callTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(timeout));
    return [tenant, { callTimeoutMs, check, send, sender } satisfies Transport] as const;
  });

/** Only the declared fields of the published result: nothing of a receipt or an error is ever spread into it. */
const resultOf = (
  { attemptId, intentId, tenantId }: CallAuthorization,
  outcome: MessageHandoffOutcome,
): MessageHandoffResult => ({ attemptId, intentId, outcome, tenantId });

/** What the answer of the one request proves about it (#1649, #1650). */
const answerOf = (
  send: Transport['send'],
  providerKey: ProviderSender['providerKey'],
  attemptId: CallAuthorization['attemptId'],
  message: EmailDeliveryMessage,
): Effect.Effect<MessageHandoffOutcome> =>
  // suspended, so that a transport that throws while it builds the request is contained like one that dies
  Effect.suspend(() => send(message)).pipe(
    Effect.map(({ id }): MessageHandoffOutcome =>
      Option.match(providerReferenceOf(id), {
        onNone: () => ({ kind: 'INDETERMINATE', reason: 'response_invalid' }),
        onSome: (reference) => ({ kind: 'ACCEPTED', providerKey, providerRef: ProviderRefSchema.make(reference) }),
      }),
    ),
    Effect.catchTags({
      EmailDeliveryAcceptanceIndeterminate: ({ reason }) =>
        Effect.succeed<MessageHandoffOutcome>({ kind: 'INDETERMINATE', reason }),
      // the transport refused the message before it made a request
      EmailDeliveryInvalidMessage: ({ field, reason }) =>
        Effect.succeed<MessageHandoffOutcome>({
          field,
          kind: 'MESSAGE_INVALID',
          proof: 'PROVIDER_NOT_ASKED',
          reason,
        }),
      // the outcome keeps no status, and a bad credential must be told apart from a bad message
      // a quota and a rate limit's wait are closed facts of the refusal; the outcome cannot hold them, the log line does
      EmailDeliveryRejected: ({ quota, reason, retryAfterSeconds, status }) => {
        let refused = Effect.logError('PROVIDER_SUBMISSION_REFUSED').pipe(Effect.annotateLogs({ attemptId, status }));
        if (quota !== undefined) {
          refused = refused.pipe(Effect.annotateLogs('quota', quota));
        }
        if (retryAfterSeconds !== undefined) {
          refused = refused.pipe(Effect.annotateLogs('retryAfterSeconds', retryAfterSeconds));
        }
        return refused.pipe(Effect.as<MessageHandoffOutcome>({ kind: 'REJECTED', reason }));
      },
      EmailDeliveryUnavailable: ({ conflict, reason, status }) => {
        const outcome: MessageHandoffOutcome =
          reason === 'configuration'
            ? { kind: 'UNAVAILABLE', reason }
            : { kind: 'UNAVAILABLE', reason, ...providerStatusOf(status) };
        // which of Resend's two idempotency conflicts answered (#1649 GOLD F3): a closed fact the outcome cannot hold
        return conflict === undefined
          ? Effect.succeed(outcome)
          : Effect.logWarning('PROVIDER_SUBMISSION_CONFLICT').pipe(
              Effect.annotateLogs({ attemptId, conflict }),
              Effect.as(outcome),
            );
      },
    }),
    // the client would record the URL and the request headers, the idempotency key among them, in a span of its own
    Effect.updateService(HttpClient.TracerDisabledWhen, () => () => true),
  );

/**
 * The one request of an attempt. A defect may hold the message or the credential, so it ends here, before any span does:
 * it is an unknown effect, and only its closed code is said. A shutdown stays a shutdown.
 */
const submissionOf = Effect.fnUntraced(function* submission(
  send: Transport['send'],
  providerKey: ProviderSender['providerKey'],
  attemptId: CallAuthorization['attemptId'],
  message: EmailDeliveryMessage,
): Effect.fn.Return<MessageHandoffOutcome> {
  const exit = yield* Effect.exit(answerOf(send, providerKey, attemptId, message));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return yield* Effect.interrupt;
  }
  yield* Effect.logError('PROVIDER_SUBMISSION_DEFECT');
  return { kind: 'INDETERMINATE', reason: 'transport' };
});

const tagsOf = ({ attemptId, intentId, tenantId }: PreparedSubmission) => ({
  ontos_attempt: attemptId,
  ontos_intent: intentId,
  ontos_tenant: tenantId,
});

const emailOf = (
  { html, subject, text, to }: PreparedSubmission,
  { idempotencyKey }: ProviderBinding,
  tags: Readonly<Record<string, string>>,
): EmailDeliveryMessage => {
  const email = {
    idempotencyKey,
    subject: Redacted.value(subject),
    tags,
    text,
    to: Redacted.value(to),
  };
  return html === undefined ? email : { ...email, html };
};

const sameCall = (left: CallAuthorization, right: CallAuthorization) =>
  left.tenantId === right.tenantId && left.intentId === right.intentId && left.attemptId === right.attemptId;

const endpointOf = ({ accountRef, delivery, provider }: ProviderSender) =>
  provider === 'cloudflare' ? cloudflareSendUrl(accountRef) : String(delivery.endpoint ?? RESEND_EMAILS_ENDPOINT);

const bindingOf = (message: PreparedSubmission, { sender }: Transport): ProviderBinding => {
  const { accountRef, configurationRef, delivery, digestKey, environment, providerKey } = sender;
  const tags = tagsOf(message);
  return {
    accountRef,
    configurationRef,
    contentDigest: contentDigestOf(
      message,
      { endpoint: endpointOf(sender), from: delivery.from, providerKey, tags },
      digestKey,
    ),
    digestKeyRef: digestKey.ref,
    environment,
    // one key for one attempt in one environment: it stays the same when a credential of the account is rotated
    idempotencyKey: idempotencyKeyOf(environment, message.attemptId),
    providerKey,
  };
};

const boundTo = (
  message: PreparedSubmission,
  { callTimeoutMs, send, sender }: Transport,
  binding: ProviderBinding,
): BindResult => {
  const { providerKey } = sender;
  const tags = tagsOf(message);
  return {
    binding,
    callTimeoutMs,
    kind: 'BOUND',
    submit: (authorization) =>
      sameCall(authorization, message)
        ? submissionOf(send, providerKey, message.attemptId, emailOf(message, binding, tags)).pipe(
            Effect.map((outcome) => resultOf(message, outcome)),
          )
        : Effect.succeed(resultOf(authorization, { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' })),
  };
};

const notSubmitted = (message: PreparedSubmission, outcome: NotSubmittedOutcome): BindResult => {
  const { attemptId, intentId, tenantId } = message;
  return { kind: 'NOT_SUBMITTED', result: { attemptId, intentId, outcome, tenantId } };
};

/** The published type cannot express an attachment; a value that carries one anyway is neither dropped nor converted. */
const SUPPORTED_FORMS: ReadonlySet<string> = new Set(['LINK']);
const linksOnly = ({ documents }: PreparedSubmission) => documents.every(({ form }) => SUPPORTED_FORMS.has(form));

/**
 * The message as the transport itself checks it, with no request: a malformed field is proven here, before any attempt can be
 * called. Every other answer of the check leaves the message to bind, and `submit` checks it once more.
 */
const formatFailureOf = (check: Transport['check'], message: EmailDeliveryMessage) =>
  Effect.suspend(() => check(message)).pipe(
    Effect.map(() => Option.none<NotSubmittedOutcome>()),
    Effect.catchTag('EmailDeliveryInvalidMessage', ({ field, reason }) =>
      Effect.succeed(
        Option.some<NotSubmittedOutcome>({ field, kind: 'MESSAGE_INVALID', proof: 'PROVIDER_NOT_ASKED', reason }),
      ),
    ),
    // a usable message ends where the request would start; nothing else of the check is a proof about the message
    Effect.catchTags({
      EmailDeliveryAcceptanceIndeterminate: () => Effect.succeed(Option.none<NotSubmittedOutcome>()),
      EmailDeliveryRejected: () => Effect.succeed(Option.none<NotSubmittedOutcome>()),
      EmailDeliveryUnavailable: () => Effect.succeed(Option.none<NotSubmittedOutcome>()),
    }),
    // the check would trace the request it never makes, with the idempotency key among its headers
    Effect.updateService(HttpClient.TracerDisabledWhen, () => () => true),
  );

const bindWith = Effect.fnUntraced(function* bind(
  transports: ReadonlyMap<string, Transport>,
  message: PreparedSubmission,
): Effect.fn.Return<BindResult> {
  const transport = transports.get(message.tenantId.toLowerCase());
  if (transport === undefined) {
    return notSubmitted(message, { kind: 'UNAVAILABLE', reason: 'configuration' });
  }
  if (!linksOnly(message)) {
    return notSubmitted(message, {
      field: 'documents',
      kind: 'MESSAGE_INVALID',
      proof: 'PROVIDER_NOT_ASKED',
      reason: 'invalid_format',
    });
  }
  const binding = bindingOf(message, transport);
  const failure = yield* formatFailureOf(transport.check, emailOf(message, binding, tagsOf(message)));
  return Option.isSome(failure) ? notSubmitted(message, failure.value) : boundTo(message, transport, binding);
});

/**
 * The transport over a resolved configuration and the deployment's HTTP client. Without any provider variable it answers
 * that no adapter is configured.
 */
export const makeMessagingTransport = Effect.fnUntraced(function* messagingTransport(
  configuration: ProviderConfiguration,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Effect.fn.Return<MessageTransport, never, HttpClient.HttpClient> {
  if (configuration.kind === 'NOT_CONFIGURED') {
    return {
      bind: (message) =>
        Effect.succeed(notSubmitted(message, { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' })),
    };
  }
  const transports = new Map(yield* Effect.forEach(configuration.senders, transportOf(fetchImpl), { concurrency: 1 }));
  return { bind: (message) => bindWith(transports, message) };
});
