import { NodeCrypto } from '@effect/platform-node';
import { Config, Console, Context, Duration, Effect, Exit, Layer, Option, Ref, Schema } from 'effect';

import {
  securityAlertFollowUp,
  securityAlertThresholds,
} from '../../apps/shell-super-app/api/auth/security-alerts/configuration.ts';
import { SecurityAlertMailer } from '../../apps/shell-super-app/api/auth/security-alerts/mailer.ts';
import { runSecurityAlerts } from '../../apps/shell-super-app/api/auth/security-alerts/worker.ts';
import { observeRuntimeJob } from '../../packages/core-runtime/src/observability/runtime-jobs.ts';
import { SecurityAlertDatabaseOnOwnLoginLive } from '../postgres/security-alert-database.mts';
import { SecurityAlertMailerLive } from './security-alert-mailer.mts';

/*
 * The security alert worker of the Outbox host. It judges the sign-in and data access evidence every two minutes under
 * its own login, which reads evidence and writes only alerts, and mails one configured recipient. Off unless
 * ONTOS_SECURITY_ALERTS_ENABLED is true. It never blocks an account, ends a session or stops its host (docs/architecture/SECURITY_ALERTS.md).
 */
const positive = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const settings = Config.all({
  delivery: Config.all({
    emailsPerHour: Config.schema(positive, 'ONTOS_SECURITY_ALERT_EMAILS_PER_HOUR').pipe(Config.withDefault(6)),
    followUp: securityAlertFollowUp,
    settle: Config.Duration('ONTOS_SECURITY_ALERT_SETTLE').pipe(Config.withDefault(Duration.minutes(2))),
  }).pipe(
    // A third of the hour's e-mails waits for critical incidents.
    Config.map((delivery) => ({ ...delivery, reservedForCritical: Math.floor(delivery.emailsPerHour / 3) })),
  ),
  interval: Config.Duration('ONTOS_SECURITY_ALERT_INTERVAL').pipe(Config.withDefault(Duration.minutes(2))),
  limits: securityAlertThresholds,
  restartLookback: Config.Duration('ONTOS_SECURITY_ALERT_RESTART_LOOKBACK').pipe(
    Config.withDefault(Duration.hours(24)),
  ),
});

// The host Scope interrupts this wait and clears its timer; idle work must not keep the process alive.
const wait = (duration: Duration.Duration): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const timer = setTimeout(() => resume(Effect.void), Duration.toMillis(duration));
    timer.unref();
    return Effect.sync(() => clearTimeout(timer));
  });

/** At the default interval the same failure is reported once an hour. */
const FAILURES_PER_REPORT = 30;

const RECIPIENT_STATES = {
  configured: 'alerts go to the configured recipient',
  invalid: 'ONTOS_SECURITY_ALERT_RECIPIENT must be exactly one e-mail address; alerts are recorded, nothing is sent',
  missing: 'ONTOS_SECURITY_ALERT_RECIPIENT is not set; alerts are recorded, nothing is sent',
};

const SecurityAlertsLive = Layer.merge(
  SecurityAlertDatabaseOnOwnLoginLive,
  SecurityAlertMailerLive.pipe(Layer.provide(NodeCrypto.layer)),
);

const judgeForever = Effect.gen(function* securityAlerts() {
  const { interval, ...worker } = yield* settings;
  const services = yield* Layer.build(SecurityAlertsLive);
  const judgedUntil = yield* Ref.make(Option.none<number>());
  const recipient = RECIPIENT_STATES[Context.get(services, SecurityAlertMailer).recipient];
  yield* Console.log(`[security-alerts] on; ${recipient}`);
  let failures = 0;
  for (;;) {
    const judged = yield* runSecurityAlerts(judgedUntil, worker).pipe(
      Effect.provideContext(services),
      observeRuntimeJob('security-alerts'),
      Effect.exit,
    );
    if (Exit.isSuccess(judged)) {
      failures = 0;
      if (judged.value.length > 0) {
        yield* Console.log(`[security-alerts] raised ${judged.value.map(({ rule }) => rule).join(', ')}`);
      }
    } else {
      failures += 1;
    }
    if (failures % FAILURES_PER_REPORT === 1) {
      yield* Console.error(
        '[security-alerts] ERROR: ALERTS ARE ON BUT CANNOT RUN: the evidence could not be read with the login security_alert_worker. Nobody is warned. The host continues and tries again',
      );
    }
    yield* wait(interval);
  }
});

export const startSecurityAlerts = () =>
  Config.Boolean('ONTOS_SECURITY_ALERTS_ENABLED').pipe(
    Config.withDefault(false),
    Effect.flatMap((enabled) =>
      enabled ? judgeForever : Console.log('[security-alerts] off (ONTOS_SECURITY_ALERTS_ENABLED is not true)'),
    ),
    Effect.catchCause(() =>
      Console.error(
        '[security-alerts] ERROR: ALERTS STAY OFF: a setting or SECURITY_ALERT_DATABASE_PASSWORD is missing or invalid. The host continues without alerts',
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
    Effect.asVoid,
  );
