import { Config, Effect, Layer, Redacted, Schema } from 'effect';

import { SecurityAlertDatabaseLive } from '../../apps/shell-super-app/api/auth/security-alerts/db/database.ts';
import { SECURITY_ALERT_IDENTITY } from '../../apps/shell-super-app/api/auth/security-alerts/login.ts';
import { CoreDatabaseLive } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseConfig } from '../../packages/core-runtime/src/db/config.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../../packages/core-runtime/src/db/pool-configuration.ts';

/** The application's own server and database, signed in to as the alert login and never as any other. */
const SecurityAlertDatabaseConfigLive = Layer.effect(
  DatabaseConfig,
  Effect.gen(function* securityAlertDatabaseConfig() {
    const password = yield* Config.Redacted('SECURITY_ALERT_DATABASE_PASSWORD');
    const application = yield* Config.schema(Schema.Redacted(Schema.URLFromString), 'DATABASE_URL');
    const url = new URL(Redacted.value(application));
    url.username = SECURITY_ALERT_IDENTITY.role;
    url.password = encodeURIComponent(Redacted.value(password));
    return { connectionString: url.href, expectedRole: SECURITY_ALERT_IDENTITY.role };
  }),
);

/** For the worker and the dry run. It opens on first use and refuses a session of any other role. */
export const SecurityAlertDatabaseOnOwnLoginLive = SecurityAlertDatabaseLive.pipe(
  Layer.provide(CoreDatabaseLive),
  Layer.provide([Layer.succeed(CoreDatabasePool, DATABASE_POOLS.workerPrivate), SecurityAlertDatabaseConfigLive]),
);
