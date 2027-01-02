import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Effect, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { loadAdministrativeDatabaseConnection } from '../../packages/core-runtime/src/db/config.ts';
import { reconcileSecurityAlertLogin } from '../postgres/security-alert-login.mts';

it.live('never fails a release, and leaves no usable login it could not prove', () =>
  Effect.gen(function* optionalLogin() {
    const connection = yield* loadAdministrativeDatabaseConnection();
    const reactivity = yield* Reactivity.make;
    const admin = yield* PgClient.makeClient({ url: Redacted.make(connection.connectionString) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
    const drop = admin
      .unsafe(
        `do $$ begin if exists (select from pg_roles where rolname = 'security_alert_worker') then
           drop owned by security_alert_worker; drop role security_alert_worker; end if; end $$`,
      )
      .pipe(Effect.orDie);
    yield* drop;
    yield* Effect.addFinalizer(() => drop);
    const release = Effect.fnUntraced(function* release(settings: Readonly<Record<string, string>>) {
      const provider = ConfigProvider.fromUnknown(
        { DATABASE_ADMIN_URL: connection.connectionString, ...settings },
        { preserveEmptyStrings: true },
      );
      yield* reconcileSecurityAlertLogin.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.provideService(Reactivity.Reactivity, reactivity),
      );
      const [role] = yield* admin.unsafe<{ login: boolean }>(
        "select rolcanlogin as login from pg_roles where rolname = 'security_alert_worker'",
      );
      return role?.login;
    });
    const on = { ONTOS_SECURITY_ALERTS_ENABLED: 'true' };
    const configured = { ...on, SECURITY_ALERT_DATABASE_PASSWORD: 'p@ss/w:rd?1' };
    expect(yield* release({})).toBeUndefined();
    expect(yield* release({ ONTOS_SECURITY_ALERTS_ENABLED: 'perhaps' })).toBeUndefined();
    expect(yield* release(on)).toBeUndefined();
    expect(yield* release({ ...on, SECURITY_ALERT_DATABASE_PASSWORD: '' })).toBeUndefined();
    expect(yield* release(configured)).toBe(true);
    expect(yield* release({})).toBe(true);
    // A right outside its manifest, here an object of its own, closes the login until it is repaired.
    yield* admin.unsafe('create table auth.foreign_to_alerts ()');
    yield* admin.unsafe('alter table auth.foreign_to_alerts owner to security_alert_worker');
    expect(yield* release(configured)).toBe(false);
    yield* admin.unsafe('drop table auth.foreign_to_alerts');
    expect(yield* release(configured)).toBe(true);
  }).pipe(Effect.scoped),
);
