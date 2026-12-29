import { DatabaseConnectionError } from '../../src/db/connection-error.ts';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Exit, Layer, Option, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { verifySessionRoleOnFirstUse } from '../../src/db/session-identity.ts';
import { scriptedPgClientLayer } from '../../src/testing/scripted-pg-client.ts';
import { testSqlConnection } from '../support/sql-connection.ts';

const refused = new SqlError({
  reason: new ConnectionError({
    cause: 'remaining connection slots are reserved for roles with the SUPERUSER attribute',
  }),
});

/** A server that refuses the first `refusals` connections, then answers as `role`; it records every statement. */
const scriptedServer = (refusals: number, role: string) =>
  Effect.gen(function* openServer() {
    let connections = 0;
    const statements: string[] = [];
    const acquirer = Effect.suspend(() => {
      connections += 1;
      return connections <= refusals
        ? Effect.fail(refused)
        : Effect.succeed(
            testSqlConnection((statement) => {
              statements.push(statement);
              return Effect.succeed(statement.includes('session_user') ? [{ role }] : [{ value: 1 }]);
            }),
          );
    });
    const services = yield* acquirer.pipe(scriptedPgClientLayer, Layer.provide(Reactivity.layer), Layer.build);
    return {
      client: verifySessionRoleOnFirstUse(Context.get(services, PgClient.PgClient), 'ontos_runtime'),
      connections: () => connections,
      statements,
    };
  });

it.effect('building the verified client opens no connection', () =>
  Effect.gen(function* buildWithoutConnection() {
    const server = yield* scriptedServer(0, 'ontos_runtime');
    expect(server.connections()).toBe(0);
    expect(server.statements).toEqual([]);
  }),
);

it.effect('the first use confirms the session role once before its statement runs', () =>
  Effect.gen(function* verifyOnFirstUse() {
    const server = yield* scriptedServer(0, 'ontos_runtime');
    yield* server.client.unsafe('select 1').values;
    yield* server.client.unsafe('select 2').values;
    expect(server.statements).toEqual(['select session_user::text as role', 'select 1', 'select 2']);
  }),
);

it.effect('a refused first connection fails only that use and the next use verifies again', () =>
  Effect.gen(function* refusedConnectionRecovers() {
    const server = yield* scriptedServer(1, 'ontos_runtime');
    const first = yield* Effect.exit(server.client.unsafe('select 1').values);
    const second = yield* Effect.exit(server.client.unsafe('select 1').values);
    expect(Exit.isFailure(first)).toBe(true);
    expect(Exit.isSuccess(second)).toBe(true);
    expect(server.statements).toEqual(['select session_user::text as role', 'select 1']);
  }),
);

it.effect('a session under another role runs no statement and fails as a connection error', () =>
  Effect.gen(function* foreignRoleIsRefused() {
    const server = yield* scriptedServer(0, 'party_registry_runtime');
    const exit = yield* Effect.exit(server.client.unsafe('select 1').values);
    const error = exit.pipe(Exit.findErrorOption, Option.getOrUndefined);
    expect(Schema.is(SqlError)(error)).toBe(true);
    expect(Schema.is(ConnectionError)(error?.reason)).toBe(true);
    expect(server.statements).toEqual(['select session_user::text as role']);
  }),
);

it.effect('every way of running a statement confirms the session role first', () =>
  Effect.gen(function* everyExecutionPathIsVerified() {
    const executions = {
      direct: (client: PgClient.PgClient) => client.unsafe('select 1'),
      raw: (client: PgClient.PgClient) => client.unsafe('select 1').raw,
      rawText: (client: PgClient.PgClient) => client.queryTextValues('select 1'),
      stream: (client: PgClient.PgClient) => Stream.runCollect(client.unsafe('select 1').stream),
      unprepared: (client: PgClient.PgClient) => client.unsafe('select 1').unprepared,
      values: (client: PgClient.PgClient) => client.unsafe('select 1').values,
      withoutTransform: (client: PgClient.PgClient) => client.unsafe('select 1').withoutTransform,
    };
    for (const [name, execute] of Object.entries(executions)) {
      const server = yield* scriptedServer(0, 'party_registry_runtime');
      const exit = yield* Effect.exit(execute(server.client));
      const error = exit.pipe(Exit.findErrorOption, Option.getOrUndefined);
      expect(Schema.is(SqlError)(error), name).toBe(true);
      expect(Schema.is(ConnectionError)(error?.reason), name).toBe(true);
      expect(Schema.is(Schema.instanceOf(DatabaseConnectionError))(error?.reason.cause), name).toBe(true);
      expect(server.statements, name).toEqual(['select session_user::text as role']);
    }
  }),
);
