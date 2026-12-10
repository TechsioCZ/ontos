import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import type { PreparedSubmission } from '@app/communications-contracts/prepared-submission';
import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '@app/communications-contracts/communication-intake';
import { Effect, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import type { ProviderVariables } from '../../src/configuration.ts';
import {
  capturedLogs,
  DIGEST_KEY,
  digestKeyEntry,
  json,
  senderA,
  senderB,
  TENANT_A,
  TENANT_B,
  twoSenders,
} from '../support/provider-variables.ts';
import {
  anotherRef,
  answering,
  ATTEMPT,
  authorizationOf,
  boundOf,
  documentLink,
  HTML,
  INTENT,
  preparedMessage,
  providerDouble,
  RECIPIENT,
  SUBJECT,
  submitted,
  tenantIdOf,
  TEXT,
  transportOver,
} from '../support/transport-fixture.spec.ts';

/**
 * [#1638, #1641, #1643] What one prepared message is bound to before any request, and what the one authorized call sends.
 * The configuration and the provider are FICTIONAL and a TEST DOUBLE.
 */

const OTHER_ATTEMPT = DeliveryAttemptIdSchema.make('4c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a14');
const OTHER_INTENT = MessageIntentIdSchema.make('5c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a15');

const notSubmitted = Effect.fn('TransportTest.notSubmitted')(function* refused(
  message: PreparedSubmission,
  variables: ProviderVariables,
) {
  const provider = providerDouble();
  const transport = yield* transportOver(provider, variables);
  const result = yield* transport.bind(message);
  expect(provider.requests).toStrictEqual([]);
  return result.kind === 'NOT_SUBMITTED' ? result.result : yield* Effect.die('expected no binding');
});

describe('nothing is bound without a usable configuration (#1638)', () => {
  const identities = { attemptId: ATTEMPT, intentId: INTENT, tenantId: tenantIdOf(TENANT_A) };

  it.effect('a deployment without any provider variable has no adapter', () =>
    Effect.gen(function* noAdapter() {
      expect(yield* notSubmitted(preparedMessage(), {})).toStrictEqual({
        ...identities,
        outcome: { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
      });
    }),
  );

  const unusable: readonly (readonly [string, ProviderVariables])[] = [
    ['an unreadable variable', { ...twoSenders(), senders: Redacted.make('[') }],
    ['no entry of the Tenant', twoSenders([senderB])],
    ['no sender variable beside a digest key', { digestKey: json(digestKeyEntry) }],
    ['two entries of the Tenant', twoSenders([senderA, { ...senderA, apiKey: 're_fictional_other' }])],
    ['no digest key', { senders: json([senderA]) }],
    ['an entry the provider client could not use', twoSenders([{ ...senderA, from: 'Company A' }])],
  ];

  it.effect.each(unusable)('%s: a proven non-submission, never another entry', ([, variables]) =>
    Effect.gen(function* brokenConfiguration() {
      expect(yield* notSubmitted(preparedMessage(), variables)).toStrictEqual({
        ...identities,
        outcome: { kind: 'UNAVAILABLE', reason: 'configuration' },
      });
    }),
  );

  it.effect('an attachment is refused as invalid, never dropped or sent as a link', () =>
    Effect.gen(function* attachment() {
      // the published type cannot express an attachment: only a value forged past it can reach this line
      const forged = documentLink();
      Object.assign(forged, { form: 'ATTACHMENT' });
      expect(yield* notSubmitted(preparedMessage({ documents: [documentLink(), forged] }), twoSenders())).toStrictEqual(
        {
          ...identities,
          outcome: {
            field: 'documents',
            kind: 'MESSAGE_INVALID',
            proof: 'PROVIDER_NOT_ASKED',
            reason: 'invalid_format',
          },
        },
      );
    }),
  );
});

describe('the binding of one attempt (#1641, #1643)', () => {
  it.effect('names the provider account, environment, configuration, key and digest, and nothing else', () =>
    Effect.gen(function* binding() {
      const provider = providerDouble();
      const { binding: bound } = yield* boundOf(provider);
      expect(bound).toStrictEqual({
        accountRef: 'account-a',
        configurationRef: 'sender-a-1',
        contentDigest: bound.contentDigest,
        digestKeyRef: 'digest-key-1',
        environment: 'production',
        idempotencyKey: `ontos-production-attempt-${ATTEMPT}`,
        providerKey: 'resend:account-a:production',
      });
      expect(bound.contentDigest).toMatch(/^hmac-sha256:[0-9a-f]{64}$/u);
      yield* Schema.decodeUnknownEffect(ProviderBindingSchema, { onExcessProperty: 'error' })(bound);
      // binding does no I/O
      expect(provider.requests).toStrictEqual([]);
    }),
  );

  // [#1643 GOLD F2] two deployments that share a provider account never send the same key for the same attempt
  it.effect('gives the same attempt in two environments two keys, on the binding and on the wire', () =>
    Effect.gen(function* perEnvironment() {
      const production = providerDouble();
      const staging = providerDouble();
      const inProduction = yield* submitted(production, preparedMessage(), twoSenders([senderA]));
      const inStaging = yield* submitted(
        staging,
        preparedMessage(),
        twoSenders([{ ...senderA, environment: 'staging' }]),
      );
      expect([inProduction.binding.idempotencyKey, inStaging.binding.idempotencyKey]).toStrictEqual([
        `ontos-production-attempt-${ATTEMPT}`,
        `ontos-staging-attempt-${ATTEMPT}`,
      ]);
      expect(
        [...production.requests, ...staging.requests].map(({ headers }) => headers['idempotency-key']),
      ).toStrictEqual([inProduction.binding.idempotencyKey, inStaging.binding.idempotencyKey]);
    }),
  );

  it.effect('is the same for the same attempt and content, whenever it is bound again', () =>
    Effect.gen(function* stable() {
      const first = yield* boundOf(providerDouble());
      const again = yield* boundOf(providerDouble());
      expect(again.binding).toStrictEqual(first.binding);
    }),
  );

  it.effect('survives a rotated credential of the same account, which is then used', () =>
    Effect.gen(function* rotation() {
      const before = yield* boundOf(providerDouble());
      const provider = providerDouble();
      const after = yield* submitted(
        provider,
        preparedMessage(),
        twoSenders([{ ...senderA, apiKey: 're_fictional_rotated' }]),
      );
      expect(after.binding).toStrictEqual(before.binding);
      expect(provider.received().map(({ headers }) => headers['authorization'])).toStrictEqual([
        'Bearer re_fictional_rotated',
      ]);
    }),
  );
});

const digestOf = (message: PreparedSubmission, variables?: ProviderVariables) =>
  boundOf(providerDouble(), message, variables).pipe(Effect.map(({ binding }) => binding.contentDigest));

/** Another path of the one allowed origin: an endpoint on any other host is refused when the configuration is read. */
const RELAY_ENDPOINT = 'https://api.resend.com/relay-path/emails';
const WITH_DOCUMENT = preparedMessage({ documents: [documentLink()] });
const { template } = preparedMessage();

describe('the content digest covers what the provider is given (#1643)', () => {
  const changed: readonly (readonly [string, Partial<PreparedSubmission>])[] = [
    ['the recipient', { to: Redacted.make('other@example.test') }],
    ['the subject', { subject: Redacted.make(`${SUBJECT}.`) }],
    ['the text', { text: Redacted.make(`${TEXT}.`) }],
    ['the HTML', { html: Redacted.make(`${HTML}.`) }],
    ['the template revision', { template: { ...template, revisionId: '6c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a16' } }],
    ['the revision number', { template: { ...template, revisionNumber: 2 } }],
    ['the template content digest', { template: { ...template, contentDigest: 'b'.repeat(64) } }],
    ['the language', { template: { ...template, language: 'en' } }],
    ['the intent', { intentId: OTHER_INTENT }],
    ['the attempt', { attemptId: OTHER_ATTEMPT }],
  ];

  it.effect.each(changed)('changes with %s', ([, override]) =>
    Effect.gen(function* changedContent() {
      expect(yield* digestOf(preparedMessage(override))).not.toBe(yield* digestOf(preparedMessage()));
    }),
  );

  it.effect('changes when the HTML is absent', () =>
    Effect.gen(function* noHtml() {
      const { html: _html, ...textOnly } = preparedMessage();
      expect(yield* digestOf(textOnly)).not.toBe(yield* digestOf(preparedMessage()));
      // an empty HTML is refused when it is bound, so the nearest bindable one stands for it
      expect(yield* digestOf(textOnly)).not.toBe(yield* digestOf(preparedMessage({ html: Redacted.make(' ') })));
    }),
  );

  const documents: readonly (readonly [string, PreparedSubmission['documents']])[] = [
    ['no document', []],
    ['one more document', [documentLink(), documentLink({ position: 1 })]],
    ['another position', [documentLink({ position: 1 })]],
    ['another document', [documentLink({ documentRef: anotherRef('document', 'document-2') })]],
    ['another asset', [documentLink({ assetRef: anotherRef('asset', 'asset-2') })]],
    ['another classification', [documentLink({ classification: 'fixture.classification.other' })]],
  ];

  it.effect.each(documents)('changes with %s', ([, links]) =>
    Effect.gen(function* changedDocuments() {
      expect(yield* digestOf(preparedMessage({ documents: links }))).not.toBe(yield* digestOf(WITH_DOCUMENT));
    }),
  );

  const configurations: readonly (readonly [string, ProviderVariables])[] = [
    ['the sender', twoSenders([{ ...senderA, from: 'Other <no-reply@a.example.test>' }])],
    ['the endpoint', twoSenders([{ ...senderA, endpoint: RELAY_ENDPOINT }])],
    ['the account', twoSenders([{ ...senderA, accountRef: 'account-c', apiKeyAccountRef: 'account-c' }])],
    ['the environment', twoSenders([{ ...senderA, environment: 'staging' }])],
    ['the digest key', twoSenders(undefined, { digestKey: json({ ...digestKeyEntry, key: `${DIGEST_KEY}!` }) })],
  ];

  it.effect.each(configurations)('changes with %s', ([, variables]) =>
    Effect.gen(function* changedConfiguration() {
      expect(yield* digestOf(preparedMessage(), variables)).not.toBe(yield* digestOf(preparedMessage()));
    }),
  );

  it.effect('reads the endpoint as it is called, however the entry writes it', () =>
    Effect.gen(function* normalizedEndpoint() {
      const written = twoSenders([{ ...senderA, endpoint: 'HTTPS://API.RESEND.COM:443/emails' }]);
      expect(yield* digestOf(preparedMessage(), written)).toBe(yield* digestOf(preparedMessage()));
    }),
  );

  it.effect('keeps the endpoint out of the binding and the logs', () =>
    Effect.gen(function* unsaidEndpoint() {
      const logs = capturedLogs();
      const provider = providerDouble(answering(422, { name: 'validation_error' }));
      const { binding, result } = yield* logs.capture(
        submitted(provider, preparedMessage(), twoSenders([{ ...senderA, endpoint: RELAY_ENDPOINT }])),
      );
      expect(provider.received().map(({ url }) => url)).toStrictEqual([RELAY_ENDPOINT]);
      expect(inspect([binding, result])).not.toContain('relay-path');
      expect(logs.text()).not.toContain('relay-path');
    }),
  );

  it.effect('changes with the Tenant', () =>
    Effect.gen(function* otherTenant() {
      const shared = twoSenders([
        { ...senderA, sharedAccount: true },
        { ...senderA, sharedAccount: true, tenantId: TENANT_B },
      ]);
      expect(yield* digestOf(preparedMessage({ tenantId: tenantIdOf(TENANT_B) }), shared)).not.toBe(
        yield* digestOf(preparedMessage(), shared),
      );
    }),
  );

  it.effect('keeps neighbouring fields apart', () =>
    Effect.gen(function* boundaries() {
      const left = preparedMessage({ subject: Redacted.make('ab'), text: Redacted.make('c') });
      const right = preparedMessage({ subject: Redacted.make('a'), text: Redacted.make('bc') });
      expect(yield* digestOf(left)).not.toBe(yield* digestOf(right));
    }),
  );

  it.effect('reads the recipient as it is sent, without surrounding space', () =>
    Effect.gen(function* trimmed() {
      expect(yield* digestOf(preparedMessage({ to: Redacted.make(` ${RECIPIENT} `) }))).toBe(
        yield* digestOf(preparedMessage()),
      );
    }),
  );
});

describe('the one authorized call (#1638, #1643)', () => {
  it.effect('is one POST with the configured sender, the attempt key and the three correlation tags', () =>
    Effect.gen(function* sent() {
      const provider = providerDouble();
      yield* submitted(provider);
      expect(provider.received()).toStrictEqual([
        {
          body: {
            from: senderA.from,
            html: HTML,
            subject: SUBJECT,
            tags: [
              { name: 'ontos_attempt', value: ATTEMPT },
              { name: 'ontos_intent', value: INTENT },
              { name: 'ontos_tenant', value: TENANT_A },
            ],
            text: TEXT,
            to: [RECIPIENT],
          },
          headers: expect.objectContaining({
            authorization: `Bearer ${senderA.apiKey}`,
            'idempotency-key': `ontos-production-attempt-${ATTEMPT}`,
          }),
          method: 'POST',
          url: 'https://api.resend.com/emails',
        },
      ]);
    }),
  );

  it.effect('takes the sender, account and endpoint from configuration, whatever the message carries', () =>
    Effect.gen(function* override() {
      const message = preparedMessage();
      Object.assign(message, {
        apiKey: senderB.apiKey,
        endpoint: 'https://attacker.example.test/emails',
        from: 'attacker@example.test',
        providerKey: 'resend:account-b:production',
      });
      const provider = providerDouble();
      const { binding } = yield* submitted(provider, message);
      const [request] = provider.received();
      expect(binding.providerKey).toBe('resend:account-a:production');
      expect(request?.url).toBe('https://api.resend.com/emails');
      expect(request?.headers['authorization']).toBe(`Bearer ${senderA.apiKey}`);
      expect(request?.body).toMatchObject({ from: senderA.from });
    }),
  );

  it.effect('of another Tenant goes out with that Tenant’s own sender and credential', () =>
    Effect.gen(function* perTenant() {
      const provider = providerDouble();
      const { binding } = yield* submitted(provider, preparedMessage({ tenantId: tenantIdOf(TENANT_B) }));
      expect(binding.providerKey).toBe('resend:account-b:production');
      expect(provider.received()[0]?.headers['authorization']).toBe(`Bearer ${senderB.apiKey}`);
      expect(provider.received()[0]?.body).toMatchObject({ from: senderB.from });
    }),
  );

  const others = [
    ['Tenant', { tenantId: tenantIdOf(TENANT_B) }],
    ['intent', { intentId: OTHER_INTENT }],
    ['attempt', { attemptId: OTHER_ATTEMPT }],
  ] as const;

  it.effect.each(others)('of another %s reaches no provider', ([, other]) =>
    Effect.gen(function* refused() {
      const provider = providerDouble();
      const bound = yield* boundOf(provider);
      const authorization = { ...authorizationOf(preparedMessage()), ...other };
      expect(yield* bound.submit(authorization)).toStrictEqual({
        ...authorization,
        outcome: { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' },
      });
      expect(provider.requests).toStrictEqual([]);
    }),
  );
});

describe('the bound message declares how long its one request may take (#1605)', () => {
  it.effect('the declared timeout is the one the request is held to', () =>
    Effect.gen(function* declared() {
      const bound = yield* boundOf(providerDouble());
      expect(bound.callTimeoutMs).toBe(10_000);
    }),
  );
});
