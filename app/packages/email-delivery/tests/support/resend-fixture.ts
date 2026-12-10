import { Context, Effect, Layer, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpClientError, HttpClientRequest } from 'effect/http';

import { ResendEmailDeliveryConfig, ResendEmailDeliveryLive } from '../../src/resend.ts';
import type { ResendEmailDeliveryConfigValue } from '../../src/resend.ts';
import { EmailDeliveryService } from '../../src/server.ts';
import type { EmailDeliveryMessage } from '../../src/server.ts';

/**
 * TEST DOUBLE of the provider behind the `HttpClient` seam. It records every request that REACHES it, so a test counts
 * submissions instead of trusting what the adapter says it did. Nothing here is provider evidence.
 */

export const configuration = {
  apiKey: Redacted.make('re_test_secret'),
  endpoint: 'https://fixture.resend.test/emails',
  from: 'OntOS <no-reply@example.test>',
} as const satisfies ResendEmailDeliveryConfigValue;

export const message = {
  idempotencyKey: 'fixture-opaque-key',
  subject: 'Verify your account',
  text: Redacted.make('Hello from OntOS.'),
  to: 'person@example.test',
} as const satisfies EmailDeliveryMessage;

type ProviderResponseBody = Readonly<Record<string, boolean | string>>;

/** What the provider side does with a request it has received. */
export type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

/** A provider that answers every request it receives with the same status and JSON body. */
export const json =
  (status: number, body: ProviderResponseBody): Respond =>
  () =>
    Effect.succeed(Response.json(body, { status }));

export const providerDouble = (respond: Respond) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    return respond(request).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)));
  });
  return { client, requests };
};

/** One `send` through the real Resend adapter over the double, with its error kept as a value. */
export const sendOnce = (
  provider: ReturnType<typeof providerDouble>,
  options: {
    readonly configuration?: ResendEmailDeliveryConfigValue;
    readonly message?: EmailDeliveryMessage;
  } = {},
) =>
  Layer.build(
    ResendEmailDeliveryLive.pipe(
      Layer.provide(Layer.succeed(ResendEmailDeliveryConfig, options.configuration ?? configuration)),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, provider.client)),
    ),
  ).pipe(
    Effect.flatMap((context) => Context.get(context, EmailDeliveryService).send(options.message ?? message)),
    Effect.result,
    Effect.scoped,
  );
