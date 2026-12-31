import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Layer, DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { recordInvalidationAction } from '../../../src/actions/record-invalidation.action.ts';
import { invalidationIntakeOver } from '../../../src/refresh/invalidation.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import {
  SCHEDULER_PRINCIPAL,
  admit,
  buildRun,
  candidate,
  intentsOf,
  refreshCrypto,
} from '../../support/refresh-world.fixture.ts';
import { testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { holdText, restoreHoldOf } from '../../support/restore-hold.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * The refresh path end to end against PostgreSQL (#1738, #1739, #1740, #1741): admission, the outbox announcement, one
 * worker build, and what a failure or an owner statement does to the published revision. Owners and builders are test
 * implementations; no real owner is involved.
 */

const S = '"channel_publication"';

const Invalidation = Schema.Struct({ reason: Schema.String, subject_key: Schema.OptionFromNullOr(Schema.String) });
const invalidationsOf = (world: LifecycleWorld, target: SeededTarget) =>
  world.select(
    Invalidation,
    `SELECT reason, subject_key FROM ${S}.invalidation WHERE target_id = $1 ORDER BY sequence`,
    [target.targetId],
  );

const countOf = (world: LifecycleWorld, table: string, target: SeededTarget) =>
  world
    .select(Count, `SELECT count(*)::int AS n FROM ${S}.${table} WHERE target_id = $1`, [target.targetId])
    .pipe(Effect.map(([row]) => row?.n ?? 0));

const setup = Effect.gen(function* setup() {
  const world = yield* makeLifecycleWorld;
  const target = yield* world.seedTarget('SITEMAP');
  return { target, world };
});

it.layer(Layer.merge(refreshCrypto, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'admits a due target once, builds and issues it, and answers the request with the attempt',
    () =>
      Effect.gen(function* firstBuild() {
        const { target, world } = yield* setup;

        const first = yield* admit(world, target);
        expect(first.result).toMatchObject({ outcome: 'ADMITTED', reason: 'BOOTSTRAP' });
        expect(first.announced).toBe(1);
        const again = yield* admit(world, target);
        expect(again.result.outcome).toBe('NOT_DUE');
        expect(again.announced).toBe(0);

        const built = yield* buildRun(world, target, yield* candidate(true));
        expect(built.outcome).toBe('ISSUED');
        expect(yield* countOf(world, 'published_revision', target)).toBe(1);
        expect(yield* intentsOf(world, target)).toEqual([{ kind: 'SCHEDULED', state: 'SATISFIED' }]);

        // A repeated delivery finds nothing to answer and starts no attempt.
        const repeated = yield* buildRun(world, target, yield* candidate(true));
        expect(repeated.outcome).toBe('NOTHING_REQUESTED');
        expect(yield* countOf(world, 'generation_attempt', target)).toBe(1);
        expect((yield* admit(world, target)).result.outcome).toBe('NOT_DUE');
      }),
    60_000,
  );

  suite.effect(
    'keeps the previous revision on an outage while its owner bounds hold, and stops it without a bound',
    () =>
      Effect.gen(function* outage() {
        const { target, world } = yield* setup;
        const unverifiable = testOwnerPorts();
        const buildAndStop = Effect.fnUntraced(function* buildAndStop(bounded: boolean) {
          yield* admit(world, target);
          yield* buildRun(world, target, yield* candidate(bounded));
          yield* world.run(`UPDATE ${S}.refresh_schedule SET next_due_at = now() WHERE target_id = $1`, [
            target.targetId,
          ]);
          expect((yield* admit(world, target)).result.outcome).toBe('ADMITTED');
          return yield* buildRun(world, target, yield* candidate(bounded), { owners: unverifiable });
        });

        expect(yield* buildAndStop(true)).toEqual({ outcome: 'NOT_STAGED', reason: 'CONTEXT_NOT_VERIFIED' });
        expect(yield* invalidationsOf(world, target)).toEqual([]);

        const other = yield* world.seedTarget('SITEMAP');
        yield* admit(world, other);
        yield* buildRun(world, other, yield* candidate(false));
        yield* world.run(`UPDATE ${S}.refresh_schedule SET next_due_at = now() WHERE target_id = $1`, [other.targetId]);
        yield* admit(world, other);
        yield* buildRun(world, other, yield* candidate(false), { owners: unverifiable });
        expect(yield* invalidationsOf(world, other)).toEqual([
          { reason: 'REVALIDATION', subject_key: Option.some('UNBOUNDED_EVIDENCE') },
        ]);
        // The stop the worker recorded about its own attempt does not make the target due again at once.
        expect((yield* admit(world, other)).result.outcome).toBe('NOT_DUE');
        // The first target was not touched by the second one's stop.
        expect(yield* invalidationsOf(world, target)).toEqual([]);
      }),
    90_000,
  );

  suite.effect(
    'records one owner statement once, announces a rebuild and issues what is built after it',
    () =>
      Effect.gen(function* invalidation() {
        const { target, world } = yield* setup;
        yield* admit(world, target);
        yield* buildRun(world, target, yield* candidate(true));
        const [application] = yield* world.select(
          Schema.Struct({ id: Schema.String }),
          `SELECT storefront_application_id::text AS id FROM ${S}.publication_target WHERE id = $1`,
          [target.targetId],
        );
        const record = world.inTenant(target.tenantId, (transaction) =>
          Effect.gen(function* recordStatement() {
            const collector = createActionCollector(
              recordInvalidationAction.descriptor.domainEvents,
              'commerce.channel-publication',
              recordInvalidationAction.descriptor.accessEvidencePolicy,
            );
            const result = yield* invalidationIntakeOver(transaction).record(collector, {
              observedAt: DateTime.toDate(DateTime.makeUnsafe('2026-12-11T10:00:00Z')),
              owner: 'CONTENT',
              principalId: SCHEDULER_PRINCIPAL,
              reason: 'REVOCATION',
              signalKey: 'revocation-1',
              storefrontApplicationId: application?.id ?? '',
            });
            return { events: collector.snapshot(), result };
          }),
        );

        const recorded = yield* record;
        expect(recorded.result).toEqual({ alreadyRecorded: 0, invalidatedTargetIds: [target.targetId] });
        expect(recorded.events.outboxMessages).toHaveLength(1);
        const repeated = yield* record;
        expect(repeated.result).toEqual({ alreadyRecorded: 1, invalidatedTargetIds: [] });
        expect(repeated.events.outboxMessages).toEqual([]);
        // The announced occasion is the one the scheduler sees, so it is not announced a second time.
        expect((yield* admit(world, target)).result.outcome).toBe('NOT_DUE');

        expect((yield* buildRun(world, target, yield* candidate(true))).outcome).toBe('ISSUED');
      }),
    60_000,
  );

  suite.effect(
    'builds nothing for a Tenant held for a restore, nor for an ended epoch',
    () =>
      Effect.gen(function* guards() {
        const { target, world } = yield* setup;
        yield* admit(world, target);

        const held = yield* buildRun(world, target, yield* candidate(true), {
          restoreHold: restoreHoldOf(holdText(target.tenantId)),
        });
        expect(held.outcome).toBe('HELD_RESTORE');
        expect(yield* countOf(world, 'generation_attempt', target)).toBe(0);
        expect(yield* intentsOf(world, target)).toEqual([{ kind: 'SCHEDULED', state: 'REQUESTED' }]);

        yield* world.withdraw(target);
        const late = yield* buildRun(world, target, yield* candidate(true));
        expect(late.outcome).toBe('STALE');
        expect(yield* intentsOf(world, target)).toEqual([{ kind: 'SCHEDULED', state: 'REJECTED' }]);
        expect((yield* admit(world, target)).result.outcome).toBe('NOT_ACTIVE');
      }),
    60_000,
  );

  suite.effect(
    'leaves a running attempt alone and takes over one whose lease ran out',
    () =>
      Effect.gen(function* concurrency() {
        const { target, world } = yield* setup;
        yield* admit(world, target);
        const running = yield* world.startAttempt(target);

        expect((yield* buildRun(world, target, yield* candidate(true))).outcome).toBe('BUSY');
        yield* world.run(
          `UPDATE ${S}.generation_attempt SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
          [running.attemptId],
        );
        expect((yield* admit(world, target)).result).toMatchObject({ outcome: 'ADMITTED', reason: 'RECOVERY' });
        expect((yield* buildRun(world, target, yield* candidate(true))).outcome).toBe('ISSUED');
        const [abandoned] = yield* world.select(
          Schema.Struct({ failure_reason: Schema.OptionFromNullOr(Schema.String), state: Schema.String }),
          `SELECT state, failure_reason FROM ${S}.generation_attempt WHERE id = $1`,
          [running.attemptId],
        );
        expect(abandoned).toEqual({ failure_reason: Option.some('LEASE_EXPIRED'), state: 'FAILED' });
      }),
    60_000,
  );
});
