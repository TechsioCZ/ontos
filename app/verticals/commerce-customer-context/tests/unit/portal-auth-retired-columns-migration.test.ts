import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

const MIGRATIONS = new URL('../../drizzle-portal-auth/', import.meta.url);
const RETIRED_COLUMNS = [
  'verification_possible_submissions',
  'verification_refused_submissions',
  'verification_send_claimed',
] as const;
const migrationSqlOf = (folder: string) => readFileSync(new URL(`${folder}/migration.sql`, MIGRATIONS), 'utf-8');

it.effect('limits the destructive reset migration to the email fingerprint, preserving token keys and bindings', () =>
  Effect.gen(function* resetMigration() {
    const migration = yield* Effect.promise(() => parse(migrationSqlOf('20261216223526_drop-reset-email-fingerprint')));
    expect(migration.stmts).toMatchObject([
      {
        stmt: {
          AlterTableStmt: {
            cmds: [
              { AlterTableCmd: { behavior: 'DROP_RESTRICT', name: 'identifier_digest', subtype: 'AT_DropColumn' } },
            ],
            relation: { relname: 'recovery_reset_ledger', schemaname: 'commerce_auth' },
          },
        },
      },
    ]);
  }),
);

const isAuthUser = (relation?: { relname?: string; schemaname?: string }) =>
  relation?.schemaname === 'commerce_auth' && relation.relname === 'user';

type MigrationStatement = NonNullable<Awaited<ReturnType<typeof parse>>['stmts']>[number]['stmt'];
const checkRollbackTable = (stmt: NonNullable<MigrationStatement>, columns: ReadonlySet<string>, folder: string) => {
  // A later ADD cannot restore the values a rollback reader needs.
  if (columns.size > 0 && 'RenameStmt' in stmt && isAuthUser(stmt.RenameStmt.relation)) {
    const { renameType, subname } = stmt.RenameStmt;
    expect(renameType, folder).not.toBe('OBJECT_TABLE');
    if (renameType === 'OBJECT_COLUMN') {
      expect([...columns], folder).not.toContain(subname);
    }
  }
  if (columns.size > 0 && 'DropStmt' in stmt && stmt.DropStmt.removeType === 'OBJECT_TABLE') {
    expect(stmt.DropStmt.objects, folder).not.toContainEqual({
      List: { items: [{ String: { sval: 'commerce_auth' } }, { String: { sval: 'user' } }] },
    });
  }
};
it.effect('preserves the original verification columns for rollback readers across migrations', () =>
  Effect.gen(function* rollbackColumns() {
    const folders = readdirSync(fileURLToPath(MIGRATIONS), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted((a, b) => a.localeCompare(b));
    const columns = new Set<string>();
    for (const folder of folders) {
      const migration = yield* Effect.promise(() => parse(migrationSqlOf(folder)));
      for (const stmt of (migration.stmts ?? []).map((entry) => entry.stmt).filter((value) => value !== undefined)) {
        checkRollbackTable(stmt, columns, folder);
        if (!('AlterTableStmt' in stmt) || !isAuthUser(stmt.AlterTableStmt.relation)) {
          continue;
        }
        for (const node of stmt.AlterTableStmt.cmds ?? []) {
          if (!('AlterTableCmd' in node)) {
            continue;
          }
          const { def, name, subtype } = node.AlterTableCmd;
          if (subtype === 'AT_AddColumn' && def !== undefined && 'ColumnDef' in def) {
            const column = RETIRED_COLUMNS.find((candidate) => candidate === def.ColumnDef.colname);
            if (column !== undefined) {
              columns.add(column);
            }
          } else if (subtype === 'AT_DropColumn' || subtype === 'AT_AlterColumnType') {
            expect([...columns], folder).not.toContain(name);
          }
        }
      }
    }
    for (const column of RETIRED_COLUMNS) {
      expect(columns.has(column)).toBe(true);
    }
  }),
);
