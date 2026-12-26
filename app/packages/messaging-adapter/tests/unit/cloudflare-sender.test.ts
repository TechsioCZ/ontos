import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { json, resolved, TENANT_A, twoSenders } from '../support/provider-variables.ts';
import {
  authorizationOf,
  boundOf,
  preparedMessage,
  providerDouble,
  RECIPIENT,
  submitted,
} from '../support/transport-fixture.spec.ts';

const accountRef = '0123456789abcdef0123456789abcdef';
const sender = {
  accountRef,
  apiKey: 'cfut_fictional_token',
  apiKeyAccountRef: accountRef,
  configurationRef: 'sender-cloudflare-1',
  environment: 'stage',
  from: 'OntOS <noreply@a.example.test>',
  provider: 'cloudflare',
  tenantId: TENANT_A,
} as const;
const variables = twoSenders([sender], { webhooks: json([]) });
const receipt = { delivered: [], message_id: 'cf-message-1', permanent_bounces: [], queued: [RECIPIENT] };

describe('a Cloudflare sender', () => {
  it.effect('refuses any endpoint, malformed account, sender or token before binding', () =>
    Effect.gen(function* refused() {
      for (const entry of [
        { ...sender, endpoint: 'https://api.resend.com/emails' },
        { ...sender, accountRef: 'account-a', apiKeyAccountRef: 'account-a' },
        { ...sender, from: 'not-an-address' },
        { ...sender, apiKey: 'two words' },
      ]) {
        const { configuration, logged } = yield* resolved(twoSenders([entry]));
        expect(configuration.kind === 'CONFIGURED' && configuration.senders.size === 0).toBe(true);
        expect(logged).toContain('PROVIDER_SENDER_UNUSABLE');
      }
    }),
  );

  it.effect('requires no Resend route and submits only the authorized message to its own account', () =>
    Effect.gen(function* accepted() {
      const provider = providerDouble(() => Effect.succeed(Response.json({ result: receipt, success: true })));
      const message = preparedMessage();
      const bound = yield* boundOf(provider, message, variables);
      expect(provider.requests).toHaveLength(0);
      const providerKey = `cloudflare:${accountRef}:stage`;
      expect(bound.binding.providerKey).toBe(providerKey);
      const { outcome } = yield* bound.submit(authorizationOf(message));
      expect(outcome).toStrictEqual({ kind: 'ACCEPTED', providerKey, providerRef: 'cf-message-1' });
      expect(provider.received()).toMatchObject([
        {
          body: { from: sender.from, to: RECIPIENT },
          headers: { authorization: `Bearer ${sender.apiKey}` },
          method: 'POST',
          url: `https://api.cloudflare.com/client/v4/accounts/${accountRef}/email/sending/send`,
        },
      ]);
      expect(provider.requests[0]?.headers['idempotency-key']).toBeUndefined();
    }),
  );

  it.effect('does not repeat a submission when the response was lost', () =>
    Effect.gen(function* lostAnswer() {
      const provider = providerDouble((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: 'lost after submission', request }),
          }),
        ),
      );
      const { result } = yield* submitted(provider, preparedMessage(), variables);
      expect(result.outcome).toStrictEqual({ kind: 'INDETERMINATE', reason: 'transport' });
      expect(provider.requests).toHaveLength(1);
    }),
  );

  it.effect('redirects, gateway errors and contradictory receipts never authorize a retry', () =>
    Effect.gen(function* unknownAnswers() {
      for (const response of [
        new Response(null, { status: 307 }),
        new Response(null, { status: 408 }),
        new Response(null, { status: 502 }),
        Response.json({ result: receipt, success: false }),
        Response.json({ result: { ...receipt, permanent_bounces: [RECIPIENT] }, success: true }),
      ]) {
        const provider = providerDouble(() => Effect.succeed(response));
        const { result } = yield* submitted(provider, preparedMessage(), variables);
        expect(result.outcome).toStrictEqual({ kind: 'INDETERMINATE', reason: 'response_invalid' });
        expect(provider.requests).toHaveLength(1);
      }
    }),
  );
});
