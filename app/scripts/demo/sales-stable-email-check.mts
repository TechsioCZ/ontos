import { NodeServices } from '@effect/platform-node';
import { Command, Flag } from 'effect/cli';
import { invitationDefaultCopy, portalAuthDefaultCopy } from '@app/communications/testing/email-copy';
import { emailSamples, submitSamples } from '@app/email-dispatch/testing/email-samples';
import { emailTransport } from '@app/email-dispatch/transport';
import { Config, Console, Effect, Exit, FileSystem, Layer, Schema } from 'effect';
import { Digest } from 'effect/crypto';

const mailbox = Schema.String.check(Schema.isPattern(/^[a-z0-9._+-]+@gmail\.com$/iu));
const settings = Config.all({
  confirmation: Config.schema(mailbox, 'EMAIL_CHECK_CONFIRM'),
  from: Config.schema(Schema.Literal('OntOS <noreply@ontos-stage.web-revolution.cz>'), 'SMTP_FROM'),
  origin: Config.schema(Schema.Literal('https://ontos-stage.web-revolution.cz'), 'ONTOS_PUBLIC_ORIGIN'),
  recipient: Config.schema(mailbox, 'EMAIL_CHECK_TO'),
  tls: Config.String('NODE_TLS_REJECT_UNAUTHORIZED').pipe(Config.withDefault('1')),
});

const command = Command.make(
  'sales-stable-email-check',
  { send: Flag.Boolean('odeslat-24').pipe(Flag.withDefault(false)) },
  ({ send }) =>
    Effect.gen(function* salesStableEmailCheck() {
      const messages = yield* emailSamples([...invitationDefaultCopy, ...portalAuthDefaultCopy]).pipe(
        Effect.mapError(() => 'Sestavení ukázek selhalo.'),
      );
      if (!send) {
        for (const message of messages) {
          yield* Console.log(message.subject);
        }
        return yield* Console.log('Připraveno 24 ukázek, nic nebylo odesláno.');
      }
      const config = yield* settings.pipe(
        Effect.mapError(() => 'Chybí nastavení Sales Stable nebo testovací schránky.'),
      );
      if (config.recipient !== config.confirmation || config.tls !== '1') {
        return yield* Effect.fail('Nesouhlasí schránka nebo ověření TLS.');
      }
      const transport = yield* emailTransport.pipe(Effect.mapError(() => 'Chyba konfigurace odesílání.'));
      if (transport.kind !== 'cloudflare-api' || !transport.provider.configured) {
        return yield* Effect.fail('Sales Stable nemá nastavené odesílání přes Cloudflare.');
      }
      // Refuse concurrent or repeated runs on this container, even after an uncertain submission.
      const fs = yield* FileSystem.FileSystem;
      const context = yield* Layer.build(transport.providerLayer(config.from));
      yield* fs
        .writeFileString('.zerops/state/sales-stable-email-check-24.lock', '24', { flag: 'wx', mode: 0o600 })
        .pipe(Effect.mapError(() => 'Nelze založit zámek. Ověřte, zda již test neproběhl.'));
      return yield* submitSamples(messages, config.recipient).pipe(Effect.provideContext(context));
    }).pipe(
      Effect.scoped,
      Effect.tapError((reason) => Console.error(reason, 'Test zastaven. Před opakováním ověřte stav odeslání.')),
    ),
);

if (import.meta.main) {
  const outcome = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto)),
    ),
  );
  process.exitCode = Exit.isFailure(outcome) ? 1 : 0;
}
