import { EmailDeliveryService } from '@app/email-delivery/server';
import { ConfigProvider, Effect, Layer, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommercePortalAuthPlatformEmailDeliveryLive } from '../../api/portal-auth/provider/platform-email-delivery.ts';

/** Sends one verification e-mail through the platform path and returns which recipients reached a submission. */
const sendVerification = (to: string, environment: Record<string, string>) =>
  Effect.gen(function* platformSend() {
    const submitted: string[] = [];
    yield* Effect.gen(function* send() {
      const delivery = yield* EmailDeliveryService;
      yield* delivery.send({ subject: 'Verify your OntOS Commerce email address', text: Redacted.make('link'), to });
    }).pipe(
      Effect.provideContext(
        yield* Layer.build(
          CommercePortalAuthPlatformEmailDeliveryLive((_delivery, message) =>
            Effect.sync(() => {
              submitted.push(message.to);
              return { accepted: true as const, id: 'accepted' };
            }),
          ).pipe(Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)))),
        ),
      ),
    );
    return submitted;
  });

const provider = { EMAIL_PROVIDER: 'cloudflare-api', SMTP_FROM: 'OntOS <noreply@firma.cz>' };
const sink = { ...provider, EMAIL_TEST_SMTP_HOST: '127.0.0.1', EMAIL_TEST_SMTP_PORT: '1026' };

it.effect('real customers get portal mail whatever their address contains', () =>
  Effect.gen(function* realCustomers() {
    for (const to of ['martin.testa@firma.cz', 'contest@firma.cz']) {
      expect(yield* sendVerification(to, sink)).toEqual([to]);
    }
  }),
);

it.effect('portal mail to a reserved test domain is not submitted without a test sink', () =>
  Effect.gen(function* skipped() {
    for (const to of ['zakaznik@example.com', 'x@akros-e2e.test', 'management@najempark.demo']) {
      expect(yield* sendVerification(to, provider)).toEqual([]);
    }
  }),
);

it.effect('portal mail to a reserved test domain goes to the configured test sink', () =>
  Effect.gen(function* toSink() {
    expect(yield* sendVerification('x@akros-e2e.test', sink)).toEqual(['x@akros-e2e.test']);
  }),
);
