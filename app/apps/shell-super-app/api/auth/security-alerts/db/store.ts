import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { Array as Arr, DateTime, Duration, Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { SecurityAlertDelivery } from '../configuration.ts';
import { SecurityAlertDatabase } from './database.ts';
import type { SecurityAlertExecutor } from './database.ts';
import { coveredMillis, SECURITY_ALERT_SEVERITIES, SEVERITY_RANK } from '../finding.ts';
import type { SecurityAlertSeverity, SecurityFinding } from '../finding.ts';
import { securityAlerts } from '../../db/schema.ts';

type Transaction = Parameters<Parameters<SecurityAlertExecutor['transaction']>[0]>[0];
export type SecurityAlert = typeof securityAlerts.$inferSelect;

const HOUR = Duration.toMillis('1 hour');
/** A day in Prague lasts up to 25 hours, so this covers every e-mail an account may still be waiting after. */
const MAILED_DAYS = Duration.toMillis('26 hours');
const date = (millis: number) => DateTime.toDateUtc(DateTime.makeUnsafe(millis));
const withIds = (alerts: readonly Pick<SecurityAlert, 'id'>[]) =>
  inArray(
    securityAlerts.id,
    alerts.map(({ id }) => id),
  );

/** Two hosts can overlap during a deploy; one at a time raises alerts and hands out e-mails. */
const takeTurn = (transaction: Transaction) =>
  transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended('auth.security_alerts', 0))`, 'objects');

type Coverage = Pick<SecurityFinding, 'firstAt' | 'lastAt' | 'rule' | 'subject'>;
/** Whether an earlier alert already tells this story, so the finding extends it instead of raising another. */
export const isCovered = (alert: Coverage, finding: Coverage) =>
  alert.rule === finding.rule &&
  alert.subject === finding.subject &&
  finding.firstAt <= alert.lastAt + coveredMillis(finding.rule) &&
  alert.firstAt <= finding.lastAt + coveredMillis(finding.rule);

interface Recording {
  readonly now: number;
  /** Whether anyone is configured to receive e-mail. */
  readonly sends: boolean;
}
const stateOf = ({ learning, quiet }: SecurityFinding, sends: boolean) => {
  if (learning || quiet) {
    return learning ? 'learning' : 'quiet';
  }
  return sends ? 'pending' : 'not_configured';
};

const recordFinding = Effect.fnUntraced(function* recordFinding(
  transaction: Transaction,
  finding: SecurityFinding,
  { now, sends }: Recording,
) {
  const covered = coveredMillis(finding.rule);
  const [earlier] = yield* transaction
    .select()
    .from(securityAlerts)
    .where(
      and(
        eq(securityAlerts.rule, finding.rule),
        eq(securityAlerts.subject, finding.subject),
        gte(securityAlerts.lastEventAt, date(finding.firstAt - covered)),
        lte(securityAlerts.firstEventAt, date(finding.lastAt + covered)),
      ),
    )
    .orderBy(desc(securityAlerts.lastEventAt))
    .limit(1);
  if (earlier === undefined) {
    return yield* transaction
      .insert(securityAlerts)
      .values({
        accountId: finding.accountId,
        deliveryState: stateOf(finding, sends),
        details: finding.details,
        eventCount: finding.eventCount,
        firstEventAt: date(finding.firstAt),
        incident: finding.incident,
        lastEventAt: date(finding.lastAt),
        raisedAt: date(now),
        rule: finding.rule,
        severity: finding.severity,
        subject: finding.subject,
      })
      .returning();
  }
  if (finding.lastAt > earlier.lastEventAt.getTime() || finding.eventCount > earlier.eventCount) {
    yield* transaction
      .update(securityAlerts)
      .set({
        eventCount: Math.max(finding.eventCount, earlier.eventCount),
        lastEventAt: date(Math.max(finding.lastAt, earlier.lastEventAt.getTime())),
      })
      .where(eq(securityAlerts.id, earlier.id));
  }
  return [];
});

/** Records each finding once, however often its events are evaluated, and returns the alerts that are new. */
export const raiseAlerts = Effect.fn('SecurityAlerts.raise')(function* raise(
  findings: readonly SecurityFinding[],
  recording: Recording,
) {
  if (findings.length === 0) {
    return [];
  }
  const database = yield* SecurityAlertDatabase;
  return yield* database.transaction((transaction) =>
    takeTurn(transaction).pipe(
      Effect.andThen(
        Effect.forEach(findings, (finding) => recordFinding(transaction, finding, recording), { concurrency: 1 }),
      ),
      Effect.map(Arr.flatten),
    ),
  );
});

/** Without a recipient nothing waits: alerts raised so far stay recorded and are never sent later. */
export const withholdAlerts = SecurityAlertDatabase.pipe(
  Effect.flatMap((database) =>
    database
      .update(securityAlerts)
      .set({ deliveryState: 'not_configured' })
      .where(inArray(securityAlerts.deliveryState, ['pending', 'sending', 'suppressed'])),
  ),
);

type EmailKind = NonNullable<SecurityAlert['deliveryKind']>;
export interface ClaimedEmail {
  readonly alerts: readonly SecurityAlert[];
  readonly deliveryId: string;
  readonly kind: EmailKind;
}

const LONGEST_RETRY_MINUTES = 60;
/** Also the time an interrupted attempt is given before another one takes over. */
const retryAfter = (attempts: number) =>
  Duration.toMillis(Duration.minutes(Math.min(5 * 2 ** (attempts - 1), LONGEST_RETRY_MINUTES)));

const claimAlerts = (
  transaction: Transaction,
  alerts: readonly SecurityAlert[],
  { kind, now }: { readonly kind: EmailKind; readonly now: number },
) => {
  const deliveryId = SecureRandom.uuidV4Unsafe();
  return transaction
    .update(securityAlerts)
    .set({
      claimedAt: date(now),
      deliveryAttempts: 1,
      deliveryId,
      deliveryKind: kind,
      deliveryState: 'sending',
      retryAt: date(now + retryAfter(1)),
    })
    .where(withIds(alerts))
    .pipe(Effect.as(Option.some<ClaimedEmail>({ alerts, deliveryId, kind })));
};

/** An e-mail that failed, or whose sender stopped before it could say so. It keeps its ID. */
const claimRetry = Effect.fnUntraced(function* claimRetry(transaction: Transaction, now: number) {
  const [due] = yield* transaction
    .select()
    .from(securityAlerts)
    .where(
      and(
        eq(securityAlerts.deliveryState, 'sending'),
        isNotNull(securityAlerts.deliveryId),
        lte(securityAlerts.retryAt, date(now)),
      ),
    )
    .orderBy(asc(securityAlerts.retryAt))
    .limit(1);
  if (due === undefined || due.deliveryId === null) {
    return Option.none<ClaimedEmail>();
  }
  const attempts = due.deliveryAttempts + 1;
  const alerts = yield* transaction
    .update(securityAlerts)
    .set({ deliveryAttempts: attempts, retryAt: date(now + retryAfter(attempts)) })
    .where(eq(securityAlerts.deliveryId, due.deliveryId))
    .returning();
  return Option.some<ClaimedEmail>({ alerts, deliveryId: due.deliveryId, kind: due.deliveryKind ?? 'incident' });
});

type Ranked = Pick<SecurityAlert, 'severity'>;
const rank = (alerts: readonly Ranked[]) => Math.max(...alerts.map(({ severity }) => SEVERITY_RANK[severity]));

const PRAGUE = DateTime.zoneMakeNamedUnsafe('Europe/Prague');
const nextDay = (millis: number) =>
  DateTime.makeUnsafe(millis).pipe(
    DateTime.setZone(PRAGUE),
    DateTime.startOf('day'),
    DateTime.add({ days: 1 }),
    DateTime.toEpochMillis,
  );
/** When an incident that was mailed at `mailedAt` may be mailed again, by how serious the new alerts are. */
export const nextEmailAt = (
  mailedAt: number,
  severity: SecurityAlertSeverity,
  { followUp }: Pick<SecurityAlertDelivery, 'followUp'>,
) => {
  if (severity === 'medium') {
    return nextDay(mailedAt);
  }
  return mailedAt + Duration.toMillis(followUp) / (severity === 'critical' ? 4 : 1);
};
const worstOf = (alerts: readonly Ranked[]): SecurityAlertSeverity =>
  SECURITY_ALERT_SEVERITIES[rank(alerts)] ?? 'critical';
const raisedFirst = (alerts: readonly SecurityAlert[]) => Math.min(...alerts.map(({ raisedAt }) => raisedAt.getTime()));
const claimedAfter = (alerts: readonly SecurityAlert[], millis: number) =>
  alerts.filter(({ claimedAt }) => claimedAt !== null && claimedAt.getTime() > millis);

/** Which waiting incident goes next, worst first, and which ones the hourly limit sets aside. */
const planIncidents = (
  pending: readonly SecurityAlert[],
  mailed: readonly SecurityAlert[],
  delivery: SecurityAlertDelivery,
  now: number,
) => {
  const { emailsPerHour, reservedForCritical, settle } = delivery;
  const used = new Set(
    claimedAfter(mailed, now - HOUR).flatMap(({ deliveryId, deliveryKind }) =>
      deliveryKind === 'incident' ? [deliveryId] : [],
    ),
  ).size;
  const limitOf = (incident: readonly SecurityAlert[]) =>
    rank(incident) === SEVERITY_RANK.critical ? emailsPerHour : emailsPerHour - reservedForCritical;
  const due = Object.values(Arr.groupBy(pending, ({ incident }) => incident))
    .filter((incident) => {
      const severity = worstOf(incident);
      const isWaiting = mailed.some(
        (alert) =>
          alert.incident === incident[0].incident &&
          alert.claimedAt !== null &&
          SEVERITY_RANK[alert.severity] >= SEVERITY_RANK[severity] &&
          nextEmailAt(alert.claimedAt.getTime(), severity, delivery) > now,
      );
      return raisedFirst(incident) <= now - Duration.toMillis(settle) && !isWaiting;
    })
    .toSorted((left, right) => rank(right) - rank(left) || raisedFirst(left) - raisedFirst(right));
  const first = due.find((incident) => used < limitOf(incident));
  return {
    // What only asks for a check goes out together, whomever it is about.
    next: Option.fromUndefinedOr(first !== undefined && worstOf(first) === 'medium' ? due.flat() : first),
    overLimit: due.filter((incident) => used >= limitOf(incident)).flat(),
  };
};

const claimNew = Effect.fnUntraced(function* claimNew(
  transaction: Transaction,
  delivery: SecurityAlertDelivery,
  now: number,
) {
  const [mailed, waiting] = yield* Effect.all(
    [
      transaction
        .select()
        .from(securityAlerts)
        .where(gt(securityAlerts.claimedAt, date(now - Math.max(MAILED_DAYS, Duration.toMillis(delivery.followUp))))),
      transaction
        .select()
        .from(securityAlerts)
        .where(inArray(securityAlerts.deliveryState, ['pending', 'suppressed']))
        .orderBy(asc(securityAlerts.raisedAt), asc(securityAlerts.firstEventAt)),
    ],
    { concurrency: 1 },
  );
  const { next, overLimit } = planIncidents(
    waiting.filter(({ deliveryState }) => deliveryState === 'pending'),
    mailed,
    delivery,
    now,
  );
  if (overLimit.length > 0) {
    yield* transaction.update(securityAlerts).set({ deliveryState: 'suppressed' }).where(withIds(overLimit));
  }
  if (Option.isSome(next)) {
    return yield* claimAlerts(transaction, next.value, { kind: 'incident', now });
  }
  const suppressed = [...waiting.filter(({ deliveryState }) => deliveryState === 'suppressed'), ...overLimit];
  const summarized = claimedAfter(mailed, now - HOUR).some(({ deliveryKind }) => deliveryKind === 'summary');
  return suppressed.length === 0 || summarized
    ? Option.none<ClaimedEmail>()
    : yield* claimAlerts(transaction, suppressed, { kind: 'summary', now });
});

/**
 * Hands out the next e-mail, one per incident. Past the hourly limit an incident is set aside, and one summary an hour
 * says so. The claim commits before the e-mail leaves, and its result after: a crash between the two sends it again.
 */
export const claimEmail = Effect.fn('SecurityAlerts.claim')(function* claim(
  delivery: SecurityAlertDelivery,
  now: number,
) {
  const database = yield* SecurityAlertDatabase;
  return yield* database.transaction((transaction) =>
    takeTurn(transaction).pipe(
      Effect.andThen(claimRetry(transaction, now)),
      Effect.flatMap((retry) => (Option.isSome(retry) ? Effect.succeed(retry) : claimNew(transaction, delivery, now))),
    ),
  );
});

export const confirmEmail = Effect.fn('SecurityAlerts.confirm')(function* confirm(deliveryId: string, now: number) {
  const database = yield* SecurityAlertDatabase;
  yield* database
    .update(securityAlerts)
    .set({ deliveryState: 'sent', sentAt: date(now) })
    .where(eq(securityAlerts.deliveryId, deliveryId));
});
