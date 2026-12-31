import { DateTime, Effect, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { dueTargetsOf } from '../../../src/refresh/scheduler.ts';
import { makeScriptedTransaction, targetIdOf as targetId, targetRow } from '../../support/refresh-facts.fixture.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const MINUTE = 60_000;

const completedAttempt = (index: number) => ({
  activationEpoch: 1,
  configurationVersion: 1,
  fencingToken: 1,
  generationSequence: 1,
  id: `attempt-${index}`,
  invalidationSequenceSeen: 0,
  leaseExpiresAt: new Date(NOW - MINUTE),
  startedAt: new Date(NOW - 60 * MINUTE),
  state: 'COMPLETED',
  targetId: targetId(index),
});

/** What each read of the due rule answers, named by its table or by the ranked rows it picks from. */
const answers = {
  publication_target: [targetRow(5, 1), targetRow(1, 1), targetRow(4, 1), targetRow(3, 1), targetRow(2, 1)],
  published_revision: [],
  ranked_attempts: [
    completedAttempt(1),
    completedAttempt(2),
    completedAttempt(3),
    completedAttempt(4),
    { ...completedAttempt(5), leaseExpiresAt: new Date(NOW + MINUTE), state: 'RUNNING' },
  ],
  ranked_intents: [],
  ranked_invalidations: [{ businessIntentKey: 'signal:CONTENT:1:target-4', sequence: 5, targetId: targetId(4) }],
  refresh_schedule: [
    { intervalSeconds: 3600, nextDueAt: new Date(NOW - 10 * MINUTE), targetId: targetId(2) },
    { intervalSeconds: 3600, nextDueAt: new Date(NOW - 60 * MINUTE), targetId: targetId(3) },
    { intervalSeconds: 3600, nextDueAt: new Date(NOW + 60 * MINUTE), targetId: targetId(4) },
    { intervalSeconds: 3600, nextDueAt: new Date(NOW - 60 * MINUTE), targetId: targetId(5) },
  ],
};
const isSource = Schema.is(Schema.Literals(Struct.keys(answers)));
/** A ranked read names its subquery; every other one selects from its table directly. */
const sourceOf = (statement: string) => {
  const name = /^select (?:(?!from).)* from (?:"channel_publication"\.)?"(?<name>\w+)"/u.exec(statement)?.groups?.[
    'name'
  ];
  const ranked = /"(?<name>ranked_\w+)"/u.exec(statement)?.groups?.['name'];
  const source = ranked ?? name;
  if (!isSource(source)) {
    throw new Error(`Unexpected statement: ${statement}`);
  }
  return source;
};

it.effect('reads due facts in six queries and keeps missing-schedule, invalidation and overdue ordering', () =>
  Effect.gen(function* dueFacts() {
    yield* DateTime.makeUnsafe('2026-12-31T12:00:00.000Z').pipe(DateTime.toEpochMillis, TestClock.setTime);
    const { statements, transaction } = yield* makeScriptedTransaction(({ sql }) => answers[sourceOf(sql)]);

    const due = yield* dueTargetsOf(transaction);

    // One target query plus five fact queries, independent of the five active targets (formerly 1 + 5N = 26).
    const selects = statements.map(({ sql }) => sourceOf(sql));
    expect(selects).toHaveLength(6);
    expect(selects.toSorted()).toEqual(
      [
        'published_revision',
        'ranked_attempts',
        'ranked_invalidations',
        'ranked_intents',
        'publication_target',
        'refresh_schedule',
      ].toSorted(),
    );
    expect(due.due.map(({ slot, targetId: id }) => ({ id, slot }))).toEqual([
      { id: targetId(1), slot: 'interval:initial' },
      { id: targetId(3), slot: `interval:${NOW - 60 * MINUTE}` },
      { id: targetId(2), slot: `interval:${NOW - 10 * MINUTE}` },
      { id: targetId(4), slot: 'invalidation:5' },
    ]);
    expect(due.overdue).toBe(1);
  }).pipe(withStandInDatabaseClock),
);
