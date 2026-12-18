import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Ref, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { admit, buildRun, candidate, ownersConfirming } from '../../support/refresh-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import type { SystemCall } from '../../support/system-actions.fixture.ts';

/*
 * The one system withdrawal of a sitemap (#1737): the Storefront Registry states that its application is retired. A
 * refusal that may end stops issuing and keeps the target.
 */

const S = '"channel_publication"';
const crypto = Layer.merge(Digest.layerWebCrypto, NodeCrypto.layer);
const WITHDRAWAL = 'commerce.channel-publication.withdrawal-worker';

const State = Schema.Struct({ intent_state: Schema.String, published: Schema.Number });

const stateOf = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      State,
      `SELECT intent_state,
         (SELECT count(*)::int FROM ${S}.published_revision AS p WHERE p.target_id = t.id) AS published
       FROM ${S}.publication_target AS t WHERE t.id = $1`,
      [target.targetId],
    )
    .pipe(Effect.map(([row]) => row));

/** A published sitemap whose next refresh is admitted and waits for its build. */
const dueAgain = Effect.fnUntraced(function* dueAgain(world: LifecycleWorld) {
  const target = yield* world.seedTarget('SITEMAP');
  yield* admit(world, target);
  expect((yield* buildRun(world, target, yield* candidate(true))).outcome).toBe('ISSUED');
  yield* world.run(`UPDATE ${S}.refresh_schedule SET next_due_at = now() WHERE target_id = $1`, [target.targetId]);
  yield* admit(world, target);
  return target;
});

it.live(
  'withdraws a sitemap once its application is stated retired, and nothing for a refusal that may end',
  () =>
    Effect.gen(function* retired() {
      const world = yield* makeLifecycleWorld;
      const calls = yield* Ref.make<readonly SystemCall[]>([]);
      const withdrawals = Ref.get(calls).pipe(
        Effect.map((all) => all.filter(({ action }) => action === 'withdraw').length),
      );
      const rebuild = (
        target: SeededTarget,
        reason: 'APPLICATION_RETIRED' | 'CONTEXT_NOT_ELIGIBLE',
        refused: readonly string[] = [],
      ) =>
        candidate(true).pipe(
          Effect.flatMap((built) =>
            buildRun(world, target, built, {
              actions: { calls, refused },
              owners: ownersConfirming(() => reason),
            }),
          ),
        );

      const kept = yield* dueAgain(world);
      expect((yield* rebuild(kept, 'CONTEXT_NOT_ELIGIBLE')).outcome).toBe('NOT_STAGED');
      expect((yield* stateOf(world, kept))?.intent_state).toBe('ACTIVE');

      expect(yield* withdrawals).toBe(0);

      // Without the withdrawal workload's enrollment the target stays, and a later build asks again.
      const sitemap = yield* dueAgain(world);
      expect((yield* rebuild(sitemap, 'APPLICATION_RETIRED', [WITHDRAWAL])).outcome).toBe('NOT_STAGED');
      expect((yield* stateOf(world, sitemap))?.intent_state).toBe('ACTIVE');
      yield* world.run(`UPDATE ${S}.refresh_schedule SET next_due_at = now() WHERE target_id = $1`, [sitemap.targetId]);
      yield* admit(world, sitemap);
      expect((yield* rebuild(sitemap, 'APPLICATION_RETIRED')).outcome).toBe('NOT_STAGED');
      expect(yield* stateOf(world, sitemap)).toEqual({ intent_state: 'WITHDRAWN', published: 0 });
      expect(yield* withdrawals).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(crypto)),
  90_000,
);
