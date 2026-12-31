import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { refreshFactsOf } from '../../../src/refresh/facts.ts';
import { UNANSWERED_COUNTED } from '../../../src/refresh/policy.ts';
import { dueTargetsOf } from '../../../src/refresh/scheduler.ts';
import { makeScriptedTransaction, targetRow, tenantId } from '../../support/refresh-facts.fixture.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

const isPublicationTargetSelect = (sql: string) =>
  sql.includes('from "channel_publication"."publication_target"') && sql.includes('"intent_state" =');

it.effect('batch facts SQL binds captured epochs and makes duplicate-timestamp intent order deterministic', () =>
  Effect.gen(function* batchSqlContract() {
    yield* DateTime.makeUnsafe('2026-12-31T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const target = targetRow(1, 9);
    const { statements, transaction } = yield* makeScriptedTransaction(({ sql }) =>
      isPublicationTargetSelect(sql) ? [target] : [],
    );

    yield* dueTargetsOf(transaction);

    expect(statements).toHaveLength(6);
    const [targetRead, attempts, invalidations, intents, published, schedule] = statements;
    expect(targetRead?.params).toEqual([tenantId, 'ACTIVE']);
    expect(attempts?.sql).toMatch(
      /row_number\(\) over \(partition by "target_id" order by "generation_sequence" desc\)/u,
    );
    expect(invalidations?.sql).toMatch(/row_number\(\) over \(partition by "target_id" order by "sequence" desc\)/u);
    expect(intents?.sql).not.toContain('inner join "channel_publication"."publication_target"');
    expect(intents?.sql).toMatch(
      /\("channel_publication"\."refresh_intent"\."target_id", "channel_publication"\."refresh_intent"\."activation_epoch"\) in \(/u,
    );
    expect(intents?.sql).toMatch(/order by "requested_at" desc, "id" desc/u);
    expect(intents?.sql).toMatch(/"ranked_intents"\."position" <= \$/u);
    expect(intents?.sql).toMatch(/order by "ranked_intents"\."target_id", "ranked_intents"\."position"/u);
    expect(intents?.params).toEqual([
      tenantId,
      target.id,
      target.id,
      target.activationEpoch,
      'REQUESTED',
      UNANSWERED_COUNTED,
    ]);
    expect(published?.params).toEqual([tenantId, target.id]);
    expect(schedule?.params).toEqual([tenantId, target.id]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('single-target admission facts use the same deterministic top-seven order', () =>
  Effect.gen(function* singleFactsSqlContract() {
    const target = targetRow(1, 9);
    const { statements, transaction } = yield* makeScriptedTransaction(() => []);
    const { facts } = yield* refreshFactsOf(transaction, target);

    expect(facts.activationEpoch).toBe(9);
    expect(statements).toHaveLength(5);
    const intentRead = statements.at(2);
    expect(intentRead?.sql).toMatch(
      /order by "channel_publication"\."refresh_intent"\."requested_at" desc, "channel_publication"\."refresh_intent"\."id" desc limit \$/u,
    );
    expect(intentRead?.params.at(-1)).toBe(UNANSWERED_COUNTED);
    expect(intentRead?.params).toContain(9);
  }),
);

it.effect('more than one facts batch keeps every target under the bind-parameter bound', () =>
  Effect.gen(function* boundedTargets() {
    yield* DateTime.makeUnsafe('2026-12-31T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const targets = Array.from({ length: 1001 }, (_, index) => targetRow(index + 1));
    const { statements, transaction } = yield* makeScriptedTransaction(({ sql }) =>
      isPublicationTargetSelect(sql) ? targets : [],
    );

    const due = yield* dueTargetsOf(transaction);

    expect(due.due).toHaveLength(1001);
    // One target inventory query plus five fact reads for each of two 1000/1 target batches.
    expect(statements).toHaveLength(11);
    expect(Math.max(...statements.map(({ params }) => params.length))).toBe(3003);
    expect(statements.filter(({ sql }) => sql.includes('from "channel_publication"."refresh_intent"'))).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);
