import { CoreDatabase } from '@app/core-runtime/db/client';
import { Context, Effect, Layer } from 'effect';

export type SecurityAlertExecutor = (typeof CoreDatabase)['Service']['executor'];

/**
 * The evidence and the alerts, under the alert worker's own login. A separate service, so that no other program of the
 * same process can be handed this login, nor the alert worker another one.
 */
export class SecurityAlertDatabase extends Context.Service<SecurityAlertDatabase, SecurityAlertExecutor>()(
  '@app/shell-super-app/api/auth/security-alerts/db/database/SecurityAlertDatabase',
) {}

/** The composition root provides a database on the login of `SECURITY_ALERT_WORKER_IDENTITY`. */
export const SecurityAlertDatabaseLive = Layer.effect(
  SecurityAlertDatabase,
  CoreDatabase.pipe(Effect.map(({ executor }) => executor)),
);
