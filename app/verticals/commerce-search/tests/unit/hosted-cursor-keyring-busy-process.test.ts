import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { GatewaySearchCursorKeysLive } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { moduleCursorKeyring } from '../../src/query/cursor-keyring.ts';

it.live(
  'reads the hosted keyring when the process is busy for longer than two seconds during its derivation',
  () =>
    Effect.scoped(
      Effect.gen(function* busyKeyring() {
        const host = yield* claimHostedModuleCredentials(['commerce-search']);
        yield* host.accept({
          credentials: { 'commerce-search': Redacted.make('synthetic-busy-host-key') },
          schemaVersion: 1,
        });
        const keys = yield* Layer.build(GatewaySearchCursorKeysLive);
        const read = yield* moduleCursorKeyring.pipe(
          Effect.provideContext(keys),
          whileProcessIsBusy({ count: 1, kinds: ['deriveBits'], millis: 2500 }),
        );
        expect(Option.isSome(read)).toBe(true);
      }),
    ),
  { timeout: 30_000 },
);
