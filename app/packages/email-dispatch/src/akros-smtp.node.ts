import { EmailDeliveryService, EmailDeliveryUnavailable } from '@app/email-delivery/server';
import { Config, DateTime, Effect, Layer, Option, Redacted } from 'effect';
import type { ConfigProvider } from 'effect';
import { SmtpEmailDeliveryLive } from './smtp.ts';
import type { EmailDeliveryLayer } from './transport-runtime.ts';

// 4. 1. 2027, půlnoc v Praze. Schválení je záznam už uděleného souhlasu, nikoli plánovač.
const earliestApproval = '2027-01-03T23:00:00.000Z';
const mailbox = 'akros@akros.cz';

export const approvedAkrosSmtp = (approval: string, processStartedAt: number): boolean => {
  if (approval.length !== earliestApproval.length) {
    return false;
  }
  const instant = DateTime.make(approval);
  return (
    Option.isSome(instant) &&
    DateTime.formatIso(instant.value) === approval &&
    approval >= earliestApproval &&
    DateTime.toEpochMillis(instant.value) <= processStartedAt
  );
};

/** Po schválení nesmí chybějící heslo přesměrovat zásilku zpátky na Cloudflare ani zastavit poštu ostatních firem. */
export const akrosSmtpLayer = Effect.fn('AkrosSmtp.layer')(function* readAkrosSmtp(
  configuration: ConfigProvider.ConfigProvider,
  processStartedAt: number,
): Effect.fn.Return<(() => EmailDeliveryLayer) | undefined, Config.ConfigError> {
  const approval = yield* Config.String('AKROS_SMTP_APPROVED_AT').pipe(Config.withDefault('')).parse(configuration);
  if (!approvedAkrosSmtp(approval, processStartedAt)) {
    return undefined;
  }
  const password = yield* Config.Redacted('AKROS_SMTP_PASSWORD').pipe(Config.option).parse(configuration);
  if (Option.isNone(password) || Redacted.value(password.value).trim() === '') {
    return () =>
      Layer.succeed(EmailDeliveryService, {
        send: () => Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' })),
      });
  }
  return () =>
    SmtpEmailDeliveryLive({
      from: `AKROS <${mailbox}>`,
      host: 'mail.web-revolution.cz',
      password: password.value,
      port: 465,
      secure: true,
      user: mailbox,
    });
});
