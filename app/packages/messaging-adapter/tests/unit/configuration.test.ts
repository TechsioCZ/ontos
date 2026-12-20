import { Effect, Redacted } from 'effect';
import { inspect } from 'node:util';
import { describe, expect, it } from 'effect-rstest';

import type { ProviderConfiguration } from '../../src/configuration.ts';
import {
  DIGEST_KEY,
  digestKeyEntry,
  json,
  resolved,
  senderA,
  senderB,
  TENANT_A,
  TENANT_B,
  twoSenders,
} from '../support/provider-variables.ts';
import type { SenderCase } from '../support/provider-variables.ts';

/**
 * [#1638] Provider, account, environment, endpoint, credentials and sender come from the deployment's own variables, one
 * entry for each Tenant. Whatever cannot be resolved without doubt leaves that Tenant with no sender, which the transport
 * answers as a proven non-submission; nothing falls back to another entry. All values are FICTIONAL.
 */

const usable = (configuration: ProviderConfiguration) =>
  configuration.kind === 'CONFIGURED' ? [...configuration.senders.keys()].toSorted() : configuration.kind;

const { apiKey: _apiKey, ...withoutCredential } = senderA;

const signingSecretOf = (accountRef: string) => {
  const key = Buffer.from(`fictional-${accountRef}`).toString('base64');
  return `whsec_${key}`;
};

const webhookOf = ({ accountRef, environment, tenantId }: typeof senderA | typeof senderB) => ({
  accountRef,
  environment,
  routeKey: `route-${accountRef}`,
  // a signing secret of two accounts gives neither a route, so each account has its own
  signingSecrets: [signingSecretOf(accountRef)],
  tenantId,
});

const SECRETS = [senderA.apiKey, senderB.apiKey, DIGEST_KEY, 'no-reply@', 'whsec_'];
const secretsIn = (text: string) => SECRETS.filter((secret) => text.includes(secret));

describe('one approved sender of each Tenant (#1638)', () => {
  it.effect('is the account, environment, endpoint, credential and sender of that entry alone', () =>
    Effect.gen(function* resolvedSenders() {
      const { configuration, logged } = yield* resolved(twoSenders());
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
      const sender = configuration.kind === 'CONFIGURED' ? configuration.senders.get(TENANT_A) : undefined;
      expect(sender).toMatchObject({
        accountRef: 'account-a',
        configurationRef: 'sender-a-1',
        environment: 'production',
        providerKey: 'resend:account-a:production',
      });
      expect(sender?.delivery.from).toBe(senderA.from);
      expect(sender?.delivery.endpoint).toBe('https://api.resend.com/emails');
      expect(sender === undefined ? undefined : Redacted.value(sender.delivery.apiKey)).toBe(senderA.apiKey);
      expect(sender?.digestKey.ref).toBe('digest-key-1');
      expect(logged).toBe('');
    }),
  );

  it.effect('keeps the endpoint of the entry that names one on the Resend API origin', () =>
    Effect.gen(function* ownEndpoint() {
      const { configuration } = yield* resolved(
        twoSenders([{ ...senderA, endpoint: 'https://api.resend.com/v2/emails' }]),
      );
      expect(configuration.kind === 'CONFIGURED' && configuration.senders.get(TENANT_A)?.delivery.endpoint).toBe(
        'https://api.resend.com/v2/emails',
      );
    }),
  );

  it.effect('shows no credential when the whole configuration is serialized or printed', () =>
    Effect.gen(function* redacted() {
      const { configuration } = yield* resolved(twoSenders());
      const sender = configuration.kind === 'CONFIGURED' ? configuration.senders.get(TENANT_A) : undefined;
      const printed = inspect(sender, { depth: Number.POSITIVE_INFINITY });
      expect(printed).toContain('account-a');
      expect([senderA.apiKey, DIGEST_KEY].filter((secret) => printed.includes(secret))).toStrictEqual([]);
    }),
  );
});

