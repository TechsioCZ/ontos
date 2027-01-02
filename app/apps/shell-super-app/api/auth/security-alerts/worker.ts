import { Clock, Duration, Effect, Option, Ref } from 'effect';

import type { SecurityAlertDelivery, SecurityAlertThresholds } from './configuration.ts';
import { describeFindings, observeSecurity, readAccountNames } from './db/evidence.ts';
import type { SecurityRange } from './db/evidence.ts';
import { SecurityAlertMailer } from './mailer.ts';
import { accountsIn, securityAlertMessage } from './message.ts';
import { SecurityAlertNotSent } from './not-sent-error.ts';
import { judgeSecurity } from './rules.ts';
import { claimEmail, confirmEmail, raiseAlerts, withholdAlerts } from './db/store.ts';
import type { ClaimedEmail } from './db/store.ts';

/** What looked wrong in one range. The live worker and the dry run share it, and it writes nothing. */
export const findSuspicions = Effect.fn('SecurityAlerts.find')(function* find(
  range: SecurityRange,
  limits: SecurityAlertThresholds,
) {
  const observed = yield* observeSecurity(range, limits);
  return yield* describeFindings(judgeSecurity(observed, limits, range.since), limits);
});

/** A failed e-mail stays claimed and is tried again later, in this process or the next. */
const sendEmail = Effect.fn('SecurityAlerts.send')(function* send(email: ClaimedEmail) {
  const mailer = yield* SecurityAlertMailer;
  const names = yield* readAccountNames(accountsIn(email.alerts));
  yield* mailer.send(email.deliveryId, securityAlertMessage(email, names)).pipe(
    Effect.timeoutOrElse({
      duration: '1 minute',
      orElse: () => Effect.fail(new SecurityAlertNotSent({ reason: 'timeout' })),
    }),
    Effect.matchEffect({
      onFailure: ({ reason }) =>
        Effect.logError('Security alert e-mail was not sent and will be retried').pipe(Effect.annotateLogs({ reason })),
      onSuccess: () => Clock.currentTimeMillis.pipe(Effect.flatMap((now) => confirmEmail(email.deliveryId, now))),
    }),
  );
});

/** Sends the next e-mail that is due; false when there is none. */
const deliverNext = Effect.fnUntraced(function* deliverNext(delivery: SecurityAlertDelivery) {
  const email = yield* claimEmail(delivery, yield* Clock.currentTimeMillis);
  if (Option.isSome(email)) {
    yield* sendEmail(email.value);
  }
  return Option.isSome(email);
});

/** A transaction can commit its events after later ones, so each run also reads the minutes before it again. */
const OVERLAP = Duration.toMillis('10 minutes');

export interface SecurityAlertWorkerSettings {
  readonly delivery: SecurityAlertDelivery;
  readonly limits: SecurityAlertThresholds;
  /** How far back the first run after a start reads. What was already raised is not raised again. */
  readonly restartLookback: Duration.Duration;
}

/**
 * One run: judge what happened since the last one, record it, and send what is due if there is a recipient.
 * `judgedUntil` is the host's, empty at its start.
 */
export const runSecurityAlerts = Effect.fn('SecurityAlerts.run')(function* run(
  judgedUntil: Ref.Ref<Option.Option<number>>,
  { delivery, limits, restartLookback }: SecurityAlertWorkerSettings,
) {
  const { recipient } = yield* SecurityAlertMailer;
  const sends = recipient === 'configured';
  const now = yield* Clock.currentTimeMillis;
  const since = Option.match(yield* Ref.get(judgedUntil), {
    onNone: () => now - Duration.toMillis(restartLookback),
    onSome: (until) => until - OVERLAP,
  });
  const raised = yield* findSuspicions({ since, until: now }, limits).pipe(
    Effect.flatMap((findings) => raiseAlerts(findings, { now, sends })),
  );
  yield* Ref.set(judgedUntil, Option.some(now));
  yield* sends ? deliverNext(delivery).pipe(Effect.repeat({ while: (sent) => sent })) : withholdAlerts;
  return raised;
});
