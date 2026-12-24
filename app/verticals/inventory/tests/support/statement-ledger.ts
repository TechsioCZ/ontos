import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Schema } from 'effect';

// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- The ledger is a test-owned scripted database entrypoint; expires: 2027-03-31.
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';

/*
 * Runs Inventory persistence against small in-memory tables and records every statement Drizzle sends, in order, with
 * the row lock it asks for. It evaluates the equality and list terms of a `where`, the column equalities of a join and
 * the values of an insert or update. It proves how many statements an operation sends and which rows it locks; what
 * PostgreSQL itself decides (triggers, constraints, lock waits) belongs to the integration tests.
 */

/** One stored value: a text, number, boolean or null, or parsed jsonb. */
export type LedgerCell = typeof Schema.Json.Type;
export type LedgerRow = Readonly<Record<string, LedgerCell>>;
export type LedgerTables = Readonly<Record<string, readonly LedgerRow[]>>;

export interface LedgerStatement {
  readonly kind: 'delete' | 'insert' | 'select' | 'update';
  /** The row lock the statement asks for, when it asks for one. */
  readonly lock?: string;
  readonly params: readonly LedgerCell[];
  readonly sql: string;
  readonly table: string;
}

export const LEDGER_INSTANT = '2026-11-21T08:00:00.000Z';
export const ledgerTenantId = '11111111-1111-4111-8111-111111111111';

export const ledgerScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '66666666-6666-4666-8666-666666666660',
    authContextRef: 'api-key:statement-ledger',
    authMethod: 'api_key',
    principalId: '22222222-2222-4222-8222-222222222220',
    tenantId: ledgerTenantId,
  }),
  correlationId: 'statement-ledger',
};

/** Splits `text` on `separator` wherever no parenthesis is open. */
const splitTopLevel = (text: string, separator: string): readonly string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '(') {
      depth += 1;
    } else if (text[index] === ')') {
      depth -= 1;
    } else if (depth === 0 && text.startsWith(separator, index)) {
      parts.push(text.slice(start, index));
      start = index + separator.length;
    }
  }
  return [...parts, text.slice(start)].map((part) => part.trim());
};

/** Drops every pair of parentheses that encloses the whole text. */
const withoutOuterParentheses = (text: string): string => {
  let inner = text.trim();
  while (inner.startsWith('(') && inner.endsWith(')')) {
    let depth = 0;
    const closing = inner.split('').findIndex((character) => {
      if (character === '(') {
        depth += 1;
      } else if (character === ')') {
        depth -= 1;
      }
      return depth === 0;
    });
    if (closing !== inner.length - 1) {
      return inner;
    }
    inner = inner.slice(1, -1).trim();
  }
  return inner;
};

const QUALIFIED = String.raw`"(?:inventory"\.")?(?<table>\w+)"\."(?<column>\w+)"`;
const COLUMN = new RegExp(`^${QUALIFIED}$`, 'u');
const EQUALITY = new RegExp(String.raw`^${QUALIFIED} = (?<value>\$\d+)$`, 'u');
const LIST = new RegExp(String.raw`^${QUALIFIED} in \((?<values>[$\d, ]+)\)$`, 'u');
const NULL_TERM = new RegExp(`^${QUALIFIED} is null$`, 'u');
const JOIN =
  / (?<how>left|inner) join "inventory"\."(?<table>\w+)" on (?<on>.*?)(?= (?:left|inner) join | where | limit | for |$)/gu;
const JOIN_TERM =
  /^"inventory"\."(?<leftTable>\w+)"\."(?<left>\w+)" = "inventory"\."(?<rightTable>\w+)"\."(?<right>\w+)"$/u;

const parameterAt = (text: string, params: readonly LedgerCell[]): LedgerCell =>
  params[Number(text.trim().slice(1)) - 1] ?? null;

const sameCell = (left: LedgerCell, right: LedgerCell): boolean =>
  left === right || computeCanonicalValueHash([left]) === computeCanonicalValueHash([right]);

type Joined = Readonly<Record<string, LedgerRow | undefined>>;

