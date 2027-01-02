import { Effect } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { sha256Bytes } from '../../src/crypto/sha256.ts';
import { whileProcessIsBusy } from '../../src/testing/busy-process.ts';

it.live(
  'digests its bytes when the process is busy for longer than five seconds meanwhile',
  () =>
    Effect.gen(function* busyDigest() {
      const digest = yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode('abc')).pipe(
        whileProcessIsBusy({ count: 1, kinds: ['digest'], millis: 5500 }),
      );
      expect(Hex.encode(digest)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    }),
  { timeout: 30_000 },
);
