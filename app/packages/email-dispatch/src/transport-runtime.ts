import { Config, Effect, Match, Option, Schema } from 'effect';
import type { Layer } from 'effect';
import type { Digest } from 'effect/crypto';

import type { EmailProviderView } from './dispatcher/contract.ts';
import { recipientKind } from './dispatcher/recipients.ts';
import type { EmailDeliveryService } from '@app/email-delivery/server';

const orderEmailStorefrontUrl = Schema.Trim.check(Schema.isPattern(/^https?:\/\/[^\s]+$/u));
/** A legal entity id as the platform writes it: a lowercase UUID. */
const legalEntityId = Schema.Trim.check(Schema.isPattern(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u));

/** Finite deployment settings shared by the dispatcher and its request adapters. */
export const EmailEnvironmentSchema = Schema.Struct({
  AKROS_CUSTOMER_ORDER_EMAIL_FROM: Schema.optional(Schema.String),
  AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL: Schema.optional(orderEmailStorefrontUrl),
  AKROS_EMAIL_FROM: Schema.optional(Schema.String),
  AKROS_INQUIRY_EMAIL_TO: Schema.optional(Schema.String),
  AKROS_STOREFRONT_PUBLIC_URL: Schema.optional(Schema.String),
  /** Hidden copy of the AKROS withdrawal confirmation; unset or blank sends only the customer receipt. */
  AKROS_WITHDRAWAL_COPY_TO: Schema.optional(Schema.String),
  EMAIL_PROVIDER: Schema.optional(Schema.String),
  EMAIL_TEST_SMTP_HOST: Schema.optional(Schema.String),
  EMAIL_TEST_SMTP_PORT: Schema.optional(Schema.String),
  OBCHODNI_FIRMA_EMAIL_FROM: Schema.optional(Schema.String),
  /** The company the AKROS storefront sells for; with AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL its orders get e-mails. */
  ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: Schema.optional(legalEntityId),
  ONTOS_EMAIL_DISPATCH_SECRET: Schema.String.pipe(Schema.RedactedFromValue, Schema.optional),
  ONTOS_EMAIL_FROM: Schema.optional(Schema.String),
  ONTOS_PUBLIC_URL: Schema.optional(Schema.String),
  SIAMPARK_AGENDA_EMAIL_FROM: Schema.optional(Schema.String),
  SIAMPARK_EMAIL_FROM: Schema.optional(Schema.String),
  SMTP_FROM: Schema.optional(Schema.String),
});
export type EmailEnvironment = typeof EmailEnvironmentSchema.Type;
export type EmailEnvironmentInput = typeof EmailEnvironmentSchema.Encoded;

const optionalString = (name: string) => Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined));

export const emailSettings = Config.all({
  AKROS_CUSTOMER_ORDER_EMAIL_FROM: optionalString('AKROS_CUSTOMER_ORDER_EMAIL_FROM'),
  AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL: Config.schema(
    orderEmailStorefrontUrl,
    'AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL',
  ).pipe(Config.option, Config.map(Option.getOrUndefined)),
  AKROS_EMAIL_FROM: optionalString('AKROS_EMAIL_FROM'),
  AKROS_INQUIRY_EMAIL_TO: optionalString('AKROS_INQUIRY_EMAIL_TO'),
  AKROS_STOREFRONT_PUBLIC_URL: optionalString('AKROS_STOREFRONT_PUBLIC_URL'),
  AKROS_WITHDRAWAL_COPY_TO: optionalString('AKROS_WITHDRAWAL_COPY_TO'),
  EMAIL_PROVIDER: optionalString('EMAIL_PROVIDER'),
  EMAIL_TEST_SMTP_HOST: optionalString('EMAIL_TEST_SMTP_HOST'),
  EMAIL_TEST_SMTP_PORT: optionalString('EMAIL_TEST_SMTP_PORT'),
  OBCHODNI_FIRMA_EMAIL_FROM: optionalString('OBCHODNI_FIRMA_EMAIL_FROM'),
  ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: Config.schema(legalEntityId, 'ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID').pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  ONTOS_EMAIL_DISPATCH_SECRET: Config.Redacted('ONTOS_EMAIL_DISPATCH_SECRET').pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  ONTOS_EMAIL_FROM: optionalString('ONTOS_EMAIL_FROM'),
  ONTOS_PUBLIC_URL: optionalString('ONTOS_PUBLIC_URL'),
  SIAMPARK_AGENDA_EMAIL_FROM: optionalString('SIAMPARK_AGENDA_EMAIL_FROM'),
  SIAMPARK_EMAIL_FROM: optionalString('SIAMPARK_EMAIL_FROM'),
  SMTP_FROM: optionalString('SMTP_FROM'),
});

export const DeliveryRouteSchema = Schema.Literals(['platform', 'storefront']);
export type DeliveryRoute = typeof DeliveryRouteSchema.Type;
export type EmailDeliveryLayer = Layer.Layer<EmailDeliveryService, never, Digest.Digest>;

/** A Layer per configured submission; its resources belong to the dispatching request. */
export interface EmailTransportRuntime {
  readonly kind: 'cloudflare' | 'cloudflare-api' | 'resend' | 'smtp';
  readonly provider: EmailProviderView;
  /** The deployment's real provider. Only `recipientDelivery` chooses it. */
  readonly providerLayer: (from: string) => EmailDeliveryLayer;
  /** A separate implementation of the same service for a company storefront; not a second destination. */
  readonly storefrontLayer?: (from: string) => EmailDeliveryLayer;
  /** The environment's explicitly configured test sink (`EMAIL_TEST_SMTP_HOST`/`PORT`); none on a Worker. */
  readonly testSinkLayer: Option.Option<(from: string) => EmailDeliveryLayer>;
}

/**
 * The one routing rule for every outgoing e-mail (dispatcher and Portal Auth alike): a real address goes to the provider,
 * an address on a reserved test domain goes to the configured test sink and never to the provider, and anything else is
 * not sent. `None` means skip, recorded as `undeliverable_recipient`.
 */
export const recipientDelivery = (
  transport: EmailTransportRuntime,
  from: string,
  recipient: string,
  route: DeliveryRoute = 'platform',
): Option.Option<EmailDeliveryLayer> =>
  Match.value(recipientKind(recipient)).pipe(
    Match.when('real', () => {
      const layer =
        route === 'storefront' && transport.storefrontLayer !== undefined
          ? transport.storefrontLayer
          : transport.providerLayer;
      return Option.some(layer(from));
    }),
    Match.when('test', () => transport.testSinkLayer.pipe(Option.map((sink) => sink(from)))),
    Match.when('invalid', () => Option.none()),
    Match.exhaustive,
  );

export const configuredProvider = Config.String('EMAIL_PROVIDER').pipe(
  Config.withDefault('smtp'),
  Config.map((value) => value.trim().toLowerCase()),
  Config.mapEffect((value) =>
    Schema.decodeUnknownEffect(Schema.Literals(['smtp', 'cloudflare', 'cloudflare-api', 'resend', 'none']))(value).pipe(
      Effect.mapError((issue) => new Config.ConfigError(issue)),
    ),
  ),
);
