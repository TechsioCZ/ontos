import { fileURLToPath } from 'node:url';

import { DATABASE_POOLS, loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { eq, sql } from 'drizzle-orm';
import { Cause, DateTime, Effect, Exit, FileSystem, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { providerObservations } from '../../src/database/schema.ts';
import { decideOne, ingest, targetOf } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { attemptsOf, stepWith } from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';

/**
 * [AD-5 / T3-27] `20261208220400_drop-observation-drop-cause` against a row the earlier release wrote. This vertical has no
 * harness that migrates a database only up to an earlier migration (the isolated database fixture of Core admits no
 * Communications purpose), so the row is put back into its pre-migration shape on the migrated test database: in ONE owner
 * transaction the constraint of `20261205124136_observation-drop-cause` is restored by running that file, the row gets its
 * `dropCause` with the append-only guard off, and then the statements of `20261208220400` run exactly as shipped. It proves
 * what the rewrite does to such a row and that the closed evidence check and the append-only guard hold afterwards. It does
 * not prove the drizzle journal order or the rewrite against the exact routines of that release, which this database has
 * already replaced.
 */
const migrationFile = (folder: string) =>
  fileURLToPath(new URL(`../../drizzle/${folder}/migration.sql`, import.meta.url));

const statementsOf = Effect.fn('DropCauseMigrationTest.statementsOf')(function* statements(folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(migrationFile(folder));
  return text
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
});

/** One transaction as the database owner, which the migrations run as. */
const asOwner = (statements: readonly ReturnType<typeof sql>[]) =>
  Effect.gen(function* ownerTransaction() {
    const { admin } = yield* loadDatabaseConnectionPair();
    const { executor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    yield* executor.transaction((transaction) =>
      Effect.forEach(statements, (statement) => transaction.execute(statement), { discard: true }),
    );
  }).pipe(Effect.scoped);

const present = <Value>(value: Value | undefined, reason: string) =>
  value === undefined ? Effect.die(reason) : Effect.succeed(value);

const OBSERVATIONS = sql`"communications"."provider_observations"`;

/** The evidence check as the database holds it now, so the test can prove it leaves the shared database as it found it. */
const evidenceCheck = loadDatabaseConnectionPair().pipe(
  Effect.flatMap(({ admin }) => PgClient.makeClient({ url: Redacted.make(admin.connectionString) })),
  Effect.flatMap((admin) =>
    admin.unsafe<{ readonly definition: string }>(
      `select pg_catalog.pg_get_constraintdef(k.oid) as definition from pg_catalog.pg_constraint k
       where k.conrelid = 'communications.provider_observations'::regclass
         and k.conname = 'communications_observations_evidence_ck'`,
    ),
  ),
  Effect.map(([row]) => row?.definition),
);

describe('the drop cause leaves the stored evidence (20261208220400)', () => {
  it.live(
    'a row stored with dropCause comes out stripped; the closed check and the append-only guard hold afterwards',
    () =>
      Effect.gen(function* strippedDropCause() {
        const world = yield* makeRuntimeDatabase().pipe(
          Effect.flatMap((database) => intakeWorld(database, { recipients: ['customer-1'] })),
        );
        const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
        yield* stepWith(world, handoffDouble(), intentId);
        const attempt = yield* present((yield* attemptsOf(world, intentId))[0], 'the handed-off intent has no attempt');
        const observedAt = DateTime.makeUnsafe(Date.UTC(2026, 11, 5, 12, 0));
        yield* ingest(
          world,
          step22Double.bounced(
            targetOf(world, intentId, attempt.attemptId),
            { key: 'suppressed-1', observedAt },
            'DROPPED_BY_PROVIDER',
          ),
        );
        const stored = () =>
          world.read((transaction) =>
            transaction
              .select()
              .from(providerObservations)
              .where(eq(providerObservations.attemptId, attempt.attemptId)),
          );
        const observation = yield* present((yield* stored())[0], 'the drop was not recorded');
        const before = observation.evidence;
        const row = sql`"observation_id" = ${observation.observationId}`;

        // the row as the release of 20261205124136 wrote it, then the rewrite as shipped
        const checkBefore = yield* evidenceCheck;
        const earlier = yield* statementsOf('20261205124136_observation-drop-cause');
        const rewrite = yield* statementsOf('20261208220400_drop-observation-drop-cause');
        yield* asOwner([
          ...earlier.map((statement) => sql.raw(statement)),
          sql`ALTER TABLE ${OBSERVATIONS} NO FORCE ROW LEVEL SECURITY`,
          sql`SET LOCAL session_replication_role = replica`,
          sql`UPDATE ${OBSERVATIONS} SET "evidence" = "evidence" || '{"dropCause":"PROVIDER_SUPPRESSION_LIST"}'::jsonb WHERE ${row}`,
          sql`SET LOCAL session_replication_role = origin`,
          sql`ALTER TABLE ${OBSERVATIONS} FORCE ROW LEVEL SECURITY`,
          ...rewrite.map((statement) => sql.raw(statement)),
        ]);

        const [after] = yield* stored();
        expect(after?.evidence).toEqual(before);
        expect(after?.evidence).not.toHaveProperty('dropCause');
        expect(after?.evidence).toMatchObject({ failureClass: 'DROPPED_BY_PROVIDER', kind: 'DELIVERY_FAILED' });

        // the closed evidence check holds again: a drop cause is refused even with the append-only guard off
        const reintroduced = yield* Effect.exit(
          asOwner([
            sql`ALTER TABLE ${OBSERVATIONS} NO FORCE ROW LEVEL SECURITY`,
            sql`SET LOCAL session_replication_role = replica`,
            sql`UPDATE ${OBSERVATIONS} SET "evidence" = "evidence" || '{"dropCause":"PROVIDER_SUPPRESSION_LIST"}'::jsonb WHERE ${row}`,
          ]),
        );
        expect(Exit.isFailure(reintroduced)).toBe(true);
        if (Exit.isFailure(reintroduced)) {
          expect(Cause.pretty(reintroduced.cause)).toContain('communications_observations_evidence_ck');
        }

        // and the append-only guard is back: the same row cannot be updated, not even to its own content
        const rewritten = yield* Effect.exit(
          asOwner([
            sql`ALTER TABLE ${OBSERVATIONS} NO FORCE ROW LEVEL SECURITY`,
            sql`UPDATE ${OBSERVATIONS} SET "evidence" = "evidence" WHERE ${row}`,
          ]),
        );
        expect(Exit.isFailure(rewritten)).toBe(true);
        if (Exit.isFailure(rewritten)) {
          expect(Cause.pretty(rewritten.cause)).toContain('append-only');
        }
        expect((yield* stored())[0]?.evidence).toEqual(before);
        // the shared database keeps the check every later migration left, not the one of 20261208220400
        expect(yield* evidenceCheck).toEqual(checkBefore);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
