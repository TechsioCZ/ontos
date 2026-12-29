import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import type {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Array as Arr, Context, Effect, FileSystem, Layer } from 'effect';
import { commerceOrderRelations } from '../../src/db/schema.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const numberingMigration = '20261219084759_order_numbers_and_invoices';
const migrations = new URL('../../drizzle/', import.meta.url).pathname;
const dollarQuote = '$'.repeat(2);

/** The statements of a migration file. The server takes one per call, and a dollar-quoted body keeps its semicolons. */
const statementsOf = (migration: string): readonly string[] => {
  const statements: string[] = [];
  let current = '';
  const uncommented = migration
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  for (const [position, part] of uncommented.split(dollarQuote).entries()) {
    const quoted = position % 2 === 1;
    current += position === 0 ? '' : dollarQuote;
    const [head = '', ...rest] = quoted ? [part] : part.split(';');
    current += head;
    for (const next of rest) {
      statements.push(current);
      current = next;
    }
  }
  return [...statements, current].filter((statement) => statement.trim() !== '');
};

const applyMigration = Effect.fn('OrderRecordsTest.applyMigration')(function* applyMigration(
  admin: PgClient.PgClient,
  folder: string,
) {
  const files = yield* FileSystem.FileSystem;
  const migration = yield* files.readFileString(`${migrations}${folder}/migration.sql`);
  yield* Effect.forEach(statementsOf(migration), (statement) => admin.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});

interface Clients {
  readonly makeTestDatabaseFromClient: typeof makeTestDatabaseFromClient;
  readonly makeTestPgClient: typeof makeTestPgClient;
}

const openDatabase = <E>(clients: Clients, beforeNumbering: (admin: PgClient.PgClient) => Effect.Effect<void, E>) =>
  Effect.gen(function* openOrderRecordsDatabase() {
    const sourceConnections = yield* loadDatabaseConnectionPair();
    const isolated = yield* makeIsolatedNativeDatabaseFixture({
      mode: 'empty',
      purpose: 'stabilization-1257-approval-fresh-proof',
      sourceConnections,
    });
    const admin = yield* clients.makeTestPgClient(isolated.connections.admin.connectionString);
    const client = yield* clients.makeTestPgClient(isolated.connections.runtime.connectionString);
    const files = yield* FileSystem.FileSystem;
    const folders = Arr.fromIterable(yield* files.readDirectory(migrations)).toSorted();
    yield* Effect.forEach(
      folders.filter((folder) => folder < numberingMigration),
      (folder) => applyMigration(admin, folder),
      { concurrency: 1, discard: true },
    );
    yield* beforeNumbering(admin);
    yield* Effect.forEach(
      folders.filter((folder) => folder >= numberingMigration),
      (folder) => applyMigration(admin, folder),
      { concurrency: 1, discard: true },
    );
    const database = yield* clients.makeTestDatabaseFromClient(client, commerceOrderRelations);
    return { admin, database };
  });

export const OrderRecordsDatabase =
  Context.Service<Effect.Success<ReturnType<typeof openDatabase>>>('OrderRecords.database');
export const orderRecordsLayer = <E = never>(
  clients: Clients,
  beforeNumbering: Parameters<typeof openDatabase<E>>[1] = () => Effect.void,
) =>
  Layer.effect(OrderRecordsDatabase, openDatabase(clients, beforeNumbering)).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );

/** One governed request: the runtime login, the scope installed, one transaction. */
export const inScope = <A, E, R>(
  scope: OperationalScope,
  work: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
) =>
  OrderRecordsDatabase.pipe(
    Effect.flatMap(({ database }) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope, ENROLLMENT).pipe(Effect.flatMap(work)),
      ),
    ),
  );
