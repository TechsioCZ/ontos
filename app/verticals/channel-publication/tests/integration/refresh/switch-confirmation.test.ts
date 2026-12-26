import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { StorefrontContextPort } from '../../../src/ports/storefront-context.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { admit, candidate, ownersConfirming, runWorker } from '../../support/refresh-world.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';

/*
 * The addresses are confirmed again at the switch (#1735): a preferred host that moves while a build runs, or after it
 * ended, keeps the candidate from being issued. PostgreSQL is real; the owners are test doubles.
 */

const S = '"channel_publication"';
const crypto = Layer.merge(Digest.layerWebCrypto, NodeCrypto.layer);

/** One build of a sitemap whose address owner states `moved` from its `from`th confirmation on. */
const buildWhileAHostMoves = Effect.fnUntraced(function* buildWhileAHostMoves(from: number, applicationFails: boolean) {
  const world = yield* makeLifecycleWorld;
  const target = yield* world.seedTarget('SITEMAP');
  yield* admit(world, target);
  const built = yield* candidate(false);
  let confirmations = 0;
  const confirming = ownersConfirming(undefined, () => {
    confirmations += 1;
    return confirmations < from ? 'preferred=cs' : 'preferred=';
  });
  // The application is asked first, so its third answer comes while two site scopes were confirmed.
  const owners = Layer.effect(
    StorefrontContextPort,
    StorefrontContextPort.pipe(
      Effect.map((port) => ({
        ...port,
        confirmApplication: (asked) =>
          applicationFails && confirmations === 2
            ? Effect.succeed({ _tag: 'Unverifiable' as const, reason: 'OWNER_UNAVAILABLE' as const })
            : port.confirmApplication(asked),
      })),
    ),
  ).pipe(Layer.provideMerge(confirming));
  const result = yield* runWorker(
    world,
    target,
    Layer.succeed(OutputBuilders, { build: () => Effect.succeed(built) }),
    {
      owners,
    },
  );
  const [published] = yield* world.select(
    Count,
    `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE target_id = $1`,
    [target.targetId],
  );
  // Every candidate built on an earlier sequence is refused at its own switch.
  const [fence] = yield* world.select(
    Count,
    `SELECT invalidation_sequence::int AS n FROM ${S}.publication_target WHERE id = $1`,
    [target.targetId],
  );
  return { published: published?.n, result, sequence: fence?.n };
});

it.live(
  'keeps a candidate unissued when the arrangement of hosts changed after the build',
  () =>
    Effect.gen(function* movedBeforeTheSwitch() {
      expect(yield* buildWhileAHostMoves(3, false)).toMatchObject({
        published: 0,
        result: { outcome: 'CANDIDATE_KEPT', reasons: ['CONTEXT_NOT_VERIFIED'] },
        sequence: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(crypto)),
  60_000,
);

it.live(
  'recognizes a changed arrangement of hosts beside an unavailable owner, and only that',
  () =>
    Effect.gen(function* movedDuringAnOutage() {
      for (const [from, sequence] of [
        [3, 1],
        [4, 0],
      ] as const) {
        expect(yield* buildWhileAHostMoves(from, true)).toMatchObject({
          published: 0,
          result: { outcome: 'CANDIDATE_KEPT' },
          sequence,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(crypto)),
  60_000,
);

it.live(
  'builds no candidate when the arrangement of hosts changed during the build',
  () =>
    Effect.gen(function* movedDuringTheBuild() {
      expect(yield* buildWhileAHostMoves(2, false)).toMatchObject({
        published: 0,
        result: { outcome: 'NOT_STAGED', reason: 'CONTEXT_NOT_VERIFIED' },
      });
    }).pipe(Effect.scoped, Effect.provide(crypto)),
  60_000,
);

it.live(
  'issues a candidate whose arrangement of hosts stayed the same',
  () =>
    Effect.gen(function* nothingMoved() {
      expect(yield* buildWhileAHostMoves(4, false)).toMatchObject({ published: 1, result: { outcome: 'ISSUED' } });
    }).pipe(Effect.scoped, Effect.provide(crypto)),
  60_000,
);
