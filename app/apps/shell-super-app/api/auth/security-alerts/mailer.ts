import { Config, Context, Option, Redacted, Schema } from 'effect';
import type { Effect } from 'effect';

import type { SecurityAlertNotSent } from './not-sent-error.ts';

export interface SecurityAlertMessage {
  readonly subject: string;
  readonly text: string;
}

export type SecurityAlertRecipient =
  | { readonly address: Redacted.Redacted; readonly kind: 'configured' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'missing' };

/** Sends to the one configured recipient. The message cannot name another, so no caller can either. */
export class SecurityAlertMailer extends Context.Service<
  SecurityAlertMailer,
  {
    /** Without a configured recipient alerts are recorded and nothing is sent. */
    readonly recipient: SecurityAlertRecipient['kind'];
    readonly send: (deliveryId: string, message: SecurityAlertMessage) => Effect.Effect<void, SecurityAlertNotSent>;
  }
>()('@app/shell-super-app/api/auth/security-alerts/mailer/SecurityAlertMailer') {}

/** Exactly one plain address. A list or a display name is refused; the value never reaches an error or a log. */
const isOneAddress = Schema.is(Schema.String.check(Schema.isPattern(/^[^\s@<>()[\],:;"]+@[^\s@<>()[\],:;"]+$/u)));

export const securityAlertRecipient = Config.option(Config.Redacted('ONTOS_SECURITY_ALERT_RECIPIENT')).pipe(
  Config.map((configured): SecurityAlertRecipient => {
    const address = Option.match(configured, { onNone: () => '', onSome: (value) => Redacted.value(value).trim() });
    if (address === '') {
      return { kind: 'missing' };
    }
    return isOneAddress(address) ? { address: Redacted.make(address), kind: 'configured' } : { kind: 'invalid' };
  }),
);
