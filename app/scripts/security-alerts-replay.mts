#!/usr/bin/env node
/**
 * The dry run of the security alerts: judges the evidence of a past range with the live rules and limits, and prints
 * the alerts it would have raised. It writes nothing and sends nothing. Limits come from the same ONTOS_SECURITY_ALERT_*
 * settings as the worker's, so a candidate value is tried by setting it for one run.
 *
 *   pnpm security-alerts:replay --from 2027-01-01T00:00:00Z --to 2027-01-08T00:00:00Z
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, DateTime, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import {
  securityAlertFollowUp,
  securityAlertThresholds,
} from '../apps/shell-super-app/api/auth/security-alerts/configuration.ts';
import { replayLines, replaySecurityAlerts } from '../apps/shell-super-app/api/auth/security-alerts/replay.ts';
import { SecurityAlertDatabaseOnOwnLoginLive } from './postgres/security-alert-database.mts';

const replay = Command.make(
  'security-alerts-replay',
  {
    from: Flag.String('from').pipe(Flag.withSchema(Schema.DateTimeUtcFromString)),
    to: Flag.String('to').pipe(Flag.withSchema(Schema.DateTimeUtcFromString)),
  },
  Effect.fn('SecurityAlertsReplay.run')(function* run({ from, to }) {
    const limits = yield* securityAlertThresholds;
    const followUp = yield* securityAlertFollowUp;
    const database = yield* Layer.build(SecurityAlertDatabaseOnOwnLoginLive);
    const range = { since: DateTime.toEpochMillis(from), until: DateTime.toEpochMillis(to) };
    const lines = yield* replaySecurityAlerts(range, limits).pipe(
      Effect.flatMap((alerts) => replayLines(alerts, { followUp })),
      Effect.provideContext(database),
    );
    yield* Console.log(lines.join('\n'));
  }, Effect.scoped),
);

const main = Command.run({ version: '1.0.0' })(replay);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