/** Conjunctions are evaluated term by term; an `or` or a comparison this ledger does not know holds. */
const termHolds = (text: string, params: readonly LedgerCell[], joined: Joined): boolean => {
  const term = withoutOuterParentheses(text);
  const conjuncts = splitTopLevel(term, ' and ');
  if (conjuncts.length > 1) {
    return conjuncts.every((conjunct) => termHolds(conjunct, params, joined));
  }
  const storedAt = (groups: Readonly<Record<string, string | undefined>>): LedgerCell =>
    joined[groups['table'] ?? '']?.[groups['column'] ?? ''] ?? null;
  const equality = EQUALITY.exec(term)?.groups;
  if (equality !== undefined) {
    return sameCell(storedAt(equality), parameterAt(equality['value'] ?? '', params));
  }
  const list = LIST.exec(term)?.groups;
  if (list !== undefined) {
    return (list['values'] ?? '').split(',').some((value) => sameCell(storedAt(list), parameterAt(value, params)));
  }
  const absent = NULL_TERM.exec(term)?.groups;
  return absent === undefined || storedAt(absent) === null;
};

const whereHolds = (sql: string, params: readonly LedgerCell[], joined: Joined): boolean => {
  const where =
    / where (?<where>.*?)(?= order by | limit | for (?:no key update|update|key share|share)| returning |$)/su.exec(sql)
      ?.groups?.['where'];
  return where === undefined || termHolds(where, params, joined);
};

const joinHolds = (on: string, joined: Joined): boolean =>
  splitTopLevel(withoutOuterParentheses(on), ' and ').every((term) => {
    const groups = JOIN_TERM.exec(withoutOuterParentheses(term))?.groups;
    return (
      groups === undefined ||
      sameCell(
        joined[groups['leftTable'] ?? '']?.[groups['left'] ?? ''] ?? null,
        joined[groups['rightTable'] ?? '']?.[groups['right'] ?? ''] ?? null,
      )
    );
  });

const positional = (cells: readonly LedgerCell[]) =>
  Object.fromEntries(cells.map((cell, index) => [String(index), cell]));

const cellOf = (item: string, table: string, joined: Joined): LedgerCell => {
  const plain = item.replace(/(?:::text)?(?: as "\w+")?$/u, '');
  const groups = COLUMN.exec(plain)?.groups;
  const column = groups?.['column'] ?? /^"(?<column>\w+)"$/u.exec(plain)?.groups?.['column'];
  return column === undefined ? null : (joined[groups?.['table'] ?? table]?.[column] ?? null);
};

const defaultOf = (column: string): LedgerCell => (column.endsWith('_at') ? LEDGER_INSTANT : null);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** Drizzle sends jsonb as text; PostgreSQL answers it parsed. */
const storedValue = (column: string, value: LedgerCell): LedgerCell =>
  Schema.is(Schema.String)(value) && (column.endsWith('_json') || column === 'catalog_selection')
    ? decodeJson(value)
    : value;

const returned = (sql: string, table: string, rows: readonly LedgerRow[]) => {
  const [, returning] = sql.split(' returning ');
  return returning === undefined
    ? []
    : rows.map((row) =>
        positional(splitTopLevel(returning, ', ').map((item) => cellOf(item, table, { [table]: row }))),
      );
};

/** Each main row with the first row every join of the statement finds for it, or nothing when an inner join has none. */
const joinedRow = (sql: string, main: Joined, rowsOf: (table: string) => readonly LedgerRow[]): Joined | undefined => {
  const joined = new Map(Object.entries(main));
  for (const { groups } of sql.matchAll(JOIN)) {
    const name = groups?.['table'] ?? '';
    const known = Object.fromEntries(joined);
    const other = rowsOf(name).find((candidate) => joinHolds(groups?.['on'] ?? '', { ...known, [name]: candidate }));
    if (other === undefined && groups?.['how'] === 'inner') {
      return undefined;
    }
    joined.set(name, other);
  }
  return Object.fromEntries(joined);
};

const STATEMENT_KINDS = ['insert', 'update', 'delete'] as const;
const decodeParameters = Schema.decodeUnknownSync(Schema.Array(Schema.Json));

