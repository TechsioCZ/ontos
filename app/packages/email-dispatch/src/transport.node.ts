import { performance } from 'node:perf_hooks';
import { isCloudflareEmailApiConfigured, makeCloudflareEmailDelivery } from '@app/email-delivery/cloudflare';
import { Config, ConfigProvider, Context, Effect, Option } from 'effect';

import { akrosSmtpLayer } from './akros-smtp.node.ts';
import { testCaptureConfiguration } from './dispatcher/recipients.ts';
import { SmtpEmailDeliveryLive, smtpConfiguration, smtpTimeout } from './smtp.ts';
import { httpDeliveryLayer, resendTransport } from './http-transport.ts';
import { configuredProvider, emailSettings } from './transport-runtime.ts';
import type { EmailEnvironment, EmailTransportRuntime } from './transport-runtime.ts';

/** The plain account id and the existing secret-backed API token, read from the Node deployment environment. */
const cloudflareEmailApiConfiguration = Config.all({
  accountId: Config.String('CLOUDFLARE_EMAIL_ACCOUNT_ID').pipe(Config.option, Config.map(Option.getOrUndefined)),
  apiToken: Config.Redacted('CLOUDFLARE_EMAIL_API_TOKEN').pipe(Config.option, Config.map(Option.getOrUndefined)),
});

// Keep an explicitly supplied request provider. The native environment fallback must not erase explicit blank values.
const deployment = Effect.context().pipe(
  Effect.map(
    (context) =>
      Context.getOrUndefined(context, ConfigProvider.ConfigProvider) ??
      ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
  ),
);

export const emailEnvironment: Effect.Effect<EmailEnvironment, Effect.Error<typeof emailSettings>> = deployment.pipe(
  Effect.flatMap((provider) => emailSettings.parse(provider)),
);

const platformTransport = Effect.fn('EmailTransport.platform')(function* platformEmailTransport(
  configuration: ConfigProvider.ConfigProvider,
): Effect.fn.Return<EmailTransportRuntime, Config.ConfigError> {
  const [provider, testCapture] = yield* Effect.all(
    [
      configuredProvider.parse(configuration),
      testCaptureConfiguration.pipe(Effect.provideContext(Context.make(ConfigProvider.ConfigProvider, configuration))),
    ],
    { concurrency: 1 },
  );
  const timeoutMs = yield* smtpTimeout.parse(configuration);
  const testSinkLayer = testCapture.pipe(
    Option.map(
      (sink) => (from: string) =>
        SmtpEmailDeliveryLive({
          from,
          host: sink.host,
          port: sink.port,
          secure: false,
          timeoutMs,
        }),
    ),
  );
  if (provider === 'resend') {
    return yield* resendTransport(configuration, testSinkLayer);
  }
  if (provider === 'cloudflare-api') {
    const cloudflareApi = yield* cloudflareEmailApiConfiguration.parse(configuration);
    const configured = isCloudflareEmailApiConfigured(cloudflareApi);
    return {
      kind: 'cloudflare-api',
      provider: configured
        ? { configured: true, label: 'Cloudflare Email Service API' }
        : { configured: false, label: null },
      providerLayer: (from: string) => httpDeliveryLayer(makeCloudflareEmailDelivery({ ...cloudflareApi, from })),
      testSinkLayer,
    };
  }
  const smtp = yield* smtpConfiguration.parse(configuration);
  const configured = provider !== 'none' && smtp.host.trim() !== '';
  return {
    kind: 'smtp',
    provider: configured
      ? { configured: true, label: `SMTP server ${smtp.host}:${smtp.port}${smtp.port === 1025 ? ' (Mailpit)' : ''}` }
      : { configured: false, label: null },
    providerLayer: (from: string) => SmtpEmailDeliveryLive({ ...smtp, from }),
    testSinkLayer,
  };
});

/** Bind each route separately. Merging Layers for the same tag would silently replace one implementation. */
export const nodeEmailTransport = Effect.fn('EmailTransport.node')(function* composeRoutes(
  configuration: ConfigProvider.ConfigProvider,
  processStartedAt: number,
): Effect.fn.Return<EmailTransportRuntime, Config.ConfigError> {
  const platform = yield* platformTransport(configuration);
  if (!platform.provider.configured) {
    return platform;
  }
  const storefrontLayer = yield* akrosSmtpLayer(configuration, processStartedAt);
  return storefrontLayer === undefined ? platform : { ...platform, storefrontLayer };
});

export const emailTransport = deployment.pipe(
  Effect.flatMap((configuration) => nodeEmailTransport(configuration, performance.timeOrigin)),
);
