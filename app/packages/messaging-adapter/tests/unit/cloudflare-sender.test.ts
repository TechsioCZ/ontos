import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { resolveProviderConfiguration } from '../../src/configuration.ts';
import type { ProviderConfiguration } from '../../src/configuration.ts';
import { makeMessagingTransport } from '../../src/transport.ts';
import { digestKeyEntry, json, resolved, TENANT_A } from '../support/provider-variables.ts';
import { authorizationOf, preparedMessage, providerDouble, RECIPIENT } from '../support/transport-fixture.spec.ts';

/**
 * A sender that submits through the Cloudflare Email Service REST API: the account id is the entry's own `accountRef`, the
 * token its `apiKey`, and nothing else of the entry is a destination. All values are FICTIONAL.
 */

const CLOUDFLARE_ACCOUNT = '384e8a94acf428ce447e7e73122d91d1';
const cloudflareSender = {
  accountRef: CLOUDFLARE_ACCOUNT,
  apiKey: 'cfut_fictional_token',
  apiKeyAccountRef: CLOUDFLARE_ACCOUNT,
  configurationRef: 'sender-cloudflare-1',
  environment: 'dev',
  from: 'OntOS <noreply@a.example.test>',
  provider: 'cloudflare',
  tenantId: TENANT_A,
} as const;

const variables = (entry: Readonly<Record<string, string>> = cloudflareSender) => ({
  digestKey: json(digestKeyEntry),
  senders: json([entry]),
});

const senderOf = (configuration: ProviderConfiguration) =>
  configuration.kind === 'CONFIGURED' ? configuration.senders.get(TENANT_A) : undefined;

describe('a Cloudflare sender', () => {
  it.effect('is keyed by its provider, account and environment, and needs no callback route', () =>
    Effect.gen(function* resolvedSender() {
      const { configuration, logged } = yield* resolved({
        ...variables(),
        // a Resend route list does not list this account, and the sender is not refused for it
        webhooks: json([]),
      });
      expect(senderOf(configuration)).toMatchObject({
        accountRef: CLOUDFLARE_ACCOUNT,
        provider: 'cloudflare',
        providerKey: `cloudflare:${CLOUDFLARE_ACCOUNT}:dev`,
      });
      expect(logged).not.toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
    }),
  );

  it.effect('is refused with an endpoint of its own or an account that is not a Cloudflare account id', () =>
    Effect.gen(function* refused() {
      for (const entry of [
        { ...cloudflareSender, endpoint: 'https://api.resend.com/emails' },
        { ...cloudflareSender, accountRef: 'account-a', apiKeyAccountRef: 'account-a' },
      ]) {
        const { configuration, logged } = yield* resolved(variables(entry));
        expect(senderOf(configuration)).toBeUndefined();
        expect(logged).toContain('PROVIDER_SENDER_UNUSABLE');
      }
    }),
  );

  it.effect('submits the one prepared message to its own account with the token, and holds the provider receipt', () =>
    Effect.gen(function* submitted() {
      const requests: Request[] = [];
      const fetch: typeof globalThis.fetch = (input, init) => {
        requests.push(new Request(input, init));
        return Promise.resolve(
          Response.json({
            result: { delivered: [], message_id: 'cf-message-1', permanent_bounces: [], queued: [RECIPIENT] },
            success: true,
          }),
        );
      };
      const message = preparedMessage();
      const transport = yield* resolveProviderConfiguration(variables()).pipe(
        Effect.flatMap((configuration) => makeMessagingTransport(configuration, fetch)),
        Effect.provideService(HttpClient.HttpClient, providerDouble().client),
      );
      const bound = yield* transport.bind(message);
      expect(bound.kind).toBe('BOUND');
      if (bound.kind !== 'BOUND') {
        return;
      }
      // binding is a check with no request
      expect(requests).toHaveLength(0);
      expect(bound.binding.providerKey).toBe(`cloudflare:${CLOUDFLARE_ACCOUNT}:dev`);
      const { outcome } = yield* bound.submit(authorizationOf(message));
      expect(outcome).toStrictEqual({
        kind: 'ACCEPTED',
        providerKey: `cloudflare:${CLOUDFLARE_ACCOUNT}:dev`,
        providerRef: 'cf-message-1',
      });
      expect(requests.map(({ method, url }) => [method, url])).toStrictEqual([
        ['POST', `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT}/email/sending/send`],
      ]);
      expect(requests[0]?.headers.get('authorization')).toBe('Bearer cfut_fictional_token');
    }),
  );
});
