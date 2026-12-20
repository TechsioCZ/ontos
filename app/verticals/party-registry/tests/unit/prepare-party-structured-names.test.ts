// @effect-diagnostics strictEffectProvide:off -- Test-owned scripted database entrypoint; expires: 2026-12-31.

import { loadModule, parseSync } from 'libpg-query';
import type { Node, TransactionStmtKind } from 'libpg-query';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { scriptedPgClientLayer } from '../../../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../../../../packages/core-runtime/tests/support/sql-connection.ts';
import { preparePartyStructuredNames } from '../../scripts/prepare-party-structured-names.mts';

interface ScriptedRows {
  readonly archived?: number;
  readonly assertions?: boolean;
  readonly collisions?: number;
  readonly foreignKind?: number;
  readonly prepared?: number;
  readonly present: boolean;
  readonly registered?: boolean;
  readonly remaining?: number;
  readonly removed?: number;
  readonly unregistered?: number;
}

interface ScriptedFailures {
  readonly preparation?: SqlError;
  readonly probe?: SqlError;
  readonly phase?: 'structure' | 'validation';
}

const statementFailure = () => new SqlError({ reason: new UnknownError({ cause: new Error('statement failed') }) });

const failsPhase = (stmt: Node | undefined, phase: ScriptedFailures['phase']) =>
  stmt !== undefined &&
  ((phase === 'structure' &&
    'CreateStmt' in stmt &&
    stmt.CreateStmt.relation?.relname === 'party_fact_assertion_identities') ||
    (phase === 'validation' &&
      'ConstraintsSetStmt' in stmt &&
      stmt.ConstraintsSetStmt.deferred !== true &&
      stmt.ConstraintsSetStmt.constraints?.some(
        (constraint) =>
          'RangeVar' in constraint && constraint.RangeVar.relname === 'party_historical_name_assertions_collision',
      ) === true));

// Runs the preparation through Effect's own transaction controls over a scripted connection.
const runPreparation = (rows: ScriptedRows, failures: ScriptedFailures = {}) => {
  const events: TransactionStmtKind[] = [];
  const countRows = (fields: readonly (string | undefined)[]) => {
    if (fields.includes('unregistered')) {
      return Effect.succeed([{ unregistered: rows.unregistered ?? 0 }]);
    }
    if (fields.includes('archived')) {
      return Effect.succeed([{ archived: rows.archived ?? 0 }]);
    }
    if (fields.includes('removed')) {
      return Effect.succeed([{ removed: rows.removed ?? 0 }]);
    }
    if (fields.includes('remaining')) {
      return Effect.succeed([
        {
          collisions: rows.collisions ?? 0,
          foreignKind: rows.foreignKind ?? 0,
          remaining: rows.remaining ?? 0,
        },
      ]);
    }
    return Effect.succeed([]);
  };
  const execute = (query: string) => {
    const stmt = parseSync(query).stmts?.[0]?.stmt;
    if (stmt !== undefined && 'TransactionStmt' in stmt && stmt.TransactionStmt.kind !== undefined) {
      events.push(stmt.TransactionStmt.kind);
    }
    const fields =
      stmt !== undefined && 'SelectStmt' in stmt
        ? (stmt.SelectStmt.targetList?.flatMap((target) => ('ResTarget' in target ? [target.ResTarget.name] : [])) ??
          [])
        : [];
    if (fields.includes('present')) {
      return failures.probe === undefined
        ? Effect.succeed([
            {
              assertions: rows.assertions ?? true,
              present: rows.present,
              registered: rows.registered ?? false,
            },
          ])
        : Effect.fail(failures.probe);
    }
    if (fields.includes('prepared')) {
      return failures.preparation === undefined
        ? Effect.succeed([{ prepared: rows.prepared ?? 0 }])
        : Effect.fail(failures.preparation);
    }
    if (failsPhase(stmt, failures.phase)) {
      return Effect.fail(statementFailure());
    }
    return countRows(fields);
  };
  return Effect.gen(function* prepareScriptedPartyStructuredNames() {
    yield* Effect.promise(() => loadModule());
    return yield* preparePartyStructuredNames(yield* PgClient.PgClient);
  }).pipe(
    Effect.provide(
      scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    ),
    Effect.map((state) => ({ events, state })),
    Effect.mapError((failure) => ({ failure, events })),
  );
};

