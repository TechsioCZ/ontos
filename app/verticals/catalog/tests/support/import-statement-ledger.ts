import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Schema } from 'effect';

// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- The ledger answers for the scripted test driver itself; no owning Layer exists for it. expires: 2027-03-31.
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';

/*
 * Runs a Catalog write or read against small in-memory tables and records every statement Drizzle sends, in order,
 * with the row lock it asks for. It answers only what the product import's statements ask: equalities and lists on the
 * main table, inserted and updated values, and the first row of a joined table. It proves how many statements an
 * operation sends and which rows it asks to lock; what PostgreSQL answers is proved by the integration tests.
 */

/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion, typescript/no-base-to-string, typescript/no-unsafe-type-assertion -- The ledger holds rows of any Catalog table by column name, and compares them to the scalar parameters Drizzle sends as PostgreSQL would, by their text. expires: 2027-03-31. */

type Cell = string | number | boolean | null | readonly string[] | object;
export type LedgerRow = Readonly<Record<string, Cell>>;
export type LedgerTables = Readonly<Record<string, readonly LedgerRow[]>>;

export interface LedgerStatement {
  readonly kind: 'delete' | 'insert' | 'select' | 'update';
  readonly lock?: string;
  readonly params: readonly unknown[];
  readonly sql: string;
  readonly table: string;
}

export const ledgerTenantId = '11111111-1111-4111-8111-111111111111';
export const ledgerPrincipalId = '22222222-2222-4222-8222-222222222222';
export const LEDGER_INSTANT = '2026-11-23T00:00:00.000Z';

export const ledgerScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '66666666-6666-4666-8666-666666666666',
    authContextRef: 'api-key:import-ledger',
    authMethod: 'api_key',
    principalId: ledgerPrincipalId,
    tenantId: ledgerTenantId,
  }),
  correlationId: 'import-ledger',
};

/** Splits a select list on the commas outside every parenthesis. */
const listItems = (text: string): readonly string[] => {
  const items: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of text) {
    if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    }
    if (character === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
    } else {
      current += character;
    }
  }
  return [...items, current.trim()];
};

/** The text of a select list: up to the first `from` outside every parenthesis. */
const selectList = (sql: string): string => {
  let depth = 0;
  for (let index = 'select '.length; index < sql.length; index += 1) {
    if (sql[index] === '(') {
      depth += 1;
    } else if (sql[index] === ')') {
      depth -= 1;
    } else if (depth === 0 && sql.startsWith(' from ', index)) {
      return sql.slice('select '.length, index);
    }
  }
  return '';
};

const COLUMN = /^(?:"catalog"\."(?<table>\w+)"\.)?"(?<column>\w+)"$/u;
const PARAMETER = /^\$(?<index>\d+)$/u;

const parameterOf = (text: string, params: readonly unknown[]): Cell | undefined => {
  const index = PARAMETER.exec(text)?.groups?.['index'];
  return index === undefined ? undefined : (params[Number(index) - 1] as Cell);
};

/** What a column the statement leaves to its default holds. */
const defaultOf = (column: string): Cell => {
  if (column.endsWith('_at')) {
    return LEDGER_INSTANT;
  }
  if (column === 'hierarchy_revision' || column === 'assignment_revision') {
    return 0;
  }
  return column.endsWith('_revision') ? 1 : null;
};

const mainTable = (sql: string): string => /"catalog"\."(?<table>\w+)"/u.exec(sql)?.groups?.['table'] ?? '';

const fromTable = (sql: string): string =>
  /^ from "catalog"\."(?<table>\w+)"/u.exec(sql.slice('select '.length + selectList(sql).length))?.groups?.['table'] ??
  mainTable(sql);

/** Whether a row meets the statement's equalities and lists on its main table; everything else is not decided here. */
const meets = (sql: string, params: readonly unknown[], table: string, row: LedgerRow): boolean => {
  const where = sql.slice(sql.lastIndexOf(' where '));
  if (!sql.includes(' where ') || where.includes(' or ')) {
    return true;
  }
  const term = new RegExp(
    String.raw`"${table}"\."(?<column>\w+)" (?:= (?<one>\$\d+)|in \((?<many>[$\d, ]+)\)|is (?<absent>null))`,
    'gu',
  );
  return [...where.matchAll(term)].every(({ groups }) => {
    const value = row[groups?.['column'] ?? ''] ?? null;
    if (groups?.['absent'] !== undefined) {
      return value === null;
    }
    const wanted = (groups?.['one'] ?? groups?.['many'] ?? '').split(', ').map((text) => parameterOf(text, params));
    return wanted.some((item) => String(item) === String(value));
  });
};

const positional = (cells: readonly Cell[]) => Object.fromEntries(cells.map((cell, index) => [String(index), cell]));

/** An expression of a select list: aggregates find nothing, a staff entry revision is the raised one. */
const expressionOf = (text: string): Cell => (text.includes('jsonb_agg') ? [] : '2');

