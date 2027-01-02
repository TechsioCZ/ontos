import { Array as Arr, DateTime, Duration, Effect } from 'effect';

import type { SecurityAlertDelivery, SecurityAlertThresholds } from './configuration.ts';
import { readAccountNames } from './db/evidence.ts';
import type { SecurityRange } from './db/evidence.ts';
import { SEVERITY_RANK } from './finding.ts';
import type { SecurityAlertSeverity, SecurityFinding } from './finding.ts';
import { isCovered, nextEmailAt } from './db/store.ts';
import { findSuspicions } from './worker.ts';

const DAY = Duration.toMillis('1 day');

/** As the live worker records them: a finding an earlier alert covers only extends that alert. */
const record = (alerts: readonly SecurityFinding[], finding: SecurityFinding) => {
  const index = alerts.findIndex((alert) => isCovered(alert, finding));
  const earlier = alerts[index];
  return earlier === undefined
    ? [...alerts, finding]
    : alerts.with(index, {
        ...earlier,
        eventCount: Math.max(earlier.eventCount, finding.eventCount),
        lastAt: Math.max(earlier.lastAt, finding.lastAt),
      });
};

/**
 * The alerts a past range would have raised, judged one day at a time so no statement scans the whole history. It calls
 * no writer and no mailer.
 */
export const replaySecurityAlerts = Effect.fn('SecurityAlerts.replay')(function* replay(
  { since, until }: SecurityRange,
  limits: SecurityAlertThresholds,
) {
  const days = Arr.makeBy(Math.max(1, Math.ceil((until - since) / DAY)), (day) => since + day * DAY);
  const findings = yield* Effect.forEach(
    days,
    (from) => findSuspicions({ since: from, until: Math.min(from + DAY, until) }, limits),
    { concurrency: 1 },
  );
  return Arr.reduce(findings.flat(), Arr.empty<SecurityFinding>(), record).toSorted(
    (left, right) => left.firstAt - right.firstAt,
  );
});

/** The e-mails these alerts make before the hourly limit, by the live rules of who waits for what. */
const emailsOf = (alerts: readonly SecurityFinding[], delivery: Pick<SecurityAlertDelivery, 'followUp'>) => {
  const mailed = new Map<string, { readonly at: number; readonly severity: SecurityAlertSeverity }>();
  const sentAt = new Set<number>();
  for (const { firstAt, incident, learning, quiet, severity } of alerts) {
    const last = mailed.get(incident);
    const at =
      last === undefined || SEVERITY_RANK[severity] > SEVERITY_RANK[last.severity]
        ? firstAt
        : Math.max(firstAt, nextEmailAt(last.at, severity, delivery));
    if (!learning && !quiet && (last === undefined || at > last.at)) {
      mailed.set(incident, { at, severity });
      sentAt.add(at);
    }
  }
  return sentAt.size;
};

export const replayLines = Effect.fn('SecurityAlerts.replayLines')(function* lines(
  alerts: readonly SecurityFinding[],
  delivery: Pick<SecurityAlertDelivery, 'followUp'>,
) {
  const names = yield* readAccountNames(
    Arr.dedupe(alerts.flatMap(({ accountId }) => (accountId === null ? [] : [accountId]))),
  );
  const ruleLines = Object.entries(Arr.groupBy(alerts, ({ rule }) => rule)).map(([rule, ofRule]) => {
    const learning = ofRule.filter((alert) => alert.learning).length;
    const quiet = ofRule.filter((alert) => alert.quiet && !alert.learning).length;
    return `${rule}: ${String(ofRule.length - learning - quiet)} to send, ${String(learning)} while learning, ${String(quiet)} quiet`;
  });
  return [
    ...alerts.map(({ accountId, details, eventCount, firstAt, learning, quiet, rule, severity }) =>
      [
        DateTime.formatIso(DateTime.makeUnsafe(firstAt)),
        ...(learning ? ['learning'] : []),
        ...(quiet ? ['quiet'] : []),
        severity,
        rule,
        accountId === null ? 'account unknown' : (names.get(accountId) ?? accountId),
        `events=${String(eventCount)}`,
        ...Object.entries(details).map(([name, value]) => `${name}=${String(value)}`),
      ].join('  '),
    ),
    ...ruleLines,
    `${String(alerts.length)} alerts, about ${String(emailsOf(alerts, delivery))} e-mails before the hourly limit. Nothing was written or sent.`,
  ];
});
