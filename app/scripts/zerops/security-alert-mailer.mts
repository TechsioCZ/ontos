import { directEmailTo } from '@app/email-dispatch/direct-email';
import { Effect, Layer } from 'effect';

import {
  SecurityAlertMailer,
  securityAlertRecipient,
} from '../../apps/shell-super-app/api/auth/security-alerts/mailer.ts';
import { SecurityAlertNotSent } from '../../apps/shell-super-app/api/auth/security-alerts/not-sent-error.ts';
import type { SecurityAlertMessage } from '../../apps/shell-super-app/api/auth/security-alerts/mailer.ts';

/** The deployment's own e-mail provider and sender, as for every other e-mail, bound to the one recipient. */
export const SecurityAlertMailerLive = Layer.effect(
  SecurityAlertMailer,
  Effect.gen(function* securityAlertMailer() {
    const recipient = yield* securityAlertRecipient;
    if (recipient.kind !== 'configured') {
      return { recipient: recipient.kind, send: () => Effect.void };
    }
    const send = yield* directEmailTo(recipient.address);
    return {
      recipient: recipient.kind,
      send: (deliveryId: string, message: SecurityAlertMessage) =>
        send({ ...message, idempotencyKey: `ontos-security-alert-v1:${deliveryId}` }).pipe(
          Effect.mapError(({ _tag }) => new SecurityAlertNotSent({ reason: _tag })),
        ),
    };
  }),
);
