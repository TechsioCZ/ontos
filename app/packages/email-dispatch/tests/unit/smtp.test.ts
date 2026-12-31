import { NodeSocketServer } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Exit, Layer, Option, Redacted, Result, Schema, Scope } from 'effect';
import { Digest } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { submitEmail } from '../../src/dispatcher/dispatch.ts';
import { NetAddress } from 'effect/net';
import { Socket } from 'effect/socket';
import { describe, expect, it } from 'effect-rstest';
import { formatAddressHeader, SmtpEmailDeliveryLive, smtpConfigurationFromEnvironment } from '../../src/smtp.ts';
import type { SmtpConfiguration } from '../../src/smtp.ts';
import { emailTransport } from '../../src/transport.node.ts';
import { recipientDelivery } from '../../src/transport-runtime.ts';
import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryRejected,
  EmailDeliveryService,
  EmailDeliveryUnavailable,
} from '@app/email-delivery/server';

const smtpModes = [
  'accept',
  'drop-quit',
  'reject-rcpt',
  'tempfail-rcpt',
  'drop-before-data',
  'drop-after-data',
  'stall-after-data',
  'tempfail-data',
  'reject-data',
] as const;
type Mode = (typeof smtpModes)[number];
interface FakeSmtp {
  readonly close: Effect.Effect<void>;
  readonly messages: string[];
  readonly port: number;
}
const recipientReply = (mode: Mode): string => {
  if (mode === 'reject-rcpt') {
    return '550 5.1.1 no such user\r\n';
  }
  if (mode === 'tempfail-rcpt') {
    return '451 4.3.0 try later\r\n';
  }
  return '250 OK\r\n';
};

const dataReply = (mode: Mode): string => {
  if (mode === 'tempfail-data') {
    return '451 4.3.0 try later\r\n';
  }
  if (mode === 'reject-data') {
    return '550 5.7.1 rejected\r\n';
  }
  return '250 2.0.0 queued\r\n';
};

/** A close code above 1000 destroys the connection without a reply, as a dropped peer would. */
const dropConnection = new Socket.CloseEvent(1006);

const serveSmtpConnection = (socket: Socket.Socket, mode: Mode, messages: string[]) =>
  Effect.gen(function* smtpConversation() {
    const pull = yield* Socket.readerString(socket, 'utf-8');
    const { write } = yield* socket.writer;
    yield* write('220 fake.smtp ESMTP\r\n');
    const conversation = { buffer: '', inData: false };
    while (true) {
      conversation.buffer += (yield* pull).join('');
      for (;;) {
        const terminator = conversation.inData ? '\r\n.\r\n' : '\r\n';
        const end = conversation.buffer.indexOf(terminator);
        if (end === -1) {
          break;
        }
        const unit = conversation.buffer.slice(0, end);
        conversation.buffer = conversation.buffer.slice(end + terminator.length);
        if (conversation.inData) {
          messages.push(unit);
          conversation.inData = false;
          if (mode === 'drop-after-data') {
            return yield* write(dropConnection);
          }
          if (mode === 'stall-after-data') {
            return yield* Effect.never;
          }
          yield* write(dataReply(mode));
        } else if (unit.startsWith('EHLO')) {
          yield* write('250-fake.smtp\r\n250 8BITMIME\r\n');
        } else if (unit.startsWith('MAIL FROM')) {
          yield* write('250 OK\r\n');
        } else if (unit.startsWith('RCPT TO')) {
          if (mode === 'drop-before-data') {
            return yield* write(dropConnection);
          }
          yield* write(recipientReply(mode));
        } else if (unit === 'DATA') {
          conversation.inData = true;
          yield* write('354 go ahead\r\n');
        } else if (unit === 'QUIT') {
          return yield* write(mode === 'drop-quit' ? dropConnection : '221 bye\r\n');
        } else {
          yield* write('502 unsupported\r\n');
        }
      }
    }
  }).pipe(
    Effect.scoped,
    // The disconnect cases deliberately close a socket before its peer finishes.
    Effect.ignore,
  );

