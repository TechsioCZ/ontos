import type {
  EmailDeliveryError,
  EmailDeliveryMessage,
  EmailDeliveryReceipt,
  EmailDeliveryServiceContract,
} from './server.ts';
import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryRejected,
  EmailDeliveryService,
  EmailDeliveryUnavailable,
} from './server.ts';
import { hasHeaderControlCharacter, submissionClient, validateAddress, validateMessage } from './submission.ts';
import { ResendEmailDeliveryConfigurationError } from './configuration-error.ts';
import { Config, ConfigProvider, Context, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import type { Duration } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

/** The sole production endpoint used by the initial Resend adapter. */
export const RESEND_EMAILS_ENDPOINT = 'https://api.resend.com/emails';

/** The bound of one submission request when the configuration states none. */
export const DEFAULT_RESEND_TIMEOUT: Duration.Input = '10 seconds';
const MAX_API_KEY_LENGTH = 512;

export interface ResendEmailDeliveryConfigValue {
  readonly apiKey: Redacted.Redacted;
  readonly endpoint?: string | URL;
  readonly from: string;
  readonly timeout?: Duration.Input;
}

export class ResendEmailDeliveryConfig extends Context.Service<
  ResendEmailDeliveryConfig,
  ResendEmailDeliveryConfigValue
>()('@app/email-delivery/resend/ResendEmailDeliveryConfig') {}

export { ResendEmailDeliveryConfigurationError } from './configuration-error.ts';

export const ResendEnvironmentKeySchema = Schema.Literals(['RESEND_API_KEY', 'RESEND_API_URL', 'RESEND_FROM_EMAIL']);
export type ResendEnvironmentKey = typeof ResendEnvironmentKeySchema.Type;
export type ResendEmailDeliveryEnvironment = Readonly<Partial<Record<ResendEnvironmentKey, string>>>;

const configSource = Config.all({
  apiKey: Config.Redacted('RESEND_API_KEY'),
  endpoint: Config.String('RESEND_API_URL').pipe(Config.withDefault(RESEND_EMAILS_ENDPOINT)),
  from: Config.String('RESEND_FROM_EMAIL'),
});

const resolveEndpoint = (endpoint: string | URL | undefined): string | undefined => {
  try {
    const parsed = new URL(endpoint ?? RESEND_EMAILS_ENDPOINT);
    return parsed.protocol === 'https:' && parsed.username.length === 0 && parsed.password.length === 0
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
};

const validApiKey = (apiKey: Redacted.Redacted): boolean => {
  const value = Redacted.value(apiKey);
  return value.length > 0 && value.length <= MAX_API_KEY_LENGTH && !hasHeaderControlCharacter(value);
};

const validateConfiguration = (configuration: ResendEmailDeliveryConfigValue): boolean =>
  validApiKey(configuration.apiKey) &&
  validateAddress('from', configuration.from) === undefined &&
  resolveEndpoint(configuration.endpoint) !== undefined;

interface ResendEmailPayload {
  readonly bcc?: readonly [string];
  readonly from: string;
  readonly html?: string;
  readonly subject: string;
  readonly tags?: readonly { readonly name: string; readonly value: string }[];
  readonly text: string;
  readonly to: readonly [string];
}

const makePayload = (
  configuration: ResendEmailDeliveryConfigValue,
  message: EmailDeliveryMessage,
): ResendEmailPayload => {
  const payload = {
    from: configuration.from.trim(),
    subject: message.subject,
    text: Redacted.value(message.text),
    to: [message.to.trim()] as const,
  };
  const withCopy = message.bcc === undefined ? payload : { ...payload, bcc: [message.bcc.trim()] as const };
  const content = message.html === undefined ? withCopy : { ...withCopy, html: Redacted.value(message.html) };
  return message.tags === undefined
    ? content
    : { ...content, tags: Object.entries(message.tags).map(([name, value]) => ({ name, value })) };
};

/**
 * The longest submission id an answer is read with. Resend documents no length; an id longer than the 256 characters its
 * ids were once read with is still an acceptance (#1650 GOLD G), and this bound only keeps an absurd answer out of memory.
 * The same bound is the Messaging Adapter's for a provider reference (`@app/messaging-adapter`, `provider-reference.ts`).
 */
const MAX_RECEIPT_ID_LENGTH = 4096;

const ResendResponseSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_RECEIPT_ID_LENGTH)),
});

const invalidResponse = () => new EmailDeliveryAcceptanceIndeterminate({ reason: 'response_invalid' });
const transportFailure = () => new EmailDeliveryAcceptanceIndeterminate({ reason: 'transport' });
const timedOut = () => new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' });
const invalidResponseFailure = () => Effect.fail(invalidResponse());

