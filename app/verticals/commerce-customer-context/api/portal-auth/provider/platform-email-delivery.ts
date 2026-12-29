import { EmailDeliveryService } from '@app/email-delivery/server';
import type { EmailDeliveryError, EmailDeliveryMessage, EmailDeliveryReceipt } from '@app/email-delivery/server';
import { emailEnvironment, emailTransport, recipientDelivery } from '@app/email-dispatch/transport';
import type { EmailDeliveryLayer } from '@app/email-dispatch/transport';
import { Config, ConfigProvider, Effect, Layer, Option, Schema, String as EffectString } from 'effect';

/** Portal mail goes out as the deployment's own sender: `ONTOS_EMAIL_FROM` on a Worker, the SMTP sender on Node. */
const portalSenderSettings = Config.all({
  sender: Config.schema(Schema.Trim, 'ONTOS_EMAIL_FROM').pipe(Config.option),
  smtpSender: Config.schema(Schema.Trim, 'SMTP_FROM').pipe(Config.option),
}).pipe(
  Config.map(({ sender, smtpSender }) =>
    sender.pipe(
      Option.filter(EffectString.isNonEmpty),
      Option.match({
        onNone: () => Option.getOrElse(smtpSender, () => 'OntOS <oznameni@ontos.demo>'),
        onSome: (address) => `OntOS Commerce <${address}>`,
      }),
    ),
  ),
);

/**
 * The platform's installed email transport: the Cloudflare Email Service `EMAIL` binding on a Worker and SMTP
 * (Mailpit locally) on Node. One submission per message; an unconfigured transport answers unavailable.
 * The composition root closes the submission over its platform Crypto.
 */
export type CommercePortalAuthPlatformEmailSubmit = (
  delivery: EmailDeliveryLayer,
  message: EmailDeliveryMessage,
) => Effect.Effect<EmailDeliveryReceipt, EmailDeliveryError>;

/**
 * The dispatcher's one recipient rule decides where each Portal Auth e-mail goes: a reserved test domain reaches only the
 * configured test sink, and with none (or for an invalid address) nothing is submitted. Such a message is recorded in
 * the log as `undeliverable_recipient` and answered without a provider id, as the dispatcher settles it SKIPPED.
 */
export const CommercePortalAuthPlatformEmailDeliveryLive = (submit: CommercePortalAuthPlatformEmailSubmit) =>
  Layer.effect(
    EmailDeliveryService,
    Effect.gen(function* platformEmailDelivery() {
      const environment = yield* emailEnvironment;
      const transport = yield* emailTransport;
      const from = yield* portalSenderSettings.parse(
        ConfigProvider.fromUnknown(environment, { preserveEmptyStrings: true }),
      );
      return {
        send: (message: EmailDeliveryMessage) =>
          Option.match(recipientDelivery(transport, from, message.to), {
            onNone: () =>
              Effect.logWarning('Portal Auth e-mail not sent').pipe(
                Effect.annotateLogs({ errorTag: 'undeliverable_recipient', status: 'SKIPPED' }),
                Effect.as<EmailDeliveryReceipt>({ accepted: true, id: 'skipped:undeliverable_recipient' }),
              ),
            onSome: (delivery) => submit(delivery, message),
          }),
      };
    }),
  );