const startFakeSmtp = (mode: Mode = 'accept') =>
  Effect.gen(function* fakeSmtpServer() {
    const messages: string[] = [];
    // The tests close the listener and its connections early to prove refused and dropped connections.
    const serverScope = yield* Scope.make();
    const close = Scope.close(serverScope, Exit.void);
    yield* Effect.addFinalizer(() => close);
    const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Scope.provide(serverScope));
    const { address } = server;
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die('The SMTP fixture must bind an IP socket');
    }
    yield* server.run((socket) => serveSmtpConnection(socket, mode, messages)).pipe(Effect.forkIn(serverScope));
    const fake: FakeSmtp = { close, messages, port: address.port };
    return fake;
  });

class SmtpFixture extends Context.Service<SmtpFixture, FakeSmtp>()(
  '@app/email-dispatch/tests/unit/smtp.test/SmtpFixture',
) {}
const smtpTestLayer = (mode: Mode, from = 'finance@najempark.demo', timeoutMs = 10_000) =>
  startFakeSmtp(mode).pipe(
    Effect.map((server) =>
      Layer.merge(
        Layer.succeed(SmtpFixture, server),
        SmtpEmailDeliveryLive({ from, host: '127.0.0.1', port: server.port, timeoutMs }).pipe(
          Layer.provideMerge(Digest.layerWebCrypto),
        ),
      ),
    ),
    Layer.unwrap,
  );

const message = {
  html: Redacted.make('<p>Dobrý den</p>'),
  idempotencyKey: 'rent-reminder:r1',
  subject: 'Upomínka – faktura FV-2026-0007',
  text: Redacted.make('Dobrý den'),
  to: 'fakturace@odberatel.example',
};
const sendWithConfiguration = Effect.fn('SmtpTest.sendWithConfiguration')(function* configuredSend(
  config: SmtpConfiguration,
) {
  const context = yield* Layer.build(SmtpEmailDeliveryLive(config));
  return yield* Context.get(context, EmailDeliveryService).send(message);
}, Effect.scoped);