const makeStore = (seed: LedgerTables) => {
  const statements: LedgerStatement[] = [];
  const tables = new Map(Object.entries(seed).map(([name, rows]) => [name, [...rows]]));
  const rowsOf = (table: string): readonly LedgerRow[] => tables.get(table) ?? [];

  const insert = (sql: string, params: readonly LedgerCell[], table: string) => {
    const [head = '', tail = ''] = sql.split(' values ');
    const columns = head
      .slice(head.indexOf('(') + 1, head.lastIndexOf(')'))
      .split(', ')
      .map((name) => name.replaceAll('"', ''));
    const [tuples = ''] = tail.split(/ on conflict | returning /u);
    const rows = splitTopLevel(tuples, ', ').map((tuple) => {
      const values = splitTopLevel(withoutOuterParentheses(tuple), ', ');
      return Object.fromEntries(
        columns.map((column, index) => {
          const value = values[index] ?? 'default';
          return [column, value.startsWith('$') ? storedValue(column, parameterAt(value, params)) : defaultOf(column)];
        }),
      );
    });
    tables.set(table, [...rowsOf(table), ...rows]);
    return returned(sql, table, rows);
  };

  const update = (sql: string, params: readonly LedgerCell[], table: string) => {
    const assignments = splitTopLevel(/ set (?<set>.*?) where /su.exec(sql)?.groups?.['set'] ?? '', ', ');
    const changed: LedgerRow[] = [];
    tables.set(
      table,
      rowsOf(table).map((row) => {
        if (!whereHolds(sql, params, { [table]: row })) {
          return row;
        }
        const next = {
          ...row,
          ...Object.fromEntries(
            assignments.map((assignment) => {
              const [name = '', value = ''] = assignment.split(' = ');
              return [name.replaceAll('"', ''), parameterAt(value, params)];
            }),
          ),
        };
        changed.push(next);
        return next;
      }),
    );
    return returned(sql, table, changed);
  };

  const select = (sql: string, params: readonly LedgerCell[], table: string) => {
    const [list = ''] = splitTopLevel(sql.slice('select '.length), ' from ');
    const items = splitTopLevel(list, ', ');
    const limit = / limit (?<limit>\$\d+)/u.exec(sql)?.groups?.['limit'];
    const found = rowsOf(table).flatMap((row) => {
      const joined = joinedRow(sql, { [table]: row }, rowsOf);
      return joined !== undefined && whereHolds(sql, params, joined)
        ? [positional(items.map((item) => cellOf(item, table, joined)))]
        : [];
    });
    return limit === undefined ? found : found.slice(0, Number(parameterAt(limit, params)));
  };

  const answer = (sql: string, params: readonly LedgerCell[]): readonly object[] => {
    const kind: LedgerStatement['kind'] = STATEMENT_KINDS.find((candidate) => sql.startsWith(candidate)) ?? 'select';
    const from = kind === 'select' ? splitTopLevel(sql, ' from ')[1] : sql;
    const table = /"inventory"\."(?<table>\w+)"/u.exec(from ?? '')?.groups?.['table'] ?? '';
    const lock = / for (?<lock>no key update|update|key share|share)(?: of .+)?$/u.exec(sql)?.groups?.['lock'];
    const statement = { kind, params, sql, table };
    statements.push(lock === undefined ? statement : { ...statement, lock });
    if (kind === 'insert') {
      return insert(sql, params, table);
    }
    if (kind === 'update') {
      return update(sql, params, table);
    }
    return kind === 'delete' ? [] : select(sql, params, table);
  };

  return { answer, rowsOf, statements };
};

const enrollment = defineDatabaseIdentityEnrollment([]);

/** Runs `use` in one Tenant transaction over `tables` and answers its value with the statements it sent. */
export const recordStatements = <Value, Failure, Requirements>(
  tables: LedgerTables,
  use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.suspend(() => {
    const store = makeStore(tables);
    return makeTestDatabase((statement, params) => {
      if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(statement)) {
        return Effect.succeed([]);
      }
      return statement.startsWith('select current_user')
        ? Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: ledgerTenantId }])
        : Effect.sync(() => store.answer(statement, decodeParameters(params)));
    }).pipe(
      Effect.flatMap((database) =>
        database.transaction((transaction) =>
          installOperationalScope(transaction, ledgerScope, enrollment).pipe(Effect.flatMap(use)),
        ),
      ),
      Effect.map((value) => ({ rowsOf: store.rowsOf, statements: store.statements, value })),
    );
  });

/** `table lock` of every row lock a run asked for, in order. */
export const lockedRowsOf = (statements: readonly LedgerStatement[]): readonly string[] =>
  statements.flatMap(({ lock, table }) => (lock === undefined ? [] : [`${table} ${lock}`]));
