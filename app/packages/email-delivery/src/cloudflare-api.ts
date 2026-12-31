import { Effect, Redacted, Schema } from 'effect';
import type { Duration } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryInvalidMessage,
  EmailDeliveryRejected,
  EmailDeliveryUnavailable,
} from './server.ts';
import type {
  EmailDeliveryError,
  EmailDeliveryMessage,
  EmailDeliveryReceipt,
  EmailDeliveryServiceContract,
} from './server.ts';
import { submissionClient, validateAddress, validateMessage } from './submission.ts';

export const DEFAULT_CLOUDFLARE_TIMEOUT: Duration.Input = '10 seconds';
export const cloudflareSendUrl = (accountId: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/email/sending/send`;

interface CloudflareEmailApiSettings {
  readonly accountId: string | undefined;
  readonly apiToken: Redacted.Redacted | undefined;
}

export interface CloudflareEmailApiConfig extends CloudflareEmailApiSettings {
  readonly from: string;
  readonly timeout?: Duration.Input;
}

const credentialsOf = ({ accountId, apiToken }: CloudflareEmailApiSettings) =>
  accountId !== undefined &&
  /^[0-9a-f]{32}$/u.test(accountId) &&
  apiToken !== undefined &&
  /^[!-~]{1,512}$/u.test(Redacted.value(apiToken))
    ? { accountId, apiToken }
    : undefined;

export const isCloudflareEmailApiConfigured = (settings: CloudflareEmailApiSettings) =>
  credentialsOf(settings) !== undefined;

export const validCloudflareSender = (from: string) => validateAddress('from', from) === undefined;

const Submission = Schema.Struct({
  result: Schema.Struct({
    delivered: Schema.Array(Schema.String),
    message_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    permanent_bounces: Schema.Array(Schema.String),
    queued: Schema.Array(Schema.String),
    suppressed_recipients: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  }),
  success: Schema.Literal(true),
});

const invalidResponse = (status: number) =>
  new EmailDeliveryAcceptanceIndeterminate({ reason: 'response_invalid', status });

/** A refusal must be explicit. In particular a proxy timeout, redirect or 5xx can follow a successful submission. */
const receiptFor = Effect.fn('Cloudflare.receipt')(function* receipt(
  to: string,
  response: HttpClientResponse.HttpClientResponse,
): Effect.fn.Return<EmailDeliveryReceipt, EmailDeliveryError> {
  const { status } = response;
  if (status === 429) {
    return yield* new EmailDeliveryRejected({ reason: 'rate_limited', status });
  }
  if ([400, 401, 403, 404, 405, 422].includes(status)) {
    return yield* new EmailDeliveryRejected({ reason: 'provider_rejected', status });
  }
  if (status < 200 || status >= 300) {
    return yield* invalidResponse(status);
  }
  const unreadable = () => Effect.fail(invalidResponse(status));
  const { result } = yield* HttpClientResponse.schemaBodyJson(Submission, { onExcessProperty: 'ignore' })(
    response,
  ).pipe(Effect.catchTags({ HttpClientError: unreadable, SchemaError: unreadable }));
  const listed = (addresses: readonly string[]) =>
    addresses.some((address) => address.toLowerCase() === to.toLowerCase());
  const accepted = listed(result.delivered) || listed(result.queued);
  const refused = listed(result.permanent_bounces) || listed(result.suppressed_recipients ?? []);
  if (accepted === refused || result.message_id.trim() === '') {
    return yield* invalidResponse(status);
  }
  if (refused) {
    return yield* new EmailDeliveryRejected({ reason: 'provider_rejected', status });
  }
  return { accepted: true, id: result.message_id };
});

/** One REST submission. Cloudflare has no Resend idempotency key or callback tags. */
const sendWithCloudflare = (
  client: HttpClient.HttpClient,
  configuration: CloudflareEmailApiConfig,
  message: EmailDeliveryMessage,
): Effect.Effect<EmailDeliveryReceipt, EmailDeliveryError> => {
  const credentials = credentialsOf(configuration);
  if (credentials === undefined || !validCloudflareSender(configuration.from)) {
    return Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' }));
  }
  const failure = validateMessage(configuration, message);
  if (failure !== undefined) {
    return Effect.fail(failure);
  }
  const mailbox = /^[^\s<>@]+@[^\s<>@][^\s<>@.]*\.[^\s<>@]+$/u;
  // The receipt must name this exact mailbox, not a display name.
  if (!mailbox.test(message.to)) {
    return Effect.fail(new EmailDeliveryInvalidMessage({ field: 'to', reason: 'invalid_format' }));
  }
  const bcc = message.bcc?.trim();
  if (bcc !== undefined && !mailbox.test(bcc)) {
    return Effect.fail(new EmailDeliveryInvalidMessage({ field: 'bcc', reason: 'invalid_format' }));
  }
  const body = {
    from: configuration.from.trim(),
    html: message.html === undefined ? undefined : Redacted.value(message.html),
    subject: message.subject,
    text: Redacted.value(message.text),
    to: message.to,
  };
  const content = bcc === undefined ? body : { ...body, bcc };
  const request = HttpClientRequest.post(cloudflareSendUrl(credentials.accountId), { acceptJson: true }).pipe(
    HttpClientRequest.setHeader('authorization', `Bearer ${Redacted.value(credentials.apiToken)}`),
    HttpClientRequest.bodyJsonUnsafe(content),
  );
  return client.execute(request).pipe(
    Effect.catchTag('HttpClientError', () =>
      Effect.fail(new EmailDeliveryAcceptanceIndeterminate({ reason: 'transport' })),
    ),
    Effect.flatMap((response) => receiptFor(message.to, response)),
    Effect.timeoutOrElse({
      duration: configuration.timeout ?? DEFAULT_CLOUDFLARE_TIMEOUT,
      orElse: () => Effect.fail(new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' })),
    }),
  );
};

export const makeCloudflareEmailDelivery = Effect.fn('Cloudflare.makeEmailDelivery')(function* makeCloudflareDelivery(
  configuration: CloudflareEmailApiConfig,
): Effect.fn.Return<EmailDeliveryServiceContract, never, HttpClient.HttpClient> {
  const client = submissionClient(yield* HttpClient.HttpClient);
  return { send: (message) => sendWithCloudflare(client, configuration, message) };
});