it.effect('a fresh database without the candidate table is a committed no-op', () =>
  Effect.gen(function* freshDatabaseNoOp() {
    const { events, state } = yield* runPreparation({ present: false });

    expect(state).toBe('absent');
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_COMMIT']);
  }),
);

it.effect('prepares legacy rows inside the serialized convergence transaction', () =>
  Effect.gen(function* preparesLegacyRows() {
    const { events, state } = yield* runPreparation({ present: true, prepared: 3 });

    expect(state).toBe('prepared');
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_COMMIT']);
  }),
);

it.effect('reports newly installed history structures', () =>
  Effect.gen(function* installsHistoryStructures() {
    const { events, state } = yield* runPreparation({ present: true });

    expect(state).toBe('installed');
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_COMMIT']);
  }),
);

it.effect('archives legacy display-name assertions losslessly and reports prepared', () =>
  Effect.gen(function* archivesLegacyNames() {
    const { state } = yield* runPreparation({ archived: 2, present: true, removed: 2 });

    expect(state).toBe('prepared');
  }),
);

it.effect('a second preparation rewrites nothing and reports unchanged', () =>
  Effect.gen(function* secondPreparationIsNoOp() {
    const first = yield* runPreparation({ archived: 2, present: true, prepared: 2, removed: 2 });
    const second = yield* runPreparation({ present: true, registered: true });

    expect(first.state).toBe('prepared');
    expect(second.state).toBe('unchanged');
  }),
);

it.effect('refuses an identity that already belongs to another tenant or party', () =>
  Effect.gen(function* refusesCrossTenantIdentityReuse() {
    const { failure, events } = yield* Effect.flip(runPreparation({ present: true, unregistered: 1 }));

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('refuses a legacy copy the archive could not conserve', () =>
  Effect.gen(function* refusesUnconservedCopy() {
    const { failure, events } = yield* Effect.flip(runPreparation({ archived: 2, present: true, removed: 1 }));

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('refuses an archive that still collides with the current store', () =>
  Effect.gen(function* refusesArchiveCollision() {
    const { failure, events } = yield* Effect.flip(
      runPreparation({ archived: 1, present: true, remaining: 1, removed: 1 }),
    );

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('refuses a foreign archived fact kind', () =>
  Effect.gen(function* refusesForeignArchivedKind() {
    const { failure, events } = yield* Effect.flip(
      runPreparation({ archived: 1, foreignKind: 1, present: true, removed: 1 }),
    );

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('probe failure stays typed, and rolls back the outer transaction', () =>
  Effect.gen(function* rollsBackProbeFailure() {
    const probeError = new SqlError({ reason: new UnknownError({ cause: new Error('probe failed') }) });
    const { failure, events } = yield* Effect.flip(runPreparation({ present: true }, { probe: probeError }));

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(failure.cause).toBe(probeError);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('preparation failure stays typed, and rolls back the outer transaction', () =>
  Effect.gen(function* rollsBackPreparationFailure() {
    const preparationError = new SqlError({ reason: new UnknownError({ cause: new Error('update failed') }) });
    const { failure, events } = yield* Effect.flip(
      runPreparation({ present: true }, { preparation: preparationError }),
    );

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(failure.cause).toBe(preparationError);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('a structural failure stays typed and rolls back before any legacy row is archived', () =>
  Effect.gen(function* rollsBackStructuralFailure() {
    const { failure, events } = yield* Effect.flip(runPreparation({ present: true }, { phase: 'structure' }));

    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);

it.effect('drains deferred archive checks before native DDL and rolls back if they refuse', () =>
  Effect.gen(function* drainsArchiveChecks() {
    const { failure, events } = yield* Effect.flip(
      runPreparation({ archived: 1, present: true, removed: 1 }, { phase: 'validation' }),
    );
    expect(Predicate.isTagged(failure, 'PartyStructuredNamesMigrationError')).toBe(true);
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
  }),
);
