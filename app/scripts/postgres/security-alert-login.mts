/// <reference types="node" />
import { Cause, Config, Console, Effect, Option, Redacted } from 'effect';

import {
  SECURITY_ALERT_GRANTS,
  SECURITY_ALERT_IDENTITY,
} from '../../apps/shell-super-app/api/auth/security-alerts/login.ts';
import { loadAdministrativeDatabaseConnection } from '../../packages/core-runtime/src/db/config.ts';
import { databaseRoleSettings } from '../../packages/core-runtime/src/db/database-identities.ts';
import type { DatabaseRoleGrantManifestEntry } from './database-role-manifest.mts';
import {
  assertExplicitRole,
  assertLoginRole,
  bootstrapFailure,
  connectAdmin,
  grantExplicitRole,
  resetLoginRole,
} from './runtime-role-bootstrap.mts';

/*
 * The optional login of the security alerts. The migrator runs this after every mandatory role and migration. It never
 * fails its caller: an alert that cannot be raised must not stop a release. Without alerts no login is made, and with
 * alerts but without a working login they stay off; the worker uses no other login in its place.
 */
const entry = {
  databaseTemporary: false,
  grants: SECURITY_ALERT_GRANTS,
  identity: SECURITY_ALERT_IDENTITY,
  kind: 'explicit',
  roleSettings: databaseRoleSettings(SECURITY_ALERT_IDENTITY),
} satisfies DatabaseRoleGrantManifestEntry;

/** Creates the login or gives it the configured password again, and its exact rights, all or nothing. */
export const provisionSecurityAlertLogin = Effect.fn('SecurityAlertLogin.provision')(function* provision(
  password: Redacted.Redacted,
) {
  const admin = yield* loadAdministrativeDatabaseConnection();
  const client = yield* connectAdmin(Redacted.make(admin.connectionString));
  yield* Effect.gen(function* applySecurityAlertLogin() {
    // Role and grant changes meet no long lock here; a release must not wait if that ever changes.
    yield* client.unsafe("set local lock_timeout = '2s'");
    yield* client.unsafe("set local statement_timeout = '10s'");
    yield* resetLoginRole(client, admin.database, entry, { kind: 'password', password });
    const { role } = SECURITY_ALERT_IDENTITY;
    yield* client.unsafe(`revoke all on all tables in schema auth from ${role}`);
    yield* client.unsafe(`revoke all on all functions in schema auth from ${role}`);
    yield* grantExplicitRole(client, entry);
    yield* assertLoginRole(client, entry);
    yield* assertExplicitRole(client, entry);
  }).pipe(client.withTransaction);
}, Effect.scoped);

/** A login whose rights could not be proved must not go on reading with the ones it had. */
const closeLogin = Effect.gen(function* closeLogin() {
  const admin = yield* loadAdministrativeDatabaseConnection();
  const client = yield* connectAdmin(Redacted.make(admin.connectionString));
  const { role } = SECURITY_ALERT_IDENTITY;
  yield* client.unsafe(
    `do $$ begin if exists (select from pg_catalog.pg_roles where rolname = '${role}') then alter role ${role} nologin; end if; end $$`,
  );
}).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.ignore);

const PASSWORD = 'SECURITY_ALERT_DATABASE_PASSWORD';
const alertsOff = (reason: string) =>
  Console.error(
    `[security-alerts] ERROR: ALERTS ARE ON BUT STAY OFF: ${reason}. Nobody is warned about stolen accounts or data leaks. The release continues`,
  );

const reconcile = Effect.gen(function* reconcile() {
  if (!(yield* Config.Boolean('ONTOS_SECURITY_ALERTS_ENABLED').pipe(Config.withDefault(false)))) {
    return yield* Console.log(
      `[security-alerts] off (ONTOS_SECURITY_ALERTS_ENABLED is not true); the login ${SECURITY_ALERT_IDENTITY.role} is not needed and was not checked`,
    );
  }
  const password = yield* Config.option(Config.Redacted(PASSWORD));
  if (Option.isNone(password) || Redacted.value(password.value).trim() === '') {
    return yield* alertsOff(`${PASSWORD} is not set, so there is no login ${SECURITY_ALERT_IDENTITY.role}`);
  }
  return yield* provisionSecurityAlertLogin(password.value).pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () => Effect.fail(bootstrapFailure('the database did not answer in time')),
    }),
    Effect.tapCause(() => closeLogin),
    Effect.andThen(Console.log(`[security-alerts] login ${SECURITY_ALERT_IDENTITY.role} ready with its exact rights`)),
    Effect.catchTags({
      DatabaseConfigError: ({ reason }) => alertsOff(reason),
      RuntimeRoleBootstrapError: ({ reason }) => alertsOff(reason),
    }),
  );
});

export const reconcileSecurityAlertLogin = reconcile.pipe(
  Effect.catchCause((cause) =>
    // A stopping container ends the migrator; anything else ends only the alerts. Driver text can carry the password.
    Cause.hasInterrupts(cause) ? Effect.interrupt : alertsOff('a setting or the login could not be prepared'),
  ),
);