/** `retry-after` as a number of seconds; an HTTP date or anything else is not carried. */
const DELAY_SECONDS = /^\d{1,9}$/u;

const rateLimited = (retryAfter: string | undefined): EmailDeliveryRejected => {
  const delay = retryAfter?.trim() ?? '';
  return DELAY_SECONDS.test(delay)
    ? new EmailDeliveryRejected({ reason: 'rate_limited', retryAfterSeconds: Number(delay), status: 429 })
    : new EmailDeliveryRejected({ reason: 'rate_limited', status: 429 });
};

/** A quota halts until it is reset; only a per-second rate limit is a rate limit, with the wait Resend asks for. */
const classifyTooMany = (name: string | undefined, retryAfter: string | undefined): EmailDeliveryRejected =>
  Match.value(name).pipe(
    Match.when(
      'daily_quota_exceeded',
      () => new EmailDeliveryRejected({ quota: 'daily', reason: 'provider_rejected', status: 429 }),
    ),
    Match.when(
      'monthly_quota_exceeded',
      () => new EmailDeliveryRejected({ quota: 'monthly', reason: 'provider_rejected', status: 429 }),
    ),
    Match.when('rate_limit_exceeded', () => rateLimited(retryAfter)),
    Match.orElse(() => new EmailDeliveryRejected({ reason: 'rate_limited', status: 429 })),
  );

/** The two idempotency conflicts Resend names; any other 409 says no more than its status. */
const classifyConflict = (name: string | undefined): EmailDeliveryUnavailable =>
  Match.value(name).pipe(
    Match.when(
      Match.is('concurrent_idempotent_requests', 'invalid_idempotent_request'),
      (conflict) => new EmailDeliveryUnavailable({ conflict, reason: 'provider_unavailable', status: 409 }),
    ),
    Match.orElse(() => new EmailDeliveryUnavailable({ reason: 'provider_unavailable', status: 409 })),
  );

/**
 * The statuses Resend documents as refusals of a send (https://resend.com/docs/api-reference/errors, read 2026-11-30).
 * Only they, with 429, prove that nothing was accepted. Every other 4xx or 5xx proves nothing: a 409 idempotency answer
 * can exist beside an accepted original request. A 429 and a 409 are told apart further by the error `name` Resend
 * answers with (#1649 GOLD F3, F4; #1659 GOLD F7); a name it does not document keeps the mapping of the status alone.
 */
const classifyRefused = (
  status: number,
  name: string | undefined,
  retryAfter: string | undefined,
): EmailDeliveryError => {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 404:
    case 405:
    case 422: {
      return new EmailDeliveryRejected({ reason: 'provider_rejected', status });
    }
    case 409: {
      return classifyConflict(name);
    }
    case 429: {
      return classifyTooMany(name, retryAfter);
    }
    default: {
      return new EmailDeliveryUnavailable({ reason: 'provider_unavailable', status });
    }
  }
};

/** Only the error name of a refusal is read: its message may quote the request, so it goes nowhere. */
const ResendErrorSchema = Schema.Struct({ name: Schema.String });

/** The error name of the answers whose name tells their kinds apart; none for any other status or an unreadable body. */
const errorNameOf = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<Option.Option<string>> =>
  response.status === 409 || response.status === 429
    ? HttpClientResponse.schemaBodyJson(ResendErrorSchema, { onExcessProperty: 'ignore' })(response).pipe(
        Effect.map(({ name }) => Option.some(name)),
        Effect.orElseSucceed(() => Option.none<string>()),
      )
    : Effect.succeedNone;

/**
 * One submission. The request and a success body are each bound by the configured timeout. Once a refusal status has
 * arrived it is proven by the status alone: the read of its error name has its own bound and, if the body stalls, the
 * refusal the status proves is answered, never an unknown outcome.
 */
