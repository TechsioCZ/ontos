import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { Context, Layer, DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { NodeCrypto } from '@effect/platform-node';
import { TestClock } from 'effect/testing';
import { expect, it, rs } from 'effect-rstest';

import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import {
  CommercePortalAuthProtectedValueSealer,
  protectedValueSealerLayer,
} from '../../src/portal-auth/communications/protected-value.ts';
import type { HeldIssuance } from '../../src/portal-auth/communications/issuance.ts';

/** #1406 D2 (review A6): the sealer's key derivation. Every value is FICTIONAL. */

const issuedAt = DateTime.makeUnsafe('2026-11-22T10:00:00.000Z');
const held: HeldIssuance = {
  endpoint: Redacted.make('fictional@example.test'),
  issuance: {
    expiresAt: DateTime.add(issuedAt, { minutes: 30 }),
    flow: 'reset-password',
    issuanceRef: Schema.decodeSync(PortalAuthIssuanceRefSchema)('pa-protected-value-1'),
    issuedAt,
    providerSubjectId: 'FICTIONAL-subject',
  },
  secret: Redacted.make('https://fictional.example.test/reset'),
};

it.layer(NodeCrypto.layer)('The protected value sealer (#1406 D2)', (suite) => {
  suite.effect(
    'A6: a failed key derivation is not kept: the next seal derives the key again and opens what it sealed',
    () =>
      Effect.gen(function* transientDerivationFailure() {
        const { subtle } = globalThis.crypto;
        const importKey = rs
          .spyOn(subtle, 'importKey')
          .mockImplementationOnce(() => Promise.reject(new Error('fictional transient WebCrypto failure')));
        yield* Effect.addFinalizer(() => Effect.sync(() => importKey.mockRestore()));
        const sealer = yield* Layer.build(
          protectedValueSealerLayer(Redacted.make('fictional-realm-secret-of-at-least-32-chars')),
        ).pipe(Effect.map(Context.get(CommercePortalAuthProtectedValueSealer)));
        const first = yield* Effect.flip(sealer.seal(held));
        expect(first).toMatchObject({ operation: 'protected-value-seal' });
        const sealed = yield* sealer.seal(held);
        const opened = yield* sealer.open(held.issuance, sealed);
        expect(opened.pipe(Option.map(({ secret }) => Redacted.value(secret)))).toStrictEqual(
          Option.some('https://fictional.example.test/reset'),
        );
      }),
  );

  suite.effect(
    'seals and opens a value when the process is busy for longer than five seconds meanwhile',
    () =>
      Effect.gen(function* busyProcess() {
        const sealer = yield* Layer.build(
          protectedValueSealerLayer(Redacted.make('fictional-realm-secret-of-at-least-32-chars')),
        ).pipe(Effect.map(Context.get(CommercePortalAuthProtectedValueSealer)));
        const sealed = yield* sealer
          .seal(held)
          .pipe(whileProcessIsBusy({ count: 1, kinds: ['encrypt'], millis: 5500 }), TestClock.withLive);
        const opened = yield* sealer.open(held.issuance, sealed);
        expect(opened.pipe(Option.map(({ endpoint }) => Redacted.value(endpoint)))).toStrictEqual(
          Option.some('fictional@example.test'),
        );
      }),
    { timeout: 30_000 },
  );
});