describe('SMTP email delivery adapter', () => {
  it.layer(smtpTestLayer('accept', 'Nájempark – finanční oddělení <finance@najempark.demo>'), {
    excludeTestServices: true,
  })((test) => {
    test.effect('accepts a message', () =>
      Effect.gen(function* acceptedMessage() {
        const server = yield* SmtpFixture;
        const transport = yield* EmailDeliveryService;
        const receipt = yield* transport.send(message);
        expect(receipt.accepted).toBe(true);
        expect(receipt.id.endsWith('@najempark.demo')).toBe(true);
        expect(server.messages.length).toBe(1);
        expect(server.messages[0]).toContain(`Subject: =?UTF-8?B?${Buffer.from(message.subject).toString('base64')}?=`);
        expect(server.messages[0]).toContain(
          `From: =?UTF-8?B?${Buffer.from('Nájempark – finanční oddělení').toString('base64')}?= <finance@najempark.demo>`,
        );
        expect(server.messages[0]).toContain('Content-Type: text/html; charset=utf-8');
      }),
    );
    test.effect('accepts a hidden copy as an additional envelope recipient without exposing a Bcc header', () =>
      Effect.gen(function* hiddenCopy() {
        const server = yield* SmtpFixture;
        const before = server.messages.length;
        const transport = yield* EmailDeliveryService;
        const receipt = yield* transport.send({ ...message, bcc: 'copy@example.test' });
        expect(receipt.accepted).toBe(true);
        expect(server.messages).toHaveLength(before + 1);
        const accepted = server.messages.at(-1) ?? '';
        expect(accepted).not.toContain('copy@example.test');
        expect(accepted).not.toContain('\r\nBcc:');
      }),
    );
  });

  it.layer(smtpTestLayer('reject-rcpt'), { excludeTestServices: true })((test) => {
    test.effect('rejected recipient is permanent', () =>
      Effect.gen(function* rejectedRecipient() {
        const transport = yield* EmailDeliveryService;
        const error = yield* Effect.flip(transport.send(message));
        expect(Schema.is(EmailDeliveryRejected)(error)).toBe(true);
      }),
    );
  });

  it.layer(smtpTestLayer('tempfail-rcpt'), { excludeTestServices: true })((test) => {
    test.effect('temporary SMTP failure before DATA is safe to retry', () =>
      Effect.gen(function* temporaryFailure() {
        const server = yield* SmtpFixture;
        const transport = yield* EmailDeliveryService;
        const error = yield* Effect.flip(transport.send(message));
        expect(Schema.is(EmailDeliveryUnavailable)(error)).toBe(true);
        if (!Schema.is(EmailDeliveryUnavailable)(error)) {
          expect.unreachable('A temporary rejection before DATA must be retryable');
        }
        expect(error.status).toBe(451);
        expect(server.messages.length).toBe(0);
      }),
    );
  });

  it.layer(smtpTestLayer('accept'), { excludeTestServices: true })((test) => {
    test.effect('connection refused is safe to retry', () =>
      Effect.gen(function* refusedConnection() {
        const server = yield* SmtpFixture;
        yield* server.close;
        const transport = yield* EmailDeliveryService;
        const error = yield* Effect.flip(transport.send(message));
        expect(Schema.is(EmailDeliveryUnavailable)(error)).toBe(true);
        if (!Schema.is(EmailDeliveryUnavailable)(error)) {
          expect.unreachable('A refused connection must remain retryable');
        }
        expect(error.reason).toBe('provider_unavailable');
      }),
    );
  });

  it.layer(smtpTestLayer('drop-after-data'), { excludeTestServices: true })((test) => {
    test.effect('broken connection after DATA is indeterminate', () =>
      Effect.gen(function* interruptedAcceptance() {
        const server = yield* SmtpFixture;
        const transport = yield* EmailDeliveryService;
        const error = yield* Effect.flip(transport.send(message));
        expect(Schema.is(EmailDeliveryAcceptanceIndeterminate)(error)).toBe(true);
        expect(server.messages.length).toBe(1);
      }),
    );
  });

  it.layer(smtpTestLayer('drop-before-data'), { excludeTestServices: true })((test) => {
    test.effect('broken connection before DATA is safe to retry without submitting', () =>
      Effect.gen(function* droppedBeforeData() {
        const server = yield* SmtpFixture;
        const error = yield* Effect.flip((yield* EmailDeliveryService).send(message));
        expect(Schema.is(EmailDeliveryUnavailable)(error)).toBe(true);
        expect(server.messages).toHaveLength(0);
      }),
    );
  });

  it.layer(smtpTestLayer('drop-quit'), { excludeTestServices: true })((test) => {
    test.effect('DATA 250 remains accepted when the server drops QUIT without a 221', () =>
      Effect.gen(function* acceptedBeforeQuit() {
        const server = yield* SmtpFixture;
        const receipt = yield* (yield* EmailDeliveryService).send(message);
        yield* server.close;
        expect(receipt.accepted).toBe(true);
        expect(server.messages).toHaveLength(1);
      }),
    );
  });

  it.layer(smtpTestLayer('stall-after-data', 'finance@najempark.demo', 100), { excludeTestServices: true })((test) => {
    test.effect('lost DATA acknowledgement times out indeterminate without a second submission', () =>
      Effect.gen(function* uncertainAcceptance() {
        const server = yield* SmtpFixture;
        const error = yield* Effect.flip((yield* EmailDeliveryService).send(message));
        if (!Schema.is(EmailDeliveryAcceptanceIndeterminate)(error)) {
          expect.unreachable('A lost DATA acknowledgement must remain indeterminate');
        }
        expect(error.reason).toBe('timeout');
        expect(server.messages).toHaveLength(1);
      }),
    );
  });

  for (const mode of ['tempfail-data', 'reject-data'] as const) {
    it.layer(smtpTestLayer(mode), { excludeTestServices: true })((test) => {
      test.effect(`${mode} preserves a definite negative DATA reply`, () =>
        Effect.gen(function* definiteNonAcceptance() {
          const server = yield* SmtpFixture;
          const error = yield* Effect.flip((yield* EmailDeliveryService).send(message));
          expect(Schema.is(mode === 'tempfail-data' ? EmailDeliveryUnavailable : EmailDeliveryRejected)(error)).toBe(
            true,
          );
          expect(server.messages).toHaveLength(1);
        }),
      );
    });
  }

  it.layer(smtpTestLayer('accept'), { excludeTestServices: true })((test) => {
    test.effect(
      'souběžné zásilky používají jednu službu, ale vlastní SMTP, Cloudflare a Resend bez přeposílání kopií',
      () =>
        Effect.gen(function* parallelDelivery() {
          const smtp = yield* SmtpFixture;
          const cloudflare = yield* emailTransport.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                CLOUDFLARE_EMAIL_ACCOUNT_ID: '384e8a94acf428ce447e7e73122d91d1',
                CLOUDFLARE_EMAIL_API_TOKEN: 'cfut_test_fixture_token',
                EMAIL_PROVIDER: 'cloudflare-api',
              }),
            ),
          );
          const resend = yield* emailTransport.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                EMAIL_PROVIDER: 'resend',
                RESEND_API_KEY: 're_fixture',
                RESEND_FROM_EMAIL: 'resend@firma.cz',
              }),
            ),
          );
          const transport = {
            ...cloudflare,
            storefrontLayer: () => SmtpEmailDeliveryLive({ from: 'shop@firma.cz', host: '127.0.0.1', port: smtp.port }),
          };
          const requests: Request[] = [];
          const gateway: typeof globalThis.fetch = (input, init) => {
            const request = new Request(input, init);
            requests.push(request);
            return Promise.resolve(
              Response.json(
                new URL(request.url).hostname === 'api.cloudflare.com'
                  ? {
                      result: { delivered: [], message_id: 'cf', permanent_bounces: [], queued: ['cloud@firma.cz'] },
                      success: true,
                    }
                  : { id: 'resend' },
              ),
            );
          };
          const shop = { legalEntityId: 'store', tenantId: 'company' };
          const order = {
            ...shop,
            dedupeKey: 'akros-order:1:ORDER_CREATED',
            event: 'ORDER_CREATED',
            eventAt: '2027-01-05T00:00:00.000Z',
            eventLabel: 'Objednávka',
            from: 'platform@firma.cz',
            html: '<p>Objednávka</p>',
            recipient: 'order@firma.cz',
            source: 'akros-order',
            subject: 'Objednávka',
            subjectId: '1',
            subjectNumber: '1',
            text: 'Objednávka',
          } as const;
          const [store, platform, other] = yield* Effect.all(
            [
              submitEmail(order, transport, shop),
              submitEmail({ ...order, legalEntityId: 'different', recipient: 'cloud@firma.cz' }, transport, shop),
              submitEmail({ ...order, recipient: 'resend@odberatel.cz', tenantId: 'different' }, resend, shop),
            ],
            { concurrency: 3 },
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, gateway));
          expect(store.status).toBe('SENT');
          expect(platform).toEqual({ messageId: 'cf', status: 'SENT' });
          expect(other).toEqual({ messageId: 'resend', status: 'SENT' });
          expect(smtp.messages).toHaveLength(1);
          expect(smtp.messages[0]).toContain('From: shop@firma.cz');
          expect(smtp.messages[0]).toContain('To: order@firma.cz');
          expect(requests).toHaveLength(2);
          for (const request of requests) {
            const body = yield* Effect.promise(() => request.json());
            expect(body).toMatchObject(
              new URL(request.url).hostname === 'api.cloudflare.com'
                ? { from: 'platform@firma.cz', to: 'cloud@firma.cz' }
                : { from: 'resend@firma.cz', to: ['resend@odberatel.cz'] },
            );
          }
        }),
    );
  });

  it.layer(smtpTestLayer('accept'), { excludeTestServices: true })((test) => {
    test.effect('the selected test capture never inherits production TLS or credentials', () =>
      Effect.gen(function* isolatedCapture() {
        const server = yield* SmtpFixture;
        const transport = yield* emailTransport.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              EMAIL_TEST_SMTP_HOST: '127.0.0.1',
              EMAIL_TEST_SMTP_PORT: `${server.port}`,
              SMTP_HOST: '127.0.0.1',
              SMTP_PASSWORD: ['private', 'production', 'password'].join('-'),
              SMTP_PORT: `${server.port}`,
              SMTP_SECURE: 'true',
              SMTP_USER: 'production-user',
            }),
          ),
        );
        const delivery = recipientDelivery(transport, 'a@b.cz', 'qa@akros-e2e.test');
        expect(Option.isSome(delivery)).toBe(true);
        const context = yield* delivery.pipe(Option.getOrThrow, Layer.build);
        expect(server.messages).toHaveLength(0);
        const receipt = yield* Context.get(context, EmailDeliveryService).send({
          ...message,
          to: 'qa@akros-e2e.test',
        });
        expect(receipt.accepted).toBe(true);
        expect(server.messages).toHaveLength(1);
        expect(server.messages[0]).not.toContain('private-production-password');
      }),
    );
  });

  it.layer(smtpTestLayer('accept'), { excludeTestServices: true })((test) => {
    test.effect.each([0, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
      'rejects a direct invalid timeout before submitting: %j',
      (timeoutMs) =>
        Effect.gen(function* invalidDirectTimeout() {
          const server = yield* SmtpFixture;
          const error = yield* Effect.flip(
            sendWithConfiguration({ from: 'a@b.cz', host: '127.0.0.1', port: server.port, timeoutMs }),
          );
          if (!Schema.is(EmailDeliveryUnavailable)(error)) {
            expect.unreachable('Expected invalid configuration before connection');
          }
          expect(error.reason).toBe('configuration');
          expect(server.messages).toHaveLength(0);
        }),
    );

    test.effect('rejects blank endpoints, plaintext credentials and injected sender headers before submitting', () =>
      Effect.gen(function* invalidDirectEndpoint() {
        const server = yield* SmtpFixture;
        const invalid: readonly Partial<SmtpConfiguration>[] = [
          { host: '' },
          { host: '   ' },
          { from: '' },
          { from: '   ' },
          { from: 'bad\r\nBcc: victim@b.cz <a@b.cz>' },
          { from: 'bad\0name <a@b.cz>' },
          { password: Redacted.make('private'), user: 'user' },
          { port: 0 },
          { port: 65_536 },
          { port: 1.5 },
        ];
        for (const settings of invalid) {
          const error = yield* Effect.flip(
            sendWithConfiguration({ from: 'a@b.cz', host: '127.0.0.1', port: server.port, ...settings }),
          );
          if (!Schema.is(EmailDeliveryUnavailable)(error)) {
            expect.unreachable('Expected unsafe configuration before connection');
          }
          expect(error.reason).toBe('configuration');
          expect(server.messages).toHaveLength(0);
        }
      }),
    );
  });

  it.effect('reads SMTP configuration defaults from the environment', () =>
    Effect.gen(function* defaultConfiguration() {
      const config = yield* smtpConfigurationFromEnvironment({});
      expect(config.host).toBe('127.0.0.1');
      expect(config.port).toBe(1025);
      expect(config.secure).toBe(false);
      expect(config.timeoutMs).toBe(10_000);
      expect(config.user).toBeUndefined();
    }),
  );

  it.layer(
    SmtpEmailDeliveryLive({
      from: 'OntOS <oznameni@ontos.demo>',
      host: '127.0.0.1',
      port: 1025,
      timeoutMs: Number.NaN,
    }).pipe(Layer.provide(Digest.layerWebCrypto)),
    { excludeTestServices: true },
  )((test) => {
    test.effect('invalid timeout is a configuration error, not an indeterminate send', () =>
      Effect.gen(function* invalidTimeout() {
        const configuration = yield* Effect.result(smtpConfigurationFromEnvironment({ SMTP_TIMEOUT_MS: 'abc' }));
        // Invalid configuration fails before the transport is constructed, so it cannot become ambiguous acceptance.
        expect(Result.isFailure(configuration)).toBe(true);
        const transport = yield* EmailDeliveryService;
        const error = yield* Effect.flip(transport.send(message));
        expect(Schema.is(EmailDeliveryUnavailable)(error)).toBe(true);
        if (!Schema.is(EmailDeliveryUnavailable)(error)) {
          expect.unreachable('Invalid transport configuration must remain unavailable');
        }
        expect(error.reason).toBe('configuration');
      }),
    );
  });

  it('formats address headers with RFC 2047 encoded display names', () => {
    expect(formatAddressHeader('AKROS e-shop <eshop@akros.demo>')).toBe('AKROS e-shop <eshop@akros.demo>');
    const encodedName = formatAddressHeader('Nájempark – finanční oddělení <finance@najempark.demo>');
    expect(encodedName.startsWith('=?UTF-8?B?')).toBe(true);
    expect(encodedName.endsWith(' <finance@najempark.demo>')).toBe(true);
    expect(formatAddressHeader('a@b.cz')).toBe('a@b.cz');
  });
});