const submitWith = (
  httpClient: HttpClient.HttpClient,
  configuration: ResendEmailDeliveryConfigValue,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<EmailDeliveryReceipt, EmailDeliveryError> => {
  const duration = configuration.timeout ?? DEFAULT_RESEND_TIMEOUT;
  return httpClient.execute(request).pipe(
    Effect.catchTag('HttpClientError', () => Effect.fail(transportFailure())),
    Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(timedOut()) }),
    Effect.flatMap((response) => {
      if (response.status >= 200 && response.status < 300) {
        return HttpClientResponse.schemaBodyJson(ResendResponseSchema, { onExcessProperty: 'ignore' })(response).pipe(
          Effect.catchTags({
            HttpClientError: invalidResponseFailure,
            SchemaError: invalidResponseFailure,
          }),
          Effect.map(({ id }) => ({ accepted: true as const, id })),
          Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(timedOut()) }),
        );
      }
      // A redirect says neither that the submission was accepted nor that it was refused. An opaque one has status 0.
      if (response.status < 400) {
        return Effect.fail(
          new EmailDeliveryAcceptanceIndeterminate({ reason: 'response_invalid', status: response.status }),
        );
      }
      const retryAfter = response.headers['retry-after'];
      return errorNameOf(response).pipe(
        Effect.timeoutOrElse({ duration, orElse: () => Effect.succeedNone }),
        Effect.flatMap((name) =>
          Effect.fail(classifyRefused(response.status, Option.getOrUndefined(name), retryAfter)),
        ),
      );
    }),
  );
};

const sendWithResend = (
  httpClient: HttpClient.HttpClient,
  configuration: ResendEmailDeliveryConfigValue,
  message: EmailDeliveryMessage,
): Effect.Effect<EmailDeliveryReceipt, EmailDeliveryError> => {
  if (!validateConfiguration(configuration)) {
    return Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' }));
  }
  const messageFailure = validateMessage(configuration, message);
  if (messageFailure !== undefined) {
    return Effect.fail(messageFailure);
  }
  const endpoint = resolveEndpoint(configuration.endpoint);
  if (endpoint === undefined) {
    return Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' }));
  }
  const payload = makePayload(configuration, message);
  let request = HttpClientRequest.post(endpoint, { acceptJson: true });
  request = HttpClientRequest.bodyJsonUnsafe(payload)(request);
  request = HttpClientRequest.setHeader(request, 'authorization', `Bearer ${Redacted.value(configuration.apiKey)}`);
  if (message.idempotencyKey !== undefined) {
    request = HttpClientRequest.setHeader(request, 'idempotency-key', message.idempotencyKey);
  }
  return submitWith(httpClient, configuration, request);
};

export const readResendEmailDeliveryConfig = Effect.fn('ResendEmailDeliveryConfig.parse')(function* parseConfigEffect(
  provider: ConfigProvider.ConfigProvider,
): Effect.fn.Return<ResendEmailDeliveryConfigValue, ResendEmailDeliveryConfigurationError> {
  const source = yield* configSource
    .parse(provider)
    .pipe(
      Effect.catchTag('ConfigError', () =>
        Effect.fail(new ResendEmailDeliveryConfigurationError({ reason: 'api_key' })),
      ),
    );
  const endpoint = resolveEndpoint(source.endpoint);
  if (!validApiKey(source.apiKey)) {
    return yield* new ResendEmailDeliveryConfigurationError({ reason: 'api_key' });
  }
  if (validateAddress('from', source.from) !== undefined) {
    return yield* new ResendEmailDeliveryConfigurationError({ reason: 'from' });
  }
  if (endpoint === undefined) {
    return yield* new ResendEmailDeliveryConfigurationError({ reason: 'endpoint' });
  }
  return { apiKey: source.apiKey, endpoint, from: source.from.trim() };
});

export const parseResendEmailDeliveryConfig = (
  environment: ResendEmailDeliveryEnvironment,
): Effect.Effect<ResendEmailDeliveryConfigValue, ResendEmailDeliveryConfigurationError> =>
  readResendEmailDeliveryConfig(ConfigProvider.fromEnvRecord(environment));

export const ResendEmailDeliveryConfigLive = ConfigProvider.fromEnv().pipe(
  readResendEmailDeliveryConfig,
  Layer.effect(ResendEmailDeliveryConfig),
);

/**
 * The Resend transport of exactly one configuration. A deployment that holds several accounts takes one of these for each;
 * the HTTP client stays the requirement of whoever composes it.
 */
export const makeResendEmailDelivery = Effect.fn('Resend.makeEmailDelivery')(function* makeResendEmailDeliveryEffect(
  configuration: ResendEmailDeliveryConfigValue,
): Effect.fn.Return<EmailDeliveryServiceContract, never, HttpClient.HttpClient> {
  const httpClient = submissionClient(yield* HttpClient.HttpClient);
  const service: EmailDeliveryServiceContract = {
    send: (message) => sendWithResend(httpClient, configuration, message),
  };
  return service;
});

export const ResendEmailDeliveryLive = Layer.effect(
  EmailDeliveryService,
  Effect.gen(function* resendEmailDeliveryLive() {
    return yield* makeResendEmailDelivery(yield* ResendEmailDeliveryConfig);
  }),
);
