import { readResendEmailDeliveryConfig, makeResendEmailDelivery } from '@app/email-delivery/resend';
import { EmailDeliveryService, EmailDeliveryUnavailable } from '@app/email-delivery/server';
import { Effect, Layer, Option } from 'effect';
import type { ConfigProvider } from 'effect';
import type { EmailDeliveryServiceContract } from '@app/email-delivery/server';
import type { HttpClient } from 'effect/http';
import { FetchHttpClient } from 'effect/http';
import type { EmailTransportRuntime } from './transport-runtime.ts';

export const httpDeliveryLayer = (service: Effect.Effect<EmailDeliveryServiceContract, never, HttpClient.HttpClient>) =>
  FetchHttpClient.layer.pipe(
    Layer.build,
    Effect.flatMap((context) => service.pipe(Effect.provideContext(context))),
    Layer.effect(EmailDeliveryService),
  );

/** Resend vyžaduje ověřeného odesílatele. Nikdy nepřebírá schránku ani heslo SMTP. */
export const resendTransport = Effect.fn('Resend.transport')(function* selectResend(
  configuration: ConfigProvider.ConfigProvider,
  testSinkLayer: EmailTransportRuntime['testSinkLayer'],
): Effect.fn.Return<EmailTransportRuntime> {
  const settings = yield* readResendEmailDeliveryConfig(configuration).pipe(Effect.option);
  if (Option.isNone(settings)) {
    return {
      kind: 'resend',
      provider: { configured: false, label: null },
      providerLayer: () =>
        Layer.succeed(EmailDeliveryService, {
          send: () => Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' })),
        }),
      testSinkLayer,
    };
  }
  return {
    kind: 'resend',
    provider: { configured: true, label: 'Resend' },
    providerLayer: () => httpDeliveryLayer(makeResendEmailDelivery(settings.value)),
    testSinkLayer,
  };
});
