// @effect-diagnostics strictEffectProvide:off -- Test-owned scripted database entrypoint; expires: 2026-12-31.
import { loadModule, parseSync } from 'libpg-query';
import type { TransactionStmtKind } from 'libpg-query';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { scriptedPgClientLayer } from '../../../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../../../../packages/core-runtime/tests/support/sql-connection.ts';
import { classifyContactsJournalState, prepareContactsMigration } from '../../scripts/prepare-contacts-migration.mts';

// Runs the preparation through Effect's own transaction controls over a scripted connection.
const prepareJournal = (legacy: boolean, contacts: boolean, renameFailure?: SqlError) => {
  const events: (TransactionStmtKind | 'rename')[] = [];
  const journal = { contacts, legacy };
  const execute = (query: string) => {
    const stmt = parseSync(query).stmts?.[0]?.stmt;
    if (stmt !== undefined && 'TransactionStmt' in stmt && stmt.TransactionStmt.kind !== undefined) {
      events.push(stmt.TransactionStmt.kind);
    }
    if (stmt !== undefined && 'SelectStmt' in stmt) {
      return Effect.succeed([{ contacts, legacy }]);
    }
    if (stmt !== undefined && 'RenameStmt' in stmt) {
      expect(stmt.RenameStmt).toMatchObject({
        relation: { schemaname: 'drizzle', relname: '__drizzle_migrations_crm' },
        newname: '__drizzle_migrations_contacts',
        renameType: 'OBJECT_TABLE',
      });
      events.push('rename');
      if (renameFailure !== undefined) {
        return Effect.fail(renameFailure);
      }
      journal.contacts = true;
      journal.legacy = false;
    }
    return Effect.succeed([]);
  };
  return Effect.gen(function* prepareScriptedJournal() {
    yield* Effect.promise(() => loadModule());
    return yield* prepareContactsMigration(yield* PgClient.PgClient);
  }).pipe(
    Effect.provide(
      scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    ),
    Effect.map((state) => ({ journal, events, state })),
    Effect.mapError((failure) => ({ failure, journal, events })),
  );
};

it('classifies fresh, legacy, migrated, and ambiguous Contacts journal states', () => {
  expect(classifyContactsJournalState(false, false)).toBe('fresh');
  expect(classifyContactsJournalState(true, false)).toBe('legacy');
  expect(classifyContactsJournalState(false, true)).toBe('contacts');
  expect(classifyContactsJournalState(true, true)).toBe('ambiguous');
});

it.effect('atomically renames the legacy journal before the Contacts migration chain', () =>
  Effect.gen(function* atomicallyRenamesLegacyJournal() {
    const { journal, events, state } = yield* prepareJournal(true, false);

    expect(state).toBe('legacy');
    expect(journal).toEqual({ contacts: true, legacy: false });
    expect(events).toEqual(['TRANS_STMT_BEGIN', 'rename', 'TRANS_STMT_COMMIT']);
  }),
);

it.effect('fresh and already-migrated journal states are committed no-ops', () =>
  Effect.forEach(
    [
      [false, false, 'fresh'],
      [false, true, 'contacts'],
    ] as const,
    ([legacy, contacts, expected]) =>
      Effect.gen(function* commitsJournalStateNoOp() {
        const { journal, events, state } = yield* prepareJournal(legacy, contacts);
        expect(state).toBe(expected);
        expect(events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_COMMIT']);
        expect(journal).toEqual({ contacts, legacy });
      }),
    { concurrency: 'unbounded', discard: true },
  ),
);

it.effect('ambiguous or failed journal handoff rolls back without claiming success', () =>
  Effect.gen(function* rollsBackFailedJournalHandoff() {
    const ambiguous = yield* Effect.flip(prepareJournal(true, true));
    expect(ambiguous.failure.cause).toBe('ambiguous');
    expect(ambiguous.events).toEqual(['TRANS_STMT_BEGIN', 'TRANS_STMT_ROLLBACK']);
    expect(ambiguous.journal).toEqual({ contacts: true, legacy: true });

    const renameError = new SqlError({ reason: new UnknownError({ cause: new Error('rename failed') }) });
    const renameFailure = yield* Effect.flip(prepareJournal(true, false, renameError));
    expect(renameFailure.failure.cause).toBe(renameError);
    expect(renameFailure.events).toEqual(['TRANS_STMT_BEGIN', 'rename', 'TRANS_STMT_ROLLBACK']);
  }),
);
