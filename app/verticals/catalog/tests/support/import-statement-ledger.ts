import {
  ActionAuthorizationPreflightDatabaseLive,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { DatabaseClock } from '@app/core-runtime/testing/reads';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { CatalogItemSavepointsLive } from '../../src/services/catalog-item-savepoints.service.ts';

// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- The ledger answers for the scripted test driver itself; no owning Layer exists for it. expires: 2027-03-31.
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';

/*
 * Runs a Catalog write or read against small in-memory tables and records every statement Drizzle sends, in order,
 * with the row lock it asks for. It answers only what the product import's statements ask: equalities and lists on the
 * main table, inserted and updated values, and the first matching row of a joined table. It proves how many statements an
 * operation sends and which rows it asks to lock; what PostgreSQL answers is proved by the integration tests.
 */

/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, typescript/no-base-to-string, typescript/no-unsafe-type-assertion -- The ledger holds rows of any Catalog table by column name, and compares them to the scalar parameters Drizzle sends as PostgreSQL would, by their text. expires: 2027-03-31. */

type Cell = string | number | boolean | null | readonly string[] | object;
export type LedgerRow = Readonly<Record<string, Cell>>;
export type LedgerTables = Readonly<Record<string, readonly LedgerRow[]>>;

export interface LedgerStatement {
  readonly kind: 'delete' | 'insert' | 'select' | 'update';
  /** The lock a statement asks for on its own rows. */
  readonly lock: string | undefined;
  /** `table lock` of everything the statement asks to lock, in the order it locks it. */
  readonly lockSteps: readonly string[];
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
  const value = index === undefined ? undefined : (params[Number(index) - 1] as Cell);
  // Drizzle sends an empty list as PostgreSQL writes one.
  return value === '{}' ? [] : value;
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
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

/** The unique keys of the SKU reservations, which decide an assignment: a code once, and one CURRENT code a Variant. */
const reservationKeysOf = (row: LedgerRow): readonly string[] => [
  `code ${String(row['normalized_code'])}`,
  ...(row['state'] === 'CURRENT' && (row['package_definition_id'] ?? null) === null
    ? [`variant ${String(row['variant_id'])}`]
    : []),
];
/** The rows an `on conflict do nothing` insert adds beside the held ones. */
const withoutConflicts = (table: string, held: readonly LedgerRow[], rows: readonly LedgerRow[]) => {
  if (table !== 'commercial_sku_reservations') {
    return rows;
  }
  const taken = new Set(held.flatMap(reservationKeysOf));
  return rows.filter((row) => !reservationKeysOf(row).some((key) => taken.has(key)));
};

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

/** The rows one result row is made of, by the name its columns are selected under. */
type Joined = ReadonlyMap<string, LedgerRow | undefined>;
interface JoinStep {
  readonly alias: string;
  readonly condition: string;
  readonly table: string;
}
const NAMED_COLUMN = /^"(?:catalog"\.")?(?<owner>\w+)"\."(?<column>\w+)"$/u;
const JOIN_KEYS = /"(?<table>\w+)"\."(?<column>\w+)" = "(?:catalog"\.")?(?<other>\w+)"\."(?<otherColumn>\w+)"/gu;

/** The steps of a statement that locks one table after another, each naming the row the step before it locked. */
const lockingSteps = (sql: string): readonly (JoinStep & { readonly lock: string })[] =>
  sql.includes(' left join lateral ')
    ? sql.split(/ left join lateral | from (?=\(select )/u).flatMap((step) => {
        const { alias, condition, lock, table } =
          / from "catalog"\."(?<table>\w+)" where (?<condition>.*) for (?<lock>share|update)\) "(?<alias>\w+)"/u.exec(
            step,
          )?.groups ?? {};
        return alias === undefined || condition === undefined || lock === undefined || table === undefined
          ? []
          : [{ alias, condition, lock, table }];
      })
    : [];

const leftJoins = (sql: string): readonly JoinStep[] =>
  [
    ...sql.matchAll(/ left join "catalog"\."(?<table>\w+)" on (?<condition>.*?)(?= (?:left|inner) join | where |$)/gu),
  ].flatMap(({ groups }) => {
    const { condition, table } = groups ?? {};
    return condition === undefined || table === undefined ? [] : [{ alias: table, condition, table }];
  });

/** The names of the families a statement answers as one object of lists, or none for any other statement. */
const familiesOf = (sql: string, params: readonly unknown[]): readonly string[] =>
  sql.includes(' as selection_facts')
    ? [...sql.matchAll(/(?<name>\$\d+)::text, coalesce\(/gu)].map(({ groups }) =>
        String(parameterOf(groups?.['name'] ?? '', params)),
      )
    : [];

const positional = (cells: readonly Cell[]) => Object.fromEntries(cells.map((cell, index) => [String(index), cell]));

/** An expression of a select list: aggregates find nothing, a staff entry revision is the raised one. */
const expressionOf = (text: string): Cell => (text.includes('jsonb_agg') ? [] : '2');

const PRODUCT_OF_VARIANT = /"product_id" = \(select .*"variant_id" = (?<id>\$\d+)/u;

const kindOf = (sql: string): LedgerStatement['kind'] =>
  (['delete', 'insert', 'update'] as const).find((kind) => sql.startsWith(kind)) ?? 'select';

class LedgerStore {
  /** Every savepoint, release and rollback sent, in order. */
  readonly controls: string[] = [];
  clockReads = 0;
  readonly statements: LedgerStatement[] = [];
  /** Whether a statement failed since the last rollback: PostgreSQL then refuses every other one. */
  private aborted = false;
  private readonly savepoints: { readonly name: string; readonly tables: ReadonlyMap<string, LedgerRow[]> }[] = [];
  readonly tables: Map<string, LedgerRow[]>;

  constructor(tables: LedgerTables) {
    this.tables = new Map(Object.entries(tables).map(([name, rows]) => [name, [...rows]]));
  }

  /** Core's question for the clock of the database, answered by the clock of the test. */
  readonly askClock = () =>
    DateTime.now.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          this.clockReads += 1;
        }),
      ),
    );

  /** Records a statement PostgreSQL fails, which ends everything up to the next rollback. */
  refuse(sql: string, params: readonly unknown[]) {
    this.answer(sql, params);
    this.aborted = true;
  }

  get isAborted() {
    return this.aborted;
  }

  /** Keeps, takes back or forgets the rows written since a savepoint, as PostgreSQL does for the newest of its name. */
  control(statement: string) {
    const name = statement.split(' ').at(-1) ?? '';
    this.controls.push(statement);
    if (/^savepoint /iu.test(statement)) {
      this.savepoints.push({ name, tables: new Map([...this.tables].map(([table, rows]) => [table, [...rows]])) });
      return;
    }
    const at = this.savepoints.findLastIndex((savepoint) => savepoint.name === name);
    const held = this.savepoints[at];
    if (held === undefined) {
      throw new Error(`No savepoint ${name}`);
    }
    const rollsBack = /^rollback /iu.test(statement);
    this.savepoints.length = rollsBack ? at + 1 : at;
    if (rollsBack) {
      this.aborted = false;
      this.tables.clear();
      for (const [table, rows] of held.tables) {
        this.tables.set(table, [...rows]);
      }
    }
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

  /** Joins to `row` the first row of each later table whose keys equal those of the rows joined before it. */
  private join(alias: string, row: LedgerRow, steps: readonly JoinStep[], params: readonly unknown[]): Joined {
    const joined = new Map<string, LedgerRow | undefined>([[alias, row]]);
    for (const step of steps) {
      const keys = [...step.condition.matchAll(JOIN_KEYS)].map(({ groups }) => ({
        column: groups?.['column'] ?? '',
        value: joined.get(groups?.['other'] ?? '')?.[groups?.['otherColumn'] ?? ''] ?? null,
      }));
      const match = (this.tables.get(step.table) ?? []).find(
        (candidate) =>
          keys.every(({ column, value }) => value !== null && candidate[column] === value) &&
          meets(` where ${step.condition}`, params, step.table, candidate),
      );
      joined.set(step.alias, match);
    }
    return joined;
  }

  private joinedCell(item: string, table: string, rows: Joined): Cell {
    const { column = '', owner = '' } = NAMED_COLUMN.exec(item.replace(/::text$/u, ''))?.groups ?? {};
    return rows.has(owner) ? (rows.get(owner)?.[column] ?? null) : this.cell(item, table, rows.get(table));
  }

  /** Whether a statement that asks for the Product of a Variant asks for this row; any other statement may. */
  private isAskedParent(sql: string, params: readonly unknown[], row: LedgerRow): boolean {
    const id = PRODUCT_OF_VARIANT.exec(sql)?.groups?.['id'];
    return (
      id === undefined ||
      (this.tables.get('product_variants') ?? []).some(
        (variant) => variant['variant_id'] === parameterOf(id, params) && variant['product_id'] === row['product_id'],
      )
    );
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
    const stated = listItems(tuples).map((tuple): LedgerRow => {
      const values = listItems(tuple.slice(1, -1));
      return Object.fromEntries(
        names.map((name, index) => {
          const value = parameterOf(values[index] ?? '', params);
          // A jsonb value goes in as its text and comes back decoded; only the kept result of an Action is read again.
          return [name, (name === 'encoded_result' ? decodeJson(value) : value) ?? defaultOf(name)];
        }),
      );
    });
    const rows = sql.includes(' on conflict do nothing') ? withoutConflicts(table, held, stated) : stated;
    this.tables.set(table, [...held, ...rows]);
    return this.returned(sql, table, rows);
  }

  private update(sql: string, params: readonly unknown[], table: string) {
    const assignments = sql.split(' set ')[1]?.split(' where ')[0] ?? '';
    const held = this.tables.get(table) ?? [];
    const updated = new Map<LedgerRow, LedgerRow>();
    for (const row of held.filter((candidate) => meets(sql, params, table, candidate))) {
      const changed = listItems(assignments).map((assignment) => {
        const [name = '', value = ''] = assignment.split(' = ');
        const column = name.replaceAll('"', '');
        return [column, value.endsWith(' + 1') ? Number(row[column] ?? 0) + 1 : (parameterOf(value, params) ?? null)];
      });
      updated.set(row, { ...row, ...Object.fromEntries(changed) });
    }
    this.tables.set(
      table,
      held.map((row) => updated.get(row) ?? row),
    );
    return this.returned(sql, table, [...updated.values()]);
  }

  answer(sql: string, params: readonly unknown[]): readonly object[] {
    const kind = kindOf(sql);
    const table = kind === 'select' ? fromTable(sql) : mainTable(sql);
    const lock = / for (?<lock>no key update|update|key share|share)(?: of [^ ]+)?$/u.exec(sql)?.groups?.['lock'];
    const steps = lockingSteps(sql);
    const locks = steps.map((step) => `${step.table} ${step.lock}`);
    this.statements.push({
      kind,
      lock,
      lockSteps: lock === undefined ? locks : [`${table} ${lock}`],
      params,
      sql,
      table,
    });
    if (kind === 'insert') {
      return this.insert(sql, params, table);
    }
    if (kind === 'update') {
      return this.update(sql, params, table);
    }
    if (kind === 'delete') {
      return [];
    }
    const families = familiesOf(sql, params);
    if (families.length > 0) {
      // The cards have no values, axes, units or decisions, so every family is read and found empty.
      return [positional([Object.fromEntries(families.map((family) => [family, []]))])];
    }
    const items = listItems(selectList(sql));
    const [first, ...later] = steps;
    if (first !== undefined) {
      return (this.tables.get(first.table) ?? [])
        .filter((row) => meets(` where ${first.condition}`, params, first.table, row))
        .map((row) => this.join(first.alias, row, later, params))
        .map((rows) => positional(items.map((item) => this.joinedCell(item, first.table, rows))));
    }
    const rows = (this.tables.get(table) ?? []).filter(
      (row) => this.isAskedParent(sql, params, row) && meets(sql, params, table, row),
    );
    if (items.length === 1 && items[0]?.startsWith('count(') === true) {
      return [positional([String(rows.length)])];
    }
    const joins = leftJoins(sql);
    return rows
      .map((row) => this.join(table, row, joins, params))
      .map((joined) =>
        positional(
          // A page joined to its keys carries the total of the feed in each of its rows.
          items.map((item) => (item === '"paged"."total"' ? rows.length : this.joinedCell(item, table, joined))),
        ),
      );
  }
}

const enrollment = defineDatabaseIdentityEnrollment([]);

const failedWith = (code: string) =>
  Effect.fail(new SqlError({ reason: new UnknownError({ cause: Object.assign(new Error('failed'), { code }) }) }));

/**
 * Runs `use` in one Tenant transaction over `tables` and answers its value with the statements it sent. Bulk items run
 * in the savepoints of the production service, on that transaction. A statement `fails` names is refused.
 */
export const recordCall = <Value, Failure, Requirements>(
  tables: LedgerTables,
  use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  fails: (sql: string) => boolean = () => false,
) =>
  Effect.suspend(() => {
    const store = new LedgerStore(tables);
    return makeTestDatabase((statement, params) => {
      if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(statement)) {
        return Effect.succeed([]);
      }
      if (/^(?:savepoint|release savepoint|rollback to savepoint) /iu.test(statement)) {
        return store.isAborted && !/^rollback /iu.test(statement)
          ? failedWith('25P02')
          : Effect.sync(() => store.control(statement)).pipe(Effect.as([]));
      }
      if (statement.startsWith('select current_user')) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: ledgerTenantId }]);
      }
      if (store.isAborted) {
        return failedWith('25P02');
      }
      if (fails(statement)) {
        store.refuse(statement, params);
        return failedWith('57014');
      }
      return Effect.sync(() => store.answer(statement, params));
    }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* callIn(database) {
          const savepoints = yield* Layer.build(
            CatalogItemSavepointsLive.pipe(
              Layer.provide(ActionAuthorizationPreflightDatabaseLive),
              Layer.provide(Layer.succeed(CoreDatabase, { executor: database })),
              Layer.provide(makeDatabaseIdentityEnrollmentLive(enrollment)),
            ),
          );
          return yield* database.transaction((transaction) =>
            installOperationalScope(transaction, ledgerScope, enrollment).pipe(
              Effect.flatMap(use),
              Effect.provideContext(savepoints.pipe(Context.add(DatabaseClock, store.askClock))),
            ),
          );
        }, Effect.scoped),
      ),
      Effect.map((value) => ({
        clockReads: store.clockReads,
        controls: store.controls,
        statements: store.statements,
        tables: store.tables,
        value,
      })),
    );
  });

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
  statements.flatMap(({ lockSteps }) => lockSteps);
