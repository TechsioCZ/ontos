import { PROVIDER_WEBHOOKS_VARIABLE } from '@app/messaging-adapter/webhook-routes';
import { randomBytes, randomUUID, webcrypto } from 'node:crypto';

import { ConfigProvider, DateTime, Effect, Schema } from 'effect';

/**
 * TEST-ONLY side of a Resend webhook: FICTIONAL routes with signing secrets made at run time, and deliveries signed as
 * Svix documents, with Web Crypto's HMAC so that it does not repeat the verifier's implementation. Nothing here is a call of Resend or evidence of it.
 */

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const freshSigningSecret = () => `whsec_${randomBytes(24).toString('base64')}`;

/** One webhook route of one fictional account and Tenant, with whatever a case changes. */
export const routeOf = (tenantId: string, overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  accountRef: 'account-x',
  environment: 'production',
  ingestApiKey: `fictional-ingest-key-${randomUUID()}`,
  routeKey: 'route-x',
  signingSecrets: [freshSigningSecret()],
  tenantId,
  ...overrides,
});
export type RouteCase = ReturnType<typeof routeOf>;

export const webhookVariables = (...routes: readonly Readonly<Record<string, Schema.Json>>[]) => ({
  [PROVIDER_WEBHOOKS_VARIABLE]: encodeJson(routes),
});

/** Runs a program with exactly these deployment variables and no other. */
export const configuredWith =
  (variables: Readonly<Record<string, string>>) =>
  <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
    program.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(variables))));

export interface CallbackCase {
  readonly data?: Readonly<Record<string, Schema.Json>>;
  readonly emailId: string;
  readonly eventId?: string;
  /** The event's own time, as the payload writes it. */
  readonly stamp?: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly type: string;
}

/** An e-mail event with the fields of the official examples, personal ones included, so that a leak would be seen. */
export const callbackBody = ({ data, emailId, stamp, tags, type }: CallbackCase) =>
  encodeJson({
    created_at: stamp ?? '2026-11-30T10:00:00.000Z',
    data: {
      email_id: emailId,
      from: 'Acme <onboarding@resend.dev>',
      subject: 'Sending this example',
      tags,
      to: ['delivered@resend.dev'],
      ...data,
    },
    type,
  });

/** One delivery of that body to a route, signed with its first secret at the current time. */
export const deliveryTo = Effect.fn('ResendCallbackWorld.delivery')(function* delivery(
  route: RouteCase,
  event: CallbackCase,
  body = callbackBody(event),
) {
  const id = event.eventId ?? `msg_${randomUUID().replaceAll('-', '')}`;
  const timestamp = String(Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000));
  const key = yield* Effect.promise(
    async () =>
      await webcrypto.subtle.importKey(
        'raw',
        Buffer.from((route.signingSecrets[0] ?? '').slice('whsec_'.length), 'base64'),
        { hash: 'SHA-256', name: 'HMAC' },
        false,
        ['sign'],
      ),
  );
  const signed = yield* Effect.promise(
    async () => await webcrypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)),
  );
  const signature = Buffer.from(signed).toString('base64');
  return {
    headers: { id, signature: `v1,${signature}`, timestamp },
    rawBody: new TextEncoder().encode(body),
    routeKey: route.routeKey,
  };
});
