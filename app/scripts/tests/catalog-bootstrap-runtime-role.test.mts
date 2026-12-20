import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';

import { DATABASE_IDENTITIES } from '../../database/identity-enrollment.ts';
import {
  scriptedPgClientLayer,
  testSqlConnection,
} from '../../packages/core-runtime/src/testing/scripted-pg-client.ts';
import { grantSharedRuntimeRole, legacySharedEntries } from '../postgres/runtime-role-bootstrap.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

it.effect('schema revocation overrides an otherwise active table exception', () =>
  Effect.gen(function* revokedSchemaWins() {
    const schema = 'commerce_market_catalog';
    const table = `${schema}.market_retirement_admissions`;
    const legacy = Option.getOrThrow(Option.fromUndefinedOr(legacySharedEntries[0]));
    const operations: string[] = [];
    const connection = testSqlConnection((sql, values) =>
      Effect.sync(() => {
        if (values.length > 0) {
          return [{ exists: values[0] === schema || values[0] === table }];
        }
        const statement = sql.replaceAll('"', '').toLowerCase();
        if (statement === `revoke all on schema ${schema} from ${legacy.identity.role}`) {
          operations.push('revoke schema');
        }
        if (statement.includes(`on table ${schema}.`)) {
          operations.push(statement.startsWith('grant ') ? 'grant table' : 'revoke table');
        }
        return [];
      }),
    );
    const client = yield* PgClient.PgClient.pipe(
      Effect.provide(scriptedPgClientLayer(Effect.succeed(connection))),
      Effect.provide(Reactivity.layer),
    );
    yield* grantSharedRuntimeRole(client, legacy);
    expect(operations).toContain('grant table');
    operations.length = 0;
    yield* grantSharedRuntimeRole(client, { ...legacy, revokedSchemas: [...legacy.revokedSchemas, schema] });
    expect(operations).toEqual(['revoke schema']);
  }),
);

const url = (user: string, password = 'fixture') => `postgres://${user}:${password}@127.0.0.1:1/catalog`;
const bootstrapScript = fileURLToPath(new URL('../postgres/bootstrap-runtime-role.mts', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
it.live(
  'the bootstrap CLI connects only once every enrolled login credential carries its password',
  () =>
    Effect.gen(function* bootstrapCliCredentials() {
      // Stop the child at the first client socket, before it can reach a database.
      const connectionAttempt = 73;
      const probe = `import { subscribe } from 'node:diagnostics_channel';
        subscribe('net.client.socket', () => process.exit(${connectionAttempt}));`;
      const run = (withoutPassword?: string) =>
        collectToolingProcess(
          ChildProcess.make(
            process.execPath,
            ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(probe)}`, bootstrapScript],
            {
              cwd: appRoot,
              env: Object.fromEntries<string>([
                ['DATABASE_ADMIN_URL', url('admin')] as const,
                ['DATABASE_LOGIN_ROLE_POLICY', 'reconcile'] as const,
                ...DATABASE_IDENTITIES.map(({ id, role, urlKey }): [string, string] => [
                  urlKey,
                  url(role, id === withoutPassword ? '' : 'fixture'),
                ]),
              ]),
              extendEnv: false,
              stderr: 'pipe',
              stdin: 'ignore',
              stdout: 'pipe',
            },
          ),
        ).pipe(Effect.scoped);

      const missingPassword = yield* run('party_registry_request');
      expect(missingPassword.status).toBe(1);
      const complete = yield* run();
      expect(complete.status).toBe(connectionAttempt);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