const kindOf = (sql: string): LedgerStatement['kind'] =>
  (['delete', 'insert', 'update'] as const).find((kind) => sql.startsWith(kind)) ?? 'select';

class LedgerStore {
  readonly statements: LedgerStatement[] = [];
  readonly tables: Map<string, LedgerRow[]>;

  constructor(tables: LedgerTables) {
    this.tables = new Map(Object.entries(tables).map(([name, rows]) => [name, [...rows]]));
  }

  private cell(item: string, table: string, row: LedgerRow | undefined): Cell {
    const groups = COLUMN.exec(item.replace(/ as "\w+"$/u, ''))?.groups;
    if (groups === undefined) {
      return expressionOf(item);
    }
    const owner = groups['table'] ?? table;
    const source = owner === table ? row : this.tables.get(owner)?.[0];
    return source?.[groups['column'] ?? ''] ?? null;
  }

  private returned(sql: string, table: string, rows: readonly LedgerRow[]) {
    const [, returning] = sql.split(' returning ');
    return returning === undefined
      ? []
      : rows.map((row) => positional(listItems(returning).map((item) => this.cell(item, table, row))));
  }

  private insert(sql: string, params: readonly unknown[], table: string) {
    const columns = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')'));
    const names = columns.split(', ').map((name) => name.replaceAll('"', ''));
    const tuples = sql.split(' values ')[1]?.split(' on conflict')[0]?.split(' returning ')[0];
    const held = this.tables.get(table) ?? [];
    if (tuples === undefined) {
      const row = Object.fromEntries(names.map((name) => [name, defaultOf(name)]));
      this.tables.set(table, [...held, row]);
      return this.returned(sql, table, [row]);
    }
    const rows = listItems(tuples).map((tuple): LedgerRow => {
      const values = listItems(tuple.slice(1, -1));
      return Object.fromEntries(
        names.map((name, index) => [name, parameterOf(values[index] ?? '', params) ?? defaultOf(name)]),
      );
    });
    this.tables.set(table, [...held, ...rows]);
    return this.returned(sql, table, rows);
  }

  private update(sql: string, params: readonly unknown[], table: string) {
    const assignments = sql.split(' set ')[1]?.split(' where ')[0] ?? '';
    const rows = (this.tables.get(table) ?? []).map((row): LedgerRow => {
      const changed = listItems(assignments).map((assignment) => {
        const [name = '', value = ''] = assignment.split(' = ');
        const column = name.replaceAll('"', '');
        return [column, value.endsWith(' + 1') ? Number(row[column] ?? 0) + 1 : (parameterOf(value, params) ?? null)];
      });
      return { ...row, ...Object.fromEntries(changed) };
    });
    this.tables.set(table, rows);
    return this.returned(sql, table, rows);
  }

  answer(sql: string, params: readonly unknown[]): readonly object[] {
    const kind = kindOf(sql);
    const table = kind === 'select' ? fromTable(sql) : mainTable(sql);
    const lock = / for (?<lock>no key update|update|key share|share)(?: of [^ ]+)?$/u.exec(sql)?.groups?.['lock'];
    this.statements.push(lock === undefined ? { kind, params, sql, table } : { kind, lock, params, sql, table });
    if (kind === 'insert') {
      return this.insert(sql, params, table);
    }
    if (kind === 'update') {
      return this.update(sql, params, table);
    }
    if (kind === 'delete') {
      return [];
    }
    const items = listItems(selectList(sql));
    const rows = (this.tables.get(table) ?? []).filter((row) => meets(sql, params, table, row));
    if (items.length === 1 && items[0]?.startsWith('count(') === true) {
      return [positional([String(rows.length)])];
    }
    return rows.map((row) => positional(items.map((item) => this.cell(item, table, row))));
  }
}

const enrollment = defineDatabaseIdentityEnrollment([]);

/** Runs `use` in one Tenant transaction over `tables` and answers its value with the statements it sent. */
export const recordStatements = <Value, Failure, Requirements>(
  tables: LedgerTables,
  use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.suspend(() => {
    const store = new LedgerStore(tables);
    return makeTestDatabase((statement, params) => {
      if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(statement)) {
        return Effect.succeed([]);
      }
      if (statement.startsWith('select current_user')) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: ledgerTenantId }]);
      }
      return Effect.sync(() => store.answer(statement, params));
    }).pipe(
      Effect.flatMap((database) =>
        database.transaction((transaction) =>
          installOperationalScope(transaction, ledgerScope, enrollment).pipe(Effect.flatMap(use)),
        ),
      ),
      Effect.map((value) => ({ statements: store.statements, tables: store.tables, value })),
    );
  });

/** `table` or `table lock` of every row lock a run asked for, in order. */
export const lockedRowsOf = (statements: readonly LedgerStatement[]): readonly string[] =>
  statements.flatMap(({ lock, table }) => (lock === undefined ? [] : [`${table} ${lock}`]));
