import { CONTENT_DIGEST_KEY_VARIABLE, PROVIDER_SENDERS_VARIABLE } from '@app/messaging-adapter/configuration';
import { PROVIDER_WEBHOOKS_VARIABLE } from '@app/messaging-adapter/webhook-routes';
import { Context, Effect, Layer, Logger, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClient, HttpClientResponse } from 'effect/http';

import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { resendMessageHandoffLayerFrom } from '../../src/integrations/resend/resend-submission.service.ts';
import { preparedSubmissionOf } from '../support/prepared-submission.fixture.ts';

/**
 * [#1638] The deployment composition of the handoff port from its configuration. The variables are FICTIONAL and given in
 * memory, never read from the process or a file; the HTTP client is a TEST DOUBLE that records what reaches it.
 */

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const MESSAGE = preparedSubmissionOf();
const SENDER = {
  accountRef: 'account-a',
  apiKey: 're_fictional_secret',
  configurationRef: 'sender-1',
  environment: 'production',
  from: 'no-reply@a.example.test',
  tenantId: MESSAGE.tenantId,
};
const DIGEST_KEY = encodeJson({ key: 'fictional-digest-key-of-at-least-32-bytes', ref: 'digest-key-1' });
const CONFIGURED = {
  [CONTENT_DIGEST_KEY_VARIABLE]: DIGEST_KEY,
  [PROVIDER_SENDERS_VARIABLE]: encodeJson([SENDER]),
};

/** Binds the fictional message through the layer built from exactly these variables. */
const boundUnder = Effect.fn('ResendHandoffTest.bound')(function* bound(variables: Readonly<Record<string, string>>) {
  const requests: string[] = [];
  const client = HttpClient.make((request) => {
    requests.push(request.url);
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ id: 'ref-1' })));
  });
  const handoff = Context.get(
    yield* Layer.build(
      resendMessageHandoffLayerFrom(variables).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
    MessageHandoff,
  );
  const result = yield* handoff.bind(MESSAGE);
  expect(requests).toStrictEqual([]);
  return result;
});

const outcomeUnder = (variables: Readonly<Record<string, string>>) =>
  boundUnder(variables).pipe(
    Effect.map((result) => (result.kind === 'NOT_SUBMITTED' ? result.result.outcome : result.binding.providerKey)),
  );

const NO_ADAPTER = { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' };
const BROKEN = { kind: 'UNAVAILABLE', reason: 'configuration' };
const unresolved = (variable: string) => ['$', `{migrator_${variable}}`].join('');

describe('the handoff port composed from the deployment variables (#1638)', () => {
  const cases: readonly (readonly [string, Readonly<Record<string, string>>, unknown])[] = [
    ['no variable at all', {}, NO_ADAPTER],
    ['only the digest key', { [CONTENT_DIGEST_KEY_VARIABLE]: DIGEST_KEY }, BROKEN],
    ['only webhook entries', { [PROVIDER_WEBHOOKS_VARIABLE]: '[]' }, BROKEN],
    ['an approved sender of the Tenant', CONFIGURED, 'resend:account-a:production'],
    [
      'a Cloudflare sender of the Tenant without a Resend webhook',
      {
        ...CONFIGURED,
        [PROVIDER_SENDERS_VARIABLE]: encodeJson([
          { ...SENDER, accountRef: '0123456789abcdef0123456789abcdef', provider: 'cloudflare' },
        ]),
      },
      'cloudflare:0123456789abcdef0123456789abcdef:production',
    ],
    ['senders that cannot be read', { ...CONFIGURED, [PROVIDER_SENDERS_VARIABLE]: 're_fictional_secret' }, BROKEN],
    ['senders without a digest key', { [PROVIDER_SENDERS_VARIABLE]: encodeJson([SENDER]) }, BROKEN],
    // an empty variable is set: a template or secret that resolved to nothing, never a deployment without an adapter
    ['an empty sender variable', { ...CONFIGURED, [PROVIDER_SENDERS_VARIABLE]: '' }, BROKEN],
    ['only an empty sender variable', { [PROVIDER_SENDERS_VARIABLE]: '' }, BROKEN],
    ['only an empty digest key', { [CONTENT_DIGEST_KEY_VARIABLE]: '' }, BROKEN],
    ['only an empty webhook variable', { [PROVIDER_WEBHOOKS_VARIABLE]: '' }, BROKEN],
    ['an empty digest key beside a sender', { ...CONFIGURED, [CONTENT_DIGEST_KEY_VARIABLE]: '' }, BROKEN],
    ['an empty webhook variable beside a sender', { ...CONFIGURED, [PROVIDER_WEBHOOKS_VARIABLE]: '' }, BROKEN],
    ['webhook entries that miss the sender', { ...CONFIGURED, [PROVIDER_WEBHOOKS_VARIABLE]: '[]' }, BROKEN],
    [
      'webhook entries that hold the sender',
      {
        ...CONFIGURED,
        [PROVIDER_WEBHOOKS_VARIABLE]: encodeJson([
          {
            accountRef: SENDER.accountRef,
            environment: SENDER.environment,
            routeKey: 'route-a',
            signingSecrets: [`whsec_${Buffer.from('fictional-signing-key').toString('base64')}`],
            tenantId: SENDER.tenantId,
          },
        ]),
      },
      'resend:account-a:production',
    ],
    // what Zerops passes on for a secret nobody created yet: only the webhook list counts as unset then
    [
      'the webhook reference nothing resolved beside a sender',
      { ...CONFIGURED, [PROVIDER_WEBHOOKS_VARIABLE]: unresolved(PROVIDER_WEBHOOKS_VARIABLE) },
      'resend:account-a:production',
    ],
    ['only the unresolved webhook reference', { [PROVIDER_WEBHOOKS_VARIABLE]: unresolved('X') }, BROKEN],
    [
      'every variable as its unresolved reference',
      {
        [CONTENT_DIGEST_KEY_VARIABLE]: unresolved(CONTENT_DIGEST_KEY_VARIABLE),
        [PROVIDER_SENDERS_VARIABLE]: unresolved(PROVIDER_SENDERS_VARIABLE),
        [PROVIDER_WEBHOOKS_VARIABLE]: unresolved(PROVIDER_WEBHOOKS_VARIABLE),
      },
      BROKEN,
    ],
    [
      'the Resend variables of the shared package',
      { RESEND_API_KEY: 're_fictional_secret', RESEND_FROM_EMAIL: SENDER.from },
      NO_ADAPTER,
    ],
  ];

  it.effect.each(cases)('%s', ([, variables, expected]) =>
    Effect.gen(function* composed() {
      expect(yield* outcomeUnder(variables)).toStrictEqual(expected);
    }),
  );

  it.effect('says a missing sender configuration with its closed code when it is composed', () =>
    Effect.gen(function* said() {
      const lines: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        lines.push(message);
      });
      yield* outcomeUnder({ [PROVIDER_SENDERS_VARIABLE]: '' }).pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      );
      expect(lines).toStrictEqual([['PROVIDER_SENDERS_MISSING']]);
    }),
  );
});
