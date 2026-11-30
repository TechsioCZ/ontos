import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { EmailDeliveryAcceptanceIndeterminate, EmailDeliveryUnavailable } from '../../src/server.ts';
import { configuration, json, providerDouble, sendOnce } from '../support/resend-fixture.ts';
import type { Respond } from '../support/resend-fixture.ts';

/**
 * [#1616] The provider has RECEIVED the submission and Ontos cannot know what it did with it. The adapter must say so: never
 * a refusal, never `configuration` (both would claim that nothing was accepted), never a receipt, and never a second request.
 * What the owner then does with the answer is proven in Communications
 * (`verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts`).
 */

const failureOf = <Value, Failure>(result: Result.Result<Value, Failure>) =>
  Option.getOrThrow(Result.getFailure(result));

const body =
  (content: BodyInit): Respond =>
  () =>
    Effect.succeed(new Response(content, { headers: { 'content-type': 'application/json' }, status: 200 }));

describe('a server error after the provider received the submission (#1616)', () => {
  it.live.each([500, 502, 503, 504])('HTTP %s is one request and an unavailable provider', (status) =>
    Effect.gen(function* serverError() {
      const provider = providerDouble(json(status, { name: 'application_error' }));
      const failure = failureOf(yield* sendOnce(provider));
      expect(Schema.is(EmailDeliveryUnavailable)(failure)).toBe(true);
      expect(failure).toMatchObject({ reason: 'provider_unavailable', status });
      expect(provider.requests).toHaveLength(1);
    }),
  );
});

// [#1649] Only the statuses Resend documents as refusals of a send are refusals. Everything else says nothing about whether
// the message was accepted: both documented 409 idempotency answers can exist beside an accepted original request.
describe('a status that documents no refusal (#1649)', () => {
  it.live.each([
    [402, 'payment_required'],
    [406, 'not_acceptable'],
    [408, 'request_timeout'],
    [409, 'invalid_idempotent_request'],
    [409, 'concurrent_idempotent_requests'],
    [409, 'resource_locked'],
    [410, 'gone'],
    [413, 'payload_too_large'],
    [418, 'teapot'],
    [421, 'misdirected_request'],
    [425, 'too_early'],
    [451, 'unavailable_for_legal_reasons'],
    [499, 'client_closed_request'],
    [599, 'unknown'],
  ] as const)('HTTP %s %s is one request and an unavailable provider with its status', ([status, name]) =>
    Effect.gen(function* undocumented() {
      const provider = providerDouble(json(status, { message: 'not a refusal', name }));
      const failure = failureOf(yield* sendOnce(provider));
      expect(Schema.is(EmailDeliveryUnavailable)(failure)).toBe(true);
      expect(failure).toMatchObject({ reason: 'provider_unavailable', status });
      expect(provider.requests).toHaveLength(1);
    }),
  );
});

describe('a lost or unreadable answer (#1616)', () => {
  const answers: readonly (readonly [string, Respond, 'response_invalid' | 'timeout' | 'transport'])[] = [
    [
      'the connection drops before any answer',
      (request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
          }),
        ),
      'transport',
    ],
    [
      'the answer is cut while it is read',
      body(new ReadableStream<Uint8Array>({ start: (controller) => controller.error('connection reset') })),
      'response_invalid',
    ],
    ['the answer is not JSON', body('<html>Bad gateway</html>'), 'response_invalid'],
    ['the answer names no submission', body('{}'), 'response_invalid'],
    ['the answer names an empty submission', body('{"id":""}'), 'response_invalid'],
    ['the answer names an oversized submission', body(`{"id":"${'a'.repeat(257)}"}`), 'response_invalid'],
    ['the answer is an opaque redirect, without a status', () => Effect.succeed(Response.error()), 'response_invalid'],
    ['no answer arrives in time', () => Effect.never, 'timeout'],
  ];

  it.live.each(answers)('when %s, one request and an indeterminate acceptance', ([, respond, reason]) =>
    Effect.gen(function* lostAnswer() {
      const provider = providerDouble(respond);
      // only the case that never answers waits for the timeout; the others keep the production budget
      const failure = failureOf(
        yield* sendOnce(provider, {
          configuration: reason === 'timeout' ? { ...configuration, timeout: '20 millis' } : configuration,
        }),
      );
      expect(Schema.is(EmailDeliveryAcceptanceIndeterminate)(failure)).toBe(true);
      expect(failure).toMatchObject({ reason });
      expect(provider.requests).toHaveLength(1);
    }),
  );
});
