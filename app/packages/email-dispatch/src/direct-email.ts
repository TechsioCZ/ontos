import { EmailDeliveryService, EmailDeliveryUnavailable } from '@app/email-delivery/server';
import type { EmailDeliveryError } from '@app/email-delivery/server';
import { Context, Effect, Layer, Option, Redacted } from 'effect';
import type { Digest } from 'effect/crypto';

import { emailEnvironment, emailTransport, recipientDelivery } from './transport.ts';

/** A plain text e-mail of the platform itself, outside the committed-state ledger. */
export interface DirectEmail {
  /** The same for every attempt at one e-mail, so the provider can drop a repeat. */
  readonly idempotencyKey: string;
  readonly subject: string;
  readonly text: string;
}

/** Binds the deployment's provider and sender to one recipient; what is sent later can name no other. */
export const directEmailTo = Effect.fn('DirectEmail.to')(function* directEmailTo(recipient: Redacted.Redacted) {
  const transport = yield* emailTransport;
  const environment = yield* emailEnvironment;
  const digest = yield* Effect.context<Digest.Digest>();
  const from = environment.SMTP_FROM ?? environment.ONTOS_EMAIL_FROM;
  const to = Redacted.value(recipient);
  const delivery =
    from === undefined || !transport.provider.configured ? Option.none() : recipientDelivery(transport, from, to);
  return (email: DirectEmail): Effect.Effect<void, EmailDeliveryError> =>
    Option.match(delivery, {
      onNone: () => Effect.fail(new EmailDeliveryUnavailable({ reason: 'configuration' })),
      onSome: (layer) =>
        Layer.build(layer).pipe(
          Effect.provideContext(digest),
          Effect.flatMap((services) =>
            Context.get(services, EmailDeliveryService).send({ ...email, text: Redacted.make(email.text), to }),
          ),
          Effect.scoped,
          Effect.asVoid,
        ),
    });
});
