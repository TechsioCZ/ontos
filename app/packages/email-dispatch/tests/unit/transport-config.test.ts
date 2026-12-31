import { ConfigProvider, Deferred, Effect, Fiber, Layer, Context, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { emailEnvironment, emailTransport, nodeEmailTransport } from '../../src/transport.node.ts';
import { recipientDelivery } from '../../src/transport-runtime.ts';

import { Digest } from 'effect/crypto';
import { EmailDeliveryService, EmailDeliveryUnavailable } from '@app/email-delivery/server';
import { akrosSmtpLayer, approvedAkrosSmtp } from '../../src/akros-smtp.node.ts';
import { deliveryRoute } from '../../src/dispatcher/dispatch.ts';

const approved = '2027-01-03T23:00:00.000Z';
const processStart = 1_799_017_200_000;

const configured = ConfigProvider.fromUnknown(
  {
    EMAIL_PROVIDER: 'smtp',
    ONTOS_EMAIL_DISPATCH_SECRET: 'request-private',
    SMTP_HOST: 'first.example',
    SMTP_PORT: ' 2525 ',
    SMTP_SECURE: 'false',
  },
  { preserveEmptyStrings: true },
);
const disabled = ConfigProvider.fromUnknown(
  { EMAIL_PROVIDER: 'none', SMTP_HOST: 'second.example' },
  { preserveEmptyStrings: true },
);

it.effect('the same native transport program decodes each request provider without retaining credentials', () =>
  Effect.gen(function* requestConfiguration() {
    let reads = 0;
    const provider = ConfigProvider.make((path) =>
      Effect.suspend(() => {
        reads += 1;
        return configured.load(path);
      }),
    );
    const first = emailTransport.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    expect(reads).toBe(0);
    expect((yield* first).provider).toEqual({ configured: true, label: 'SMTP server first.example:2525' });
    const second = yield* emailTransport.pipe(Effect.provideService(ConfigProvider.ConfigProvider, disabled));
    expect(second.provider).toEqual({ configured: false, label: null });
    expect((yield* first).provider).toEqual({ configured: true, label: 'SMTP server first.example:2525' });
    expect(reads).toBeGreaterThan(0);
  }),
);

it.effect('a pending request configuration does not hold another request or leak its provider', () =>
  Effect.gen(function* independentConfiguration() {
    const started = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const pending = ConfigProvider.make((path) =>
      Deferred.succeed(started, true).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(configured.load(path)),
      ),
    );
    const first = yield* emailTransport.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, pending),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    const second = yield* emailTransport.pipe(Effect.provideService(ConfigProvider.ConfigProvider, disabled));
    expect(second.provider).toEqual({ configured: false, label: null });
    yield* Deferred.succeed(release, true);
    expect((yield* Fiber.join(first)).provider).toEqual({
      configured: true,
      label: 'SMTP server first.example:2525',
    });
  }),
);

it.effect('an explicit empty dispatch credential remains empty, not a cached previous request credential', () =>
  Effect.gen(function* emptyCredential() {
    const environment = yield* emailEnvironment.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_EMAIL_DISPATCH_SECRET: '' }, { preserveEmptyStrings: true }),
      ),
    );
    expect(environment.ONTOS_EMAIL_DISPATCH_SECRET).toBeDefined();
    const absent = yield* emailEnvironment.pipe(Effect.provideService(ConfigProvider.ConfigProvider, disabled));
    expect(absent.ONTOS_EMAIL_DISPATCH_SECRET).toBeUndefined();
  }),
);

it.effect('EMAIL_PROVIDER=cloudflare-api selects the Cloudflare Email Service API and needs both credentials', () =>
  Effect.gen(function* cloudflareApiSelection() {
    const withCredentials = yield* emailTransport.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(
          {
            CLOUDFLARE_EMAIL_ACCOUNT_ID: '384e8a94acf428ce447e7e73122d91d1',
            CLOUDFLARE_EMAIL_API_TOKEN: 'cfut_test_fixture_token',
            EMAIL_PROVIDER: 'cloudflare-api',
            SMTP_PORT: 'ignored',
          },
          { preserveEmptyStrings: true },
        ),
      ),
    );
    expect(withCredentials.kind).toBe('cloudflare-api');
    expect(withCredentials.provider).toEqual({ configured: true, label: 'Cloudflare Email Service API' });
    const withoutToken = yield* emailTransport.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(
          { CLOUDFLARE_EMAIL_ACCOUNT_ID: '384e8a94acf428ce447e7e73122d91d1', EMAIL_PROVIDER: 'cloudflare-api' },
          { preserveEmptyStrings: true },
        ),
      ),
    );
    expect(withoutToken.provider).toEqual({ configured: false, label: null });
  }),
);