describe('only a deployment with no provider variable at all has no adapter (#1638)', () => {
  it.effect('and says nothing about it', () =>
    Effect.gen(function* absent() {
      const { configuration, logged } = yield* resolved({});
      expect(usable(configuration)).toBe('NOT_CONFIGURED');
      expect(logged).toBe('');
    }),
  );

  const empty = Redacted.make('');
  const missing: readonly (readonly [string, Parameters<typeof resolved>[0]])[] = [
    ['only the digest key', { digestKey: json(digestKeyEntry) }],
    ['only webhook entries', { webhooks: json([webhookOf(senderA)]) }],
    ['only an empty digest key', { digestKey: empty }],
    ['only an empty webhook variable', { webhooks: empty }],
    ['only an empty sender variable', { senders: empty }],
    ['an empty sender variable beside the others', twoSenders(undefined, { senders: empty })],
  ];

  it.effect.each(missing)('%s: the sender configuration is broken and said so', ([, variables]) =>
    Effect.gen(function* brokenDeployment() {
      const { configuration, errors, logged } = yield* resolved(variables);
      expect(usable(configuration)).toStrictEqual([]);
      expect(errors).toContain('PROVIDER_SENDERS_MISSING');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('an empty webhook variable does not skip the cross-check', () =>
    Effect.gen(function* emptyWebhooks() {
      const { configuration, errors, logged } = yield* resolved(twoSenders(undefined, { webhooks: empty }));
      expect(usable(configuration)).toStrictEqual([]);
      expect(errors).toContain('PROVIDER_WEBHOOKS_UNREADABLE');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );
});

/** What a deployment passes on for a reference to a secret nobody created yet: the reference's own text. */
const unsetReference = (variable: string) => Redacted.make(['$', `{migrator_${variable}}`].join(''));
const webhookReference = unsetReference('ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS');

describe('a webhook variable that is an unresolved deployment reference counts as unset (#1655)', () => {
  it.effect('does not stop the senders: no route can exist before the secret does', () =>
    Effect.gen(function* notSetYet() {
      const { configuration, errors, logged, warnings } = yield* resolved(
        twoSenders(undefined, { webhooks: webhookReference }),
      );
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
      expect(warnings).toContain('PROVIDER_WEBHOOKS_UNSET_REFERENCE');
      expect(errors).not.toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
      expect(logged).not.toContain('migrator_');
    }),
  );

  const partial: readonly (readonly [string, Parameters<typeof resolved>[0]])[] = [
    ['the reference alone', { webhooks: webhookReference }],
    [
      'every provider variable as its reference',
      {
        digestKey: unsetReference('ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY'),
        senders: unsetReference('ONTOS_COMMUNICATIONS_PROVIDER_SENDERS'),
        webhooks: webhookReference,
      },
    ],
  ];

  it.effect.each(partial)('%s never reads as no adapter, which would finish a message for good', ([, variables]) =>
    Effect.gen(function* stillBroken() {
      const { configuration } = yield* resolved(variables);
      expect(configuration.kind).toBe('CONFIGURED');
      expect(usable(configuration)).toStrictEqual([]);
    }),
  );
});

describe('a present configuration that cannot be read leaves no sender (#1638)', () => {
  const unreadable: readonly (readonly [string, Parameters<typeof resolved>[0], string])[] = [
    ['senders that are not JSON', { ...twoSenders(), senders: Redacted.make('{') }, 'PROVIDER_SENDERS_UNREADABLE'],
    ['senders that are not a list', { ...twoSenders(), senders: json(senderA) }, 'PROVIDER_SENDERS_UNREADABLE'],
    ['an entry without a credential', twoSenders([withoutCredential]), 'PROVIDER_SENDERS_UNREADABLE'],
    [
      'an entry with a field the adapter does not know',
      twoSenders([{ ...senderA, shared_account: true }, senderB]),
      'PROVIDER_SENDERS_UNREADABLE',
    ],
    [
      'an account reference outside the safe alphabet',
      twoSenders([{ ...senderA, accountRef: 'account a' }]),
      'PROVIDER_SENDERS_UNREADABLE',
    ],
    [
      'an environment of 65 characters',
      twoSenders([{ ...senderA, environment: 'e'.repeat(65) }]),
      'PROVIDER_SENDERS_UNREADABLE',
    ],
    [
      'a Tenant that is no identifier',
      twoSenders([{ ...senderA, tenantId: 'tenant-a' }]),
      'PROVIDER_SENDERS_UNREADABLE',
    ],
    ['no digest key', { senders: json([senderA, senderB]) }, 'CONTENT_DIGEST_KEY_UNUSABLE'],
    [
      'a digest key that is not JSON',
      twoSenders(undefined, { digestKey: Redacted.make(DIGEST_KEY) }),
      'CONTENT_DIGEST_KEY_UNUSABLE',
    ],
    [
      'a digest key shorter than the digest',
      twoSenders(undefined, { digestKey: json({ key: 'k'.repeat(31), ref: 'digest-key-1' }) }),
      'CONTENT_DIGEST_KEY_UNUSABLE',
    ],
    [
      'a digest key without a name',
      twoSenders(undefined, { digestKey: json({ key: DIGEST_KEY }) }),
      'CONTENT_DIGEST_KEY_UNUSABLE',
    ],
    [
      'webhook entries that cannot be read',
      twoSenders(undefined, { webhooks: Redacted.make('whsec_fictional') }),
      'PROVIDER_WEBHOOKS_UNREADABLE',
    ],
  ];

  it.effect.each(unreadable)('%s', ([, variables, code]) =>
    Effect.gen(function* unusable() {
      const { configuration, errors, logged } = yield* resolved(variables);
      expect(usable(configuration)).toStrictEqual([]);
      expect(errors).toContain(code);
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );
});

describe('an entry that cannot be used takes only its own Tenant with it (#1638)', () => {
  const broken: readonly (readonly [string, SenderCase])[] = [
    ['an empty API key', { apiKey: '' }],
    ['an API key with a header break', { apiKey: 're_fictional\r\nx: y' }],
    ['an API key with a character outside visible ASCII', { apiKey: 're_fictional_klíč' }],
    ['a sender that is not an address', { from: 'Company A' }],
    ['a plaintext endpoint', { endpoint: 'http://relay.example.test/emails' }],
    ['credentials in the endpoint', { endpoint: 'https://user:pass@relay.example.test/emails' }],
    ['an endpoint that is not a URL', { endpoint: 'relay' }],
    ['an empty endpoint', { endpoint: '' }],
  ];

  it.effect.each(broken)('%s', ([, override]) =>
    Effect.gen(function* brokenEntry() {
      const { configuration, errors, logged } = yield* resolved(twoSenders([{ ...senderA, ...override }, senderB]));
      expect(usable(configuration)).toStrictEqual([TENANT_B]);
      expect(errors).toContain('PROVIDER_SENDER_UNUSABLE');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('two entries of one Tenant are ambiguous, in any letter case, and neither is used', () =>
    Effect.gen(function* ambiguous() {
      const second = { ...senderA, accountRef: 'account-c', apiKey: 're_fictional_secret_c' };
      for (const tenantId of [TENANT_A, TENANT_A.toUpperCase()]) {
        const { configuration, errors, logged } = yield* resolved(
          twoSenders([senderA, { ...second, tenantId }, senderB]),
        );
        expect(usable(configuration)).toStrictEqual([TENANT_B]);
        expect(errors).toContain('PROVIDER_SENDER_AMBIGUOUS');
        expect(secretsIn(logged)).toStrictEqual([]);
      }
    }),
  );
});

// [#1638 GOLD F2, #1603 GOLD G] a valid HTTPS URL is no proof of an approved destination: the credential and the message go
// to the Resend API origin alone, and any other host is refused when the configuration is read, never when a message is sent
describe('an endpoint outside the Resend API origin is refused at load (#1638)', () => {
  const foreign = [
    'https://relay.example.test/emails',
    'https://api.resend.com.example.test/emails',
    'https://example.test/api.resend.com/emails',
    'https://api.resend.com:8443/emails',
    'https://resend.com/emails',
  ];

  it.effect.each(foreign)('%s', (endpoint) =>
    Effect.gen(function* foreignHost() {
      const { configuration, errors, logged } = yield* resolved(twoSenders([{ ...senderA, endpoint }, senderB]));
      expect(usable(configuration)).toStrictEqual([TENANT_B]);
      expect(errors).toContain('PROVIDER_SENDER_ENDPOINT_NOT_ALLOWED');
      expect(logged).not.toContain('example.test');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('a plaintext Resend endpoint is refused too', () =>
    Effect.gen(function* plaintext() {
      const { configuration, errors } = yield* resolved(
        twoSenders([
          { ...senderA, endpoint: new URL('/emails', 'https://api.resend.com').href.replace(/^https:/u, 'http:') },
          senderB,
        ]),
      );
      expect(usable(configuration)).toStrictEqual([TENANT_B]);
      expect(errors).toContain('PROVIDER_SENDER_UNUSABLE');
    }),
  );

  it.effect.each(['https://api.resend.com/emails', 'HTTPS://API.RESEND.COM:443/emails'])(
    'the Resend origin is accepted: %s',
    (endpoint) =>
      Effect.gen(function* resendOrigin() {
        const { configuration, logged } = yield* resolved(twoSenders([{ ...senderA, endpoint }, senderB]));
        expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
        expect(logged).toBe('');
      }),
  );
});

// [#1641 GOLD F4] a credential is used only where it is declared for the account its sender stands on
describe('a credential declared for another account is refused at load (#1641)', () => {
  it.effect('a credential declared for the entry’s own account is used', () =>
    Effect.gen(function* sameAccount() {
      const { configuration, logged } = yield* resolved(
        twoSenders([{ ...senderA, apiKeyAccountRef: senderA.accountRef }, senderB]),
      );
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
      expect(logged).toBe('');
    }),
  );

  it.effect('a credential with no declared account is used but never silently', () =>
    Effect.gen(function* undeclaredAccount() {
      const { apiKeyAccountRef: _omitted, ...undeclared } = senderA;
      const { configuration, logged, warnings } = yield* resolved(twoSenders([undeclared, senderB]));
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
      expect(warnings).toContain('PROVIDER_SENDER_KEY_ACCOUNT_UNDECLARED');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('a credential declared for another account leaves that Tenant alone without a sender', () =>
    Effect.gen(function* otherAccount() {
      const { configuration, errors, logged } = yield* resolved(
        twoSenders([{ ...senderA, apiKeyAccountRef: 'account-y' }, senderB]),
      );
      expect(usable(configuration)).toStrictEqual([TENANT_B]);
      expect(errors).toContain('PROVIDER_SENDER_KEY_ACCOUNT_MISMATCH');
      expect(logged).not.toContain('account-y');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('a credential declaration outside the account alphabet is unreadable', () =>
    Effect.gen(function* unreadableDeclaration() {
      const { configuration, errors } = yield* resolved(
        twoSenders([{ ...senderA, apiKeyAccountRef: 'account a' }, senderB]),
      );
      expect(usable(configuration)).toStrictEqual([]);
      expect(errors).toContain('PROVIDER_SENDERS_UNREADABLE');
    }),
  );
});

describe('two Tenants use one provider account only where each says so (#1638)', () => {
  const sharedKey = {
    ...senderB,
    accountRef: senderA.accountRef,
    apiKey: senderA.apiKey,
    apiKeyAccountRef: senderA.accountRef,
  };
  const notApproved: readonly (readonly [string, readonly SenderCase[]])[] = [
    ['neither entry says the account is shared', [senderA, sharedKey]],
    ['only one entry says it', [{ ...senderA, sharedAccount: true }, sharedKey]],
    ['one says it is not', [senderA, { ...sharedKey, sharedAccount: false }]],
    [
      'the account is shared in another environment',
      [
        { ...senderA, sharedAccount: true },
        { ...senderB, accountRef: senderA.accountRef, environment: 'staging' },
      ],
    ],
    ['one credential stands under two account references', [senderA, { ...senderB, apiKey: senderA.apiKey }]],
    [
      'one credential stands under two account references that both say shared',
      [
        { ...senderA, sharedAccount: true },
        { ...senderB, apiKey: senderA.apiKey, sharedAccount: true },
      ],
    ],
  ];

  it.effect.each(notApproved)('%s: neither Tenant has a sender', ([, senders]) =>
    Effect.gen(function* unshared() {
      const { configuration, errors, logged } = yield* resolved(twoSenders(senders));
      expect(usable(configuration)).toStrictEqual([]);
      expect(errors).toContain('PROVIDER_ACCOUNT_NOT_SHARED');
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('with both entries saying it, each Tenant keeps its own sender and the one account', () =>
    Effect.gen(function* shared() {
      const { configuration } = yield* resolved(
        twoSenders([
          { ...senderA, sharedAccount: true },
          { ...sharedKey, sharedAccount: true },
        ]),
      );
      const senders = configuration.kind === 'CONFIGURED' ? configuration.senders : new Map<string, never>();
      expect([TENANT_A, TENANT_B].map((tenant) => senders.get(tenant)?.delivery.from)).toStrictEqual([
        senderA.from,
        senderB.from,
      ]);
      expect([TENANT_A, TENANT_B].map((tenant) => senders.get(tenant)?.providerKey)).toStrictEqual([
        'resend:account-a:production',
        'resend:account-a:production',
      ]);
    }),
  );

  it.effect('two accounts need no statement, in the same or another environment', () =>
    Effect.gen(function* separate() {
      const { configuration } = yield* resolved(twoSenders());
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
    }),
  );
});

describe('where webhook entries are configured too, every sender is one of them (#1638)', () => {
  it.effect('a sender without its entry is unusable and its Tenant alone', () =>
    Effect.gen(function* mismatch() {
      const cases = [
        [webhookOf(senderB)],
        [{ ...webhookOf(senderA), environment: 'staging' }, webhookOf(senderB)],
        [{ ...webhookOf(senderA), accountRef: 'account-old' }, webhookOf(senderB)],
        [{ ...webhookOf(senderA), tenantId: TENANT_B }, webhookOf(senderB)],
      ];
      for (const webhooks of cases) {
        const { configuration, errors, logged } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
        expect(usable(configuration)).toStrictEqual([TENANT_B]);
        expect(errors).toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
        expect(secretsIn(logged)).toStrictEqual([]);
      }
    }),
  );

  it.effect('an entry the callback route would refuse is no entry for the sender either', () =>
    Effect.gen(function* unusableRoute() {
      const { routeKey: _routeKey, ...withoutRouteKey } = webhookOf(senderA);
      const cases = [
        [withoutRouteKey, webhookOf(senderB)],
        [{ ...webhookOf(senderA), signingSecrets: ['whsec_not base64'] }, webhookOf(senderB)],
        [{ ...webhookOf(senderA), unknown: true }, webhookOf(senderB)],
      ];
      for (const webhooks of cases) {
        const { configuration, errors, logged } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
        expect(usable(configuration)).toStrictEqual([TENANT_B]);
        expect(errors).toContain('PROVIDER_WEBHOOK_UNUSABLE');
        expect(errors).toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
        expect(secretsIn(logged)).toStrictEqual([]);
      }
    }),
  );

  it.effect(
    'a malformed entry that names a Tenant stops that Tenant alone, though it has a usable entry too (AD-9)',
    () =>
      Effect.gen(function* isolated() {
        const { routeKey: _routeKey, ...withoutRouteKey } = webhookOf(senderA);
        const webhooks = [webhookOf(senderA), withoutRouteKey, webhookOf(senderB)];
        const { configuration, errors, logged } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
        expect(usable(configuration)).toStrictEqual([TENANT_B]);
        expect(errors).toContain('PROVIDER_WEBHOOK_UNUSABLE');
        expect(errors).toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
        expect(secretsIn(logged)).toStrictEqual([]);
      }),
  );

  it.effect('a malformed entry that names no Tenant stops no sender (AD-9)', () =>
    Effect.gen(function* unnamed() {
      const cases = [
        [webhookOf(senderA), webhookOf(senderB), { ...webhookOf(senderB), tenantId: 'not-a-tenant' }],
        [webhookOf(senderA), webhookOf(senderB), 'not an entry'],
      ];
      for (const webhooks of cases) {
        const { configuration, errors } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
        expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
        expect(errors).toContain('PROVIDER_WEBHOOK_UNUSABLE');
        expect(errors).not.toContain('PROVIDER_SENDER_WITHOUT_WEBHOOK');
      }
    }),
  );

  // [#1651 GOLD F7] the current secret and, while it is rotated, the previous one: never an open list of old secrets
  it.effect.each([
    [1, [TENANT_A, TENANT_B]],
    [2, [TENANT_A, TENANT_B]],
    [3, [TENANT_B]],
  ] as const)('an entry with %i signing secrets', ([count, senders]) =>
    Effect.gen(function* secretCount() {
      const secrets = Array.from({ length: count }, (_, index) => signingSecretOf(`account-a-${index}`));
      const webhooks = [{ ...webhookOf(senderA), signingSecrets: secrets }, webhookOf(senderB)];
      const { configuration, errors, logged } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
      expect(usable(configuration)).toStrictEqual(senders);
      expect(errors.includes('PROVIDER_WEBHOOK_UNUSABLE')).toBe(count > 2);
      expect(secretsIn(logged)).toStrictEqual([]);
    }),
  );

  it.effect('further entries, of an account used before, are allowed', () =>
    Effect.gen(function* historical() {
      const former = {
        ...webhookOf(senderA),
        accountRef: 'account-old',
        routeKey: 'route-account-old',
        signingSecrets: [signingSecretOf('account-old')],
      };
      const webhooks = [webhookOf(senderA), webhookOf(senderB), former];
      const { configuration, logged } = yield* resolved(twoSenders(undefined, { webhooks: json(webhooks) }));
      expect(usable(configuration)).toStrictEqual([TENANT_A, TENANT_B]);
      expect(logged).toBe('');
    }),
  );
});
