import { CONTENT_DIGEST_KEY_VARIABLE, PROVIDER_SENDERS_VARIABLE } from '@app/messaging-adapter/configuration';
import { Effect, Layer, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpClientError, HttpClientRequest } from 'effect/http';

import { resendMessageHandoffLayerFrom } from '../../src/integrations/resend/resend-submission.service.ts';

/**
 * TEST-ONLY composition of the REAL Messaging Adapter from FICTIONAL deployment variables given in memory (never read from
 * the process or a file), over a TEST DOUBLE of the provider's HTTP side that records every request that reaches it. A
 * double is not provider evidence: it shows what Ontos sends and how it reads an answer, never that Resend answers so.
 */

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The fictional sender of one Tenant, with whatever a case changes. */
export const senderOf = (tenantId: string, overrides: Readonly<Record<string, boolean | string>> = {}) => ({
  accountRef: 'account-x',
  apiKey: 're_fictional_x',
  configurationRef: 'sender-x-1',
  environment: 'production',
  from: 'no-reply@x.example.test',
  tenantId,
  ...overrides,
});

export const variablesOf = (...senders: readonly ReturnType<typeof senderOf>[]) => ({
  [CONTENT_DIGEST_KEY_VARIABLE]: encodeJson({ key: 'fictional-digest-key-of-at-least-32-bytes', ref: 'digest-1' }),
  [PROVIDER_SENDERS_VARIABLE]: encodeJson(senders),
});

/** What the provider side does with a request it has received. */
export type ProviderSide = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

export const providerAnswering =
  (status: number, body: Readonly<Record<string, string>>): ProviderSide =>
  () =>
    Effect.succeed(Response.json(body, { status }));

export const TagsSchema = Schema.fromJsonString(
  Schema.Struct({ tags: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }),
);

/** The text of a request body as the provider received it. */
export const sentText = ({ body }: HttpClientRequest.HttpClientRequest) =>
  Match.value(body).pipe(
    Match.tag('Uint8Array', (bytes) => new TextDecoder().decode(bytes.body)),
    Match.orElse(() => ''),
  );

/**
 * The handoff port of a deployment with these variables. `requests` holds what reached the provider double, across every
 * layer built over it, so "one request" is a measured fact also over a redeployment.
 */
export const resendAdapter = (provider: ProviderSide) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    return provider(request).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)));
  });
  const deployed = (variables: Readonly<Record<string, string>>) =>
    resendMessageHandoffLayerFrom(variables).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)));
  return { deployed, requests };
};
