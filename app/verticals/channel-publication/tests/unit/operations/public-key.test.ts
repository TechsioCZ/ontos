import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Layer, Option } from 'effect';
import { Mac, SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { PublicKeyPort, PublicKeyPortLive, PUBLIC_KEY_SECRET_VARIABLE } from '../../../src/operations/public-key.ts';

const publicKeyMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

/** A reference a deployment never replaced with its value: long enough to sign with, and still no secret. */
const UNRESOLVED_REFERENCE = ['$', '{', PUBLIC_KEY_SECRET_VARIABLE, '}'].join('');

const keyWith = (secret: string) =>
  Layer.build(
    PublicKeyPortLive.pipe(
      Layer.provide(publicKeyMac),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ [PUBLIC_KEY_SECRET_VARIABLE]: secret }))),
    ),
  ).pipe(
    Effect.flatMap((context) => Context.get(context, PublicKeyPort).keyFor('tenant', 'target')),
    Effect.scoped,
  );

it.layer(NodeCrypto.layer)('Channel Publication public key', (suite) => {
  suite.effect('derives no address without a secret of at least 32 bytes that the deployment resolved (#1735)', () =>
    Effect.gen(function* verifySecrets() {
      // Unstated, too short, and a reference a deployment never replaced, although that one is long enough.
      for (const secret of ['', 'a'.repeat(31), UNRESOLVED_REFERENCE]) {
        expect(Option.isNone(yield* keyWith(secret)), secret).toBe(true);
      }
      const derived = yield* keyWith('a'.repeat(32));
      expect(Option.getOrThrow(derived)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(yield* keyWith('a'.repeat(32))).toEqual(derived);
    }),
  );
});