it.effect('the native transport has a test sink only when EMAIL_TEST_SMTP_HOST and PORT configure one', () =>
  Effect.gen(function* explicitTestSink() {
    for (const provider of ['smtp', 'cloudflare-api']) {
      const withoutSink = yield* emailTransport.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ EMAIL_PROVIDER: provider, SMTP_HOST: 'mail.firma.cz' }),
        ),
      );
      expect(Option.isNone(withoutSink.testSinkLayer)).toBe(true);
      expect(Option.isNone(recipientDelivery(withoutSink, 'a@firma.cz', 'x@akros-e2e.test'))).toBe(true);
      expect(Option.isNone(recipientDelivery(withoutSink, 'a@firma.cz', 'zakaznik@example.com'))).toBe(true);
      expect(Option.isSome(recipientDelivery(withoutSink, 'a@firma.cz', 'martin.testa@firma.cz'))).toBe(true);
      const withSink = yield* emailTransport.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            EMAIL_PROVIDER: provider,
            EMAIL_TEST_SMTP_HOST: '127.0.0.1',
            EMAIL_TEST_SMTP_PORT: '1026',
            SMTP_HOST: 'mail.firma.cz',
          }),
        ),
      );
      expect(Option.isSome(withSink.testSinkLayer)).toBe(true);
    }
  }),
);

it.effect('bez platného souhlasu se ani nenačte heslo AKROS', () =>
  Effect.gen(function* noApproval() {
    const source = ConfigProvider.fromUnknown({ AKROS_SMTP_APPROVED_AT: '2027-01-03T22:59:59.999Z' });
    const reads: string[] = [];
    const provider = ConfigProvider.make((path) => {
      reads.push(path.join('.'));
      return source.load(path);
    });
    expect(yield* akrosSmtpLayer(provider, processStart)).toBeUndefined();
    expect(reads).not.toContain('AKROS_SMTP_PASSWORD');
    expect((yield* nodeEmailTransport(configured, processStart + 1)).storefrontLayer).toBeUndefined();
    for (const approval of ['', '2027-01-04', '2027-01-03T23:00:00.001Z', '2027-02-31T23:00:00.000Z']) {
      expect(approvedAkrosSmtp(approval, processStart)).toBe(false);
    }
    expect(approvedAkrosSmtp(approved, processStart - 1)).toBe(false);
    expect(approvedAkrosSmtp(approved, processStart)).toBe(true);
  }),
);

it.layer(Digest.layerWebCrypto)((suite) => {
  suite.effect('SMTP AKROS vyžaduje samostatné heslo a zachovává oddělené směrování testů a jiných firem', () =>
    Effect.gen(function* akrosRoute() {
      const source = ConfigProvider.fromUnknown({
        AKROS_SMTP_APPROVED_AT: approved,
        CLOUDFLARE_EMAIL_ACCOUNT_ID: '384e8a94acf428ce447e7e73122d91d1',
        CLOUDFLARE_EMAIL_API_TOKEN: 'cfut_test_fixture_token',
        EMAIL_PROVIDER: 'cloudflare-api',
      });
      const transport = yield* nodeEmailTransport(source, processStart);
      expect(transport.kind).toBe('cloudflare-api');
      expect(transport.storefrontLayer).toBeDefined();
      expect((yield* nodeEmailTransport(source, processStart - 1)).storefrontLayer).toBeUndefined();
      const company = { legalEntityId: 'akros', tenantId: 'a' };
      const order = { ...company, source: 'akros-order' } as const;
      for (const other of [undefined, { ...company, tenantId: 'b' }, { ...company, legalEntityId: 'shop' }]) {
        expect(deliveryRoute(other, order)).toBe('platform');
      }
      expect(deliveryRoute(company, { ...company, source: 'person-invitation' })).toBe('platform');
      const route = deliveryRoute(company, order);
      expect(route).toBe('storefront');
      expect(Option.isNone(recipientDelivery(transport, 'a@firma.cz', 'test@example.com', route))).toBe(true);
      const layer = Option.getOrThrow(recipientDelivery(transport, 'a@firma.cz', 'b@firma.cz', route));
      const service = Context.get(yield* Layer.build(layer), EmailDeliveryService);
      const failure = yield* service
        .send({ subject: 'Test', text: Redacted.make('Test'), to: 'b@firma.cz' })
        .pipe(Effect.flip);
      expect(failure).toBeInstanceOf(EmailDeliveryUnavailable);
      expect(failure).toMatchObject({ reason: 'configuration' });
    }),
  );
});
