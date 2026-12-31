import { Effect, Match, Option, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { parseResendEmailDeliveryConfig, ResendEmailDeliveryConfigurationError } from '../../src/resend.ts';
import type { ResendEmailDeliveryConfigValue, ResendEmailDeliveryEnvironment } from '../../src/resend.ts';
import { EmailDeliveryInvalidMessage, EmailDeliveryRejected, EmailDeliveryUnavailable } from '../../src/server.ts';
import type { EmailDeliveryError, EmailDeliveryMessage } from '../../src/server.ts';
import { configuration, json, message, providerDouble, sendOnce } from '../support/resend-fixture.ts';
import type { Respond } from '../support/resend-fixture.ts';

/**
 * [#1613] The contract D22 takes over from `@app/email-delivery`: one `send` is at most one provider submission, a receipt
 * says the provider accepted that submission and nothing more, and nothing is submitted without a usable configuration and
 * message. The unknown outcomes, with every status that documents no refusal (#1649), are in `unknown-outcome.test.ts`.
 */

const failureOf = <Value, Failure>(result: Result.Result<Value, Failure>) =>
  result.pipe(Result.getFailure, Option.getOrThrow);

/** The declared fields an error carries, so a test also proves which optional ones it does NOT carry. */
const fieldsOf = (failure: EmailDeliveryError) =>
  Object.keys(failure)
    .filter((key) => key !== '_tag')
    .toSorted();

describe('one submission and its receipt (#1613)', () => {
  it.live('keeps only the acceptance and the provider reference, whatever else the provider claims', () =>
    Effect.gen(function* receiptOnly() {
      const provider = providerDouble(
        json(200, { delivered: true, delivered_at: '2026-11-29T10:00:00Z', id: 'ref-1', last_event: 'delivered' }),
      );
      const result = yield* sendOnce(provider);
      expect(Result.getOrThrow(result)).toStrictEqual({ accepted: true, id: 'ref-1' });
      expect(provider.requests).toHaveLength(1);
    }),
  );

  it.live(
    'has no memory of its own: a second call is a second submission, so the owner alone must not call twice',
    () =>
      Effect.gen(function* noMemory() {
        const provider = providerDouble(json(200, { id: 'ref-1' }));
        yield* sendOnce(provider);
        yield* sendOnce(provider);
        expect(provider.requests.map((request) => request.headers['idempotency-key'])).toStrictEqual([
          message.idempotencyKey,
          message.idempotencyKey,
        ]);
      }),
  );

  it.live('sends no idempotency header when the owner supplies no key, so it never invents an identity', () =>
    Effect.gen(function* noKey() {
      const provider = providerDouble(json(200, { id: 'ref-1' }));
      yield* sendOnce(provider, {
        message: { subject: message.subject, text: message.text, to: message.to },
      });
      expect(provider.requests.map((request) => 'idempotency-key' in request.headers)).toStrictEqual([false]);
    }),
  );
});

const SentBodySchema = Schema.fromJsonString(
  Schema.Struct({
    tags: Schema.Struct({ name: Schema.String, value: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
  }),
);

/** What the provider received as `tags`, from the request body the double was given. */
const tagsSentFor = Effect.fn('SubmissionContract.tagsSent')(function* tags(sent: EmailDeliveryMessage) {
  const provider = providerDouble(json(200, { id: 'ref-1' }));
  yield* sendOnce(provider, { message: sent });
  const [request] = provider.requests;
  const body = Match.value(request?.body).pipe(
    Match.when({ _tag: 'Uint8Array' }, (bytes) => new TextDecoder().decode(bytes.body)),
    Match.orElse(() => ''),
  );
  return (yield* Schema.decodeUnknownEffect(SentBodySchema)(body)).tags;
});

describe('opaque correlation tags (#1643)', () => {
  it.live('are sent as Resend name and value pairs', () =>
    Effect.gen(function* tagged() {
      expect(
        yield* tagsSentFor({ ...message, tags: { ontos_attempt: 'attempt-1', ontos_intent: 'intent-1' } }),
      ).toEqual([
        { name: 'ontos_attempt', value: 'attempt-1' },
        { name: 'ontos_intent', value: 'intent-1' },
      ]);
    }),
  );

  it.live('are absent from a message that has none', () =>
    Effect.gen(function* untagged() {
      expect(yield* tagsSentFor(message)).toBeUndefined();
    }),
  );
});

describe('a documented provider refusal (#1613)', () => {
  it.live.each([
    [400, 'provider_rejected'],
    [401, 'provider_rejected'],
    [403, 'provider_rejected'],
    [404, 'provider_rejected'],
    [405, 'provider_rejected'],
    [422, 'provider_rejected'],
    [429, 'rate_limited'],
  ] as const)('HTTP %s is one request and EmailDeliveryRejected(%s)', ([status, reason]) =>
    Effect.gen(function* refused() {
      const provider = providerDouble(json(status, { message: 'refused', name: 'validation_error' }));
      const result = yield* sendOnce(provider);
      expect(Schema.is(EmailDeliveryRejected)(failureOf(result))).toBe(true);
      expect(failureOf(result)).toMatchObject({ reason, status });
      expect(provider.requests).toHaveLength(1);
    }),
  );
});

/** A provider that answers 429 with Resend's error name and, when given, a `retry-after` header. */
const tooMany =
  (name: string, retryAfter?: string): Respond =>
  () =>
    Effect.succeed(
      Response.json(
        { message: 'too many', name },
        { headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter }, status: 429 },
      ),
    );

// [#1659 GOLD F7, #1649 GOLD F3] a 429 is read by Resend's error name: a quota halts, a per-second limit is a rate limit
describe('a 429 is told apart by what Resend names (#1659)', () => {
  const answers: readonly (readonly [string, Respond, Readonly<Record<string, number | string>>])[] = [
    [
      'a daily quota halts and is no rate limit',
      tooMany('daily_quota_exceeded', '3600'),
      { quota: 'daily', reason: 'provider_rejected', status: 429 },
    ],
    [
      'a monthly quota halts and is no rate limit',
      tooMany('monthly_quota_exceeded'),
      { quota: 'monthly', reason: 'provider_rejected', status: 429 },
    ],
    [
      'a rate limit keeps its retry-after',
      tooMany('rate_limit_exceeded', '2'),
      { reason: 'rate_limited', retryAfterSeconds: 2, status: 429 },
    ],
    ['a rate limit without retry-after', tooMany('rate_limit_exceeded'), { reason: 'rate_limited', status: 429 }],
    [
      'a rate limit with an unreadable retry-after',
      tooMany('rate_limit_exceeded', 'soon'),
      { reason: 'rate_limited', status: 429 },
    ],
    [
      'an unknown name keeps the status mapping',
      tooMany('something_else', '5'),
      { reason: 'rate_limited', status: 429 },
    ],
    [
      'a body that is not JSON keeps the status mapping',
      () => Effect.succeed(new Response('slow down', { status: 429 })),
      { reason: 'rate_limited', status: 429 },
    ],
  ];

  it.live.each(answers)('%s', ([, respond, expected]) =>
    Effect.gen(function* tooManyRequests() {
      const provider = providerDouble(respond);
      const failure = failureOf(yield* sendOnce(provider));
      expect(Schema.is(EmailDeliveryRejected)(failure)).toBe(true);
      expect(failure).toMatchObject(expected);
      expect(fieldsOf(failure)).toStrictEqual(Object.keys(expected).toSorted());
      expect(provider.requests).toHaveLength(1);
    }),
  );

  // The status line already proves the refusal: a body that never finishes must not turn it into an unknown outcome.
  it.live('a 429 whose body never finishes is still the refusal its status proves', () =>
    Effect.gen(function* stalledRefusalBody() {
      const stalled = new ReadableStream<Uint8Array>({ start: () => {} });
      const provider = providerDouble(() => Effect.succeed(new Response(stalled, { status: 429 })));
      const failure = failureOf(
        yield* sendOnce(provider, { configuration: { ...configuration, timeout: '20 millis' } }),
      );
      expect(Schema.is(EmailDeliveryRejected)(failure)).toBe(true);
      expect(failure).toMatchObject({ reason: 'rate_limited', status: 429 });
      expect(provider.requests).toHaveLength(1);
    }),
  );
});

describe('nothing is submitted without a usable configuration and message (#1613)', () => {
  const unusable: readonly [string, Partial<ResendEmailDeliveryConfigValue>][] = [
    ['an empty API key', { apiKey: Redacted.make('') }],
    ['an API key with a header break', { apiKey: Redacted.make('re_test\r\nx: y') }],
    ['a plaintext endpoint', { endpoint: 'http://fixture.resend.test/emails' }],
    ['credentials in the endpoint', { endpoint: 'https://user:pass@fixture.resend.test/emails' }],
    ['an endpoint that is not a URL', { endpoint: 'not a url' }],
    ['a sender that is not an address', { from: 'OntOS' }],
  ];

  it.live.each(unusable)('%s makes no request and reports configuration', ([, override]) =>
    Effect.gen(function* unusableConfiguration() {
      const provider = providerDouble(json(200, { id: 'ref-1' }));
      const result = yield* sendOnce(provider, { configuration: { ...configuration, ...override } });
      expect(Schema.is(EmailDeliveryUnavailable)(failureOf(result))).toBe(true);
      expect(failureOf(result)).toMatchObject({ reason: 'configuration' });
      expect(provider.requests).toStrictEqual([]);
    }),
  );

  const invalid: readonly [string, Partial<EmailDeliveryMessage>, string, string][] = [
    ['an empty recipient', { to: ' ' }, 'to', 'empty'],
    [
      'a recipient with a header break',
      { to: 'person@example.test\r\nBcc: other@example.test' },
      'to',
      'control_character',
    ],
    [
      'a BCC recipient with a header break',
      { bcc: 'copy@example.test\r\nCc: other@example.test' },
      'bcc',
      'control_character',
    ],
    ['an empty subject', { subject: ' ' }, 'subject', 'empty'],
    ['an empty text', { text: Redacted.make('') }, 'text', 'empty'],
    ['a control character in the HTML', { html: Redacted.make('<p>\u0000</p>') }, 'html', 'control_character'],
    ['an oversized idempotency key', { idempotencyKey: 'k'.repeat(257) }, 'idempotencyKey', 'too_long'],
  ];

  it.live.each(invalid)('%s makes no request and names the field', ([, override, field, reason]) =>
    Effect.gen(function* invalidMessage() {
      const provider = providerDouble(json(200, { id: 'ref-1' }));
      const result = yield* sendOnce(provider, { message: { ...message, ...override } });
      expect(Schema.is(EmailDeliveryInvalidMessage)(failureOf(result))).toBe(true);
      expect(failureOf(result)).toMatchObject({ field, reason });
      expect(provider.requests).toStrictEqual([]);
    }),
  );

  const environment = { RESEND_API_KEY: 're_test_secret', RESEND_FROM_EMAIL: 'no-reply@example.test' } as const;
  const environments: readonly [string, ResendEmailDeliveryEnvironment, string][] = [
    ['no API key', { RESEND_FROM_EMAIL: environment.RESEND_FROM_EMAIL }, 'api_key'],
    ['an invalid sender', { ...environment, RESEND_FROM_EMAIL: 'OntOS' }, 'from'],
    ['a plaintext endpoint', { ...environment, RESEND_API_URL: 'http://fixture.resend.test' }, 'endpoint'],
  ];

  it.effect.each(environments)(
    'a deployment environment with %s builds no configuration at all',
    ([, candidate, reason]) =>
      Effect.gen(function* refusedEnvironment() {
        const error = yield* Effect.flip(parseResendEmailDeliveryConfig(candidate));
        expect(Schema.is(ResendEmailDeliveryConfigurationError)(error)).toBe(true);
        expect(error).toMatchObject({ reason });
      }),
  );
});
