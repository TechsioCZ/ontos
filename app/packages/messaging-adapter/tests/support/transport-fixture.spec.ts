import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '@app/communications-contracts/communication-intake';
import {
  CommunicationPurposeKeySchema,
  CommunicationResourceRefSchema,
  OriginalRecipientBindingSchema,
} from '@app/communications-contracts/communication-request';
import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import type {
  BoundSubmission,
  CallAuthorization,
  PreparedDocumentLink,
  PreparedSubmission,
} from '@app/communications-contracts/prepared-submission';
import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpClientError, HttpClientRequest } from 'effect/http';

import type { ProviderVariables } from '../../src/configuration.ts';
import { resolveProviderConfiguration } from '../../src/configuration.ts';
import { makeMessagingTransport } from '../../src/transport.ts';
import { TENANT_A, twoSenders } from './provider-variables.ts';

/**
 * A FICTIONAL prepared submission and a TEST DOUBLE of the provider behind the `HttpClient` seam. The double records every
 * request that REACHES it, so a test counts submissions instead of trusting what the adapter says it did. Nothing here is
 * provider evidence.
 */

const resourceRef = (resourceType: string, resourceId: string) =>
  Schema.decodeUnknownSync(CommunicationResourceRefSchema)({
    moduleId: 'fixture.source',
    resourceId,
    resourceType: `fixture.source.${resourceType}`,
  });

export const documentLink = (overrides: Partial<PreparedDocumentLink> = {}): PreparedDocumentLink => ({
  assetRef: resourceRef('asset', 'asset-1'),
  classification: 'fixture.classification.customer',
  documentRef: resourceRef('document', 'document-1'),
  form: 'LINK',
  position: 0,
  recipientScope: 'ORIGINAL_RECIPIENT',
  revision: 1,
  ...overrides,
});
export const anotherRef = resourceRef;

export const INTENT = MessageIntentIdSchema.make('1c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a11');
export const ATTEMPT = DeliveryAttemptIdSchema.make('2c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a12');
export const tenantIdOf = (tenantId: string) => ObservationTenantIdSchema.make(tenantId);

export const RECIPIENT = 'person@example.test';
export const SUBJECT = 'LEAK-SUBJECT';
export const TEXT = 'LEAK-BODY one-time code 123456';
export const HTML = '<p>LEAK-HTML</p>';

export const preparedMessage = (overrides: Partial<PreparedSubmission> = {}): PreparedSubmission => ({
  attemptId: ATTEMPT,
  channel: 'email',
  documents: [],
  html: Redacted.make(HTML),
  intentId: INTENT,
  purpose: CommunicationPurposeKeySchema.make('fixture.source.notice'),
  recipientRef: resourceRef('contact', 'contact-1'),
  recipientRole: Schema.decodeUnknownSync(OriginalRecipientBindingSchema.fields.role)('primary'),
  subject: Redacted.make(SUBJECT),
  template: {
    contentDigest: 'a'.repeat(64),
    language: 'cs',
    revisionId: '3c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a13',
    revisionNumber: 1,
  },
  tenantId: tenantIdOf(TENANT_A),
  text: Redacted.make(TEXT),
  to: Redacted.make(RECIPIENT),
  typeId: 'fixture.source.notice',
  ...overrides,
});

export const authorizationOf = ({ attemptId, intentId, tenantId }: PreparedSubmission): CallAuthorization => ({
  attemptId,
  intentId,
  tenantId,
});

/** What the provider side does with a request it has received. */
export type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

export const answering =
  (status: number, body: Readonly<Record<string, string>>): Respond =>
  () =>
    Effect.succeed(Response.json(body, { status }));

export const accepting = answering(200, { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });

const SentBodySchema = Schema.fromJsonString(Schema.Unknown);

export const providerDouble = (respond: Respond = accepting) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    return respond(request).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)));
  });
  /** What the provider received, with the request body read back from its bytes. */
  const received = () =>
    requests.map((request) => ({
      body: Match.value(request.body).pipe(
        Match.tag('Uint8Array', (bytes) =>
          Schema.decodeUnknownSync(SentBodySchema)(new TextDecoder().decode(bytes.body)),
        ),
        Match.orElse(() => 'no body'),
      ),
      headers: request.headers,
      method: request.method,
      url: request.url,
    }));
  return { client, received, requests };
};

/** The real transport over the double, from the given fictional variables. */
export const transportOver = (
  provider: ReturnType<typeof providerDouble>,
  variables: ProviderVariables = twoSenders(),
) =>
  resolveProviderConfiguration(variables).pipe(
    Effect.flatMap(makeMessagingTransport),
    Effect.provideService(HttpClient.HttpClient, provider.client),
  );

export const boundOf = Effect.fn('TransportFixture.bound')(function* bound(
  provider: ReturnType<typeof providerDouble>,
  message: PreparedSubmission = preparedMessage(),
  variables?: ProviderVariables,
) {
  const transport = yield* transportOver(provider, variables);
  const result = yield* transport.bind(message);
  return result.kind === 'BOUND'
    ? (result satisfies BoundSubmission)
    : yield* Effect.die(`expected a binding, got ${result.result.outcome.kind}`);
});

/** Binds and makes the one authorized call. */
export const submitted = Effect.fn('TransportFixture.submitted')(function* submit(
  provider: ReturnType<typeof providerDouble>,
  message: PreparedSubmission = preparedMessage(),
  variables?: ProviderVariables,
) {
  const bound = yield* boundOf(provider, message, variables);
  return { binding: bound.binding, result: yield* bound.submit(authorizationOf(message)) };
});
