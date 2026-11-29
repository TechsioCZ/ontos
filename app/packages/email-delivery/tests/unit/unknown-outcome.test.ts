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
