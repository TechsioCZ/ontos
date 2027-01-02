import { Array as Arr, DateTime, Duration, Number as Num, Predicate } from 'effect';

import type { SecurityAlertThresholds } from './configuration.ts';
import type { SecurityAlertDetails, SecurityFinding } from './finding.ts';
import type {
  CustomerReads,
  KnownClient,
  SecurityObservations,
  SeenClient,
  SessionClient,
  TrailEvent,
} from './db/observations.ts';

const MINUTE = Duration.toMillis('1 minute');
const HOUR = Duration.toMillis('1 hour');
const DAY = Duration.toMillis('1 day');
/** Two tabs opened before the device cookie arrived can each be given one; the later one then stays. */
const COOKIE_RACE = 2 * MINUTE;
/** The longest a rule looks back from one event, so the trail is read from this long before the evaluated range. */
export const SECURITY_RULE_LOOKBACK = Duration.hours(1);

const APPLICATION_ROLE = 'ontos_runtime';
/** Operator tools that name their connection; they work as the application login, outside any request. */
const OPERATOR_TOOLS: ReadonlySet<string> = new Set(['ontos-stage-accounts-bootstrap']);
const FAILURES: ReadonlySet<string> = new Set(['InvalidCredentialsError', 'StaffSignInThrottled']);
const PEOPLE: ReadonlySet<string> = new Set(['session', 'support_impersonation', 'oauth_connection']);

const MOBILE_NAMES = new Map([
  ['CriOS', 'Chrome'],
  ['EdgA', 'Edg'],
  ['EdgiOS', 'Edg'],
  ['FxiOS', 'Firefox'],
]);
/** The browser without its version, so an update is the same browser. */
export const browserFamily = (browser: string | null): string | null => {
  const name = browser?.split('/', 1)[0];
  return name === undefined ? null : (MOBILE_NAMES.get(name) ?? name);
};
const isAutomated = ({ browser }: Pick<SeenClient, 'browser'>) => browserFamily(browser) === 'HeadlessChrome';
type BrowserAndSystem = Pick<SeenClient, 'browser' | 'platform'>;
const isSameKind = (left: BrowserAndSystem, right: BrowserAndSystem) =>
  browserFamily(left.browser) === browserFamily(right.browser) && left.platform === right.platform;

const groupBy = <Value>(values: readonly Value[], keyOf: (value: Value) => string | null) => {
  const groups = new Map<string, Value[]>();
  for (const value of values) {
    const key = keyOf(value);
    if (key !== null) {
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, [value]);
      } else {
        group.push(value);
      }
    }
  }
  return groups;
};

interface Burst {
  readonly minimumEvents: number;
  readonly minimumKeys?: number;
  /** What one event counts for; a sampled one stands for several. */
  readonly weightOf?: (event: TrailEvent) => number;
  readonly windowMillis: number;
}
/** The runs of time-ordered events in which some window holds enough of them; windows that overlap are one run. */
const bursts = (
  events: readonly TrailEvent[],
  { minimumEvents, minimumKeys = 1, weightOf = () => 1, windowMillis }: Burst,
  keyOf: (event: TrailEvent) => string = () => '',
): (readonly TrailEvent[])[] => {
  const runs: { end: number; start: number }[] = [];
  const inWindow = new Map<string, number>();
  let start = 0;
  let weight = 0;
  for (const [end, event] of events.entries()) {
    const key = keyOf(event);
    inWindow.set(key, (inWindow.get(key) ?? 0) + 1);
    weight += weightOf(event);
    for (
      let oldest = events[start];
      oldest !== undefined && event.at - oldest.at > windowMillis;
      oldest = events[start]
    ) {
      const oldestKey = keyOf(oldest);
      const left = (inWindow.get(oldestKey) ?? 1) - 1;
      if (left === 0) {
        inWindow.delete(oldestKey);
      } else {
        inWindow.set(oldestKey, left);
      }
      weight -= weightOf(oldest);
      start += 1;
    }
    if (weight >= minimumEvents && inWindow.size >= minimumKeys) {
      const run = runs.at(-1);
      if (run !== undefined && start <= run.end) {
        run.end = end;
      } else {
        runs.push({ end, start });
      }
    }
  }
  return runs.map((run) => events.slice(run.start, run.end + 1));
};

const spanOf = (events: readonly TrailEvent[]) => ({
  eventCount: events.length,
  firstAt: events[0]?.at ?? 0,
  lastAt: events.at(-1)?.at ?? 0,
});
const distinct = (values: readonly (string | null)[]) => new Set(values.filter((value) => value !== null));
const only = (values: ReadonlySet<string>) => (values.size === 1 ? ([...values][0] ?? null) : null);
const accountIncident = (accountId: string | null, otherwise: string) =>
  accountId === null ? otherwise : `account:${accountId}`;

/** The facts that are known; the e-mail leaves the others out. */
const known = (values: {
  readonly [Name in keyof SecurityAlertDetails]: SecurityAlertDetails[Name] | null;
}): SecurityAlertDetails =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => Predicate.isNotNullish(value)));
const clientDetails = (client: SeenClient | null | undefined) => ({
  address: client?.address ?? null,
  browser: client?.browser ?? null,
  deviceId: client?.deviceId ?? null,
  platform: client?.platform ?? null,
});
const databaseDetails = (event: TrailEvent | undefined) => ({
  databaseApplication: event?.databaseApplication ?? null,
  databaseRole: event?.databaseRole ?? null,
});
const clientKind = ({ browser, platform }: BrowserAndSystem) =>
  [browserFamily(browser) ?? '', platform ?? ''].join('/');

/** A person's change has a request behind it. Without one, or under another login, it came by SQL. */
const isOutsideApplication = ({ client, databaseApplication, databaseRole }: TrailEvent) =>
  databaseRole !== APPLICATION_ROLE || (client === null && !OPERATOR_TOOLS.has(databaseApplication ?? ''));
const connectionOf = ({ databaseApplication, databaseRole }: TrailEvent) =>
  `${databaseRole ?? ''}:${databaseApplication ?? ''}`;

/** `concerns` is the account alone unless the rule says otherwise; `judgeSecurity` decides what is quiet. */
type Judged = Omit<SecurityFinding, 'concerns' | 'quiet'> & Partial<Pick<SecurityFinding, 'concerns'>>;
type Rule = (observed: SecurityObservations, limits: SecurityAlertThresholds) => readonly Judged[];

const isLearning = (at: number, { recordedSince }: SecurityObservations, { learningDays }: SecurityAlertThresholds) =>
  recordedSince === null || at < recordedSince + learningDays * DAY;

const CREDENTIAL_EVENTS: ReadonlySet<string> = new Set([
  'credential_changed',
  'credential_created',
  'credential_removed',
]);

/** Replacing a password ends every session of the account in the same request, or the same run of an operator tool. */
const endedWith = (change: TrailEvent, trail: readonly TrailEvent[]) =>
  trail.filter(
    (event) =>
      event.kind === 'session_deleted' &&
      (change.requestId === null
        ? event.client === null &&
          event.userId === change.userId &&
          event.databaseApplication === change.databaseApplication &&
          Math.abs(event.at - change.at) <= MINUTE
        : event.requestId === change.requestId),
  );
const changesInApplication = (trail: readonly TrailEvent[]) =>
  trail.filter((event) => CREDENTIAL_EVENTS.has(event.kind) && !isOutsideApplication(event));

const credentialChanges: Rule = (observed, limits) => {
  const { knownClients, trail } = observed;
  const minimumEvents = limits.credentialChanges;
  const inApplication = groupBy(changesInApplication(trail), ({ userId }) => userId);
  const outside = groupBy(
    trail.filter((event) => CREDENTIAL_EVENTS.has(event.kind) && isOutsideApplication(event)),
    connectionOf,
  );
  /** A thief signs in and then changes the password: the device is new, while the account has older ones. */
  const isFreshDevice = ({ at, client, userId }: TrailEvent) => {
    const devices = knownClients.filter((seen) => seen.userId === userId && seen.deviceId !== null);
    const firstSeen = Math.min(
      ...devices.flatMap(({ deviceId, firstAt }) => (deviceId === client?.deviceId ? [firstAt] : [])),
    );
    return (
      !isLearning(at, observed, limits) &&
      firstSeen <= at &&
      at - firstSeen <= DAY &&
      devices.some(({ firstAt }) => firstAt < firstSeen)
    );
  };
  return [
    ...[...inApplication].flatMap(([userId, events]) =>
      bursts(events, { minimumEvents, windowMillis: HOUR })
        .flat()
        .map((event): Judged => {
          const ended = endedWith(event, trail);
          return {
            accountId: userId,
            details: known({
              ...(event.client === null ? databaseDetails(event) : clientDetails(event.client)),
              changes: [event.kind],
              endedSessions: ended.length === 0 ? null : ended.length,
              initiatorId: event.initiatorUserId,
            }),
            ...spanOf([event]),
            incident: `account:${userId}`,
            learning: false,
            rule: 'credential-change',
            sessionId: null,
            severity: isFreshDevice(event) ? 'high' : 'medium',
            subject: event.id,
          };
        }),
    ),
    ...[...outside].flatMap(([connection, events]) =>
      bursts(events, { minimumEvents, windowMillis: HOUR }).map((run): Judged => {
        const accounts = distinct(run.map(({ userId }) => userId));
        return {
          accountId: only(accounts),
          concerns: run.map(({ userId }) => userId),
          details: known({
            ...databaseDetails(run[0]),
            accounts: accounts.size,
            changes: [...distinct(run.map(({ kind }) => kind))],
          }),
          ...spanOf(run),
          incident: `database:${connection}`,
          learning: false,
          rule: 'credential-change-outside-app',
          sessionId: null,
          severity: 'critical',
          subject: connection,
        };
      }),
    ),
  ];
};

const endedSessionsFinding = (run: readonly TrailEvent[], outside: boolean, subject: string): Judged => {
  const initiatorId = outside ? null : only(distinct(run.map(({ initiatorUserId }) => initiatorUserId)));
  return {
    accountId: initiatorId,
    concerns: run.map(({ userId }) => userId),
    details: known({
      ...(outside ? databaseDetails(run[0]) : clientDetails(run[0]?.client)),
      accounts: distinct(run.map(({ userId }) => userId)).size,
      initiatorId,
    }),
    ...spanOf(run),
    incident: outside ? `database:${subject}` : accountIncident(initiatorId, 'sessions'),
    learning: false,
    rule: 'sessions-ended-in-bulk',
    sessionId: null,
    severity: outside ? 'critical' : 'high',
    subject,
  };
};

const endedSessions: Rule = ({ trail }, limits) => {
  const windowMillis = 10 * MINUTE;
  // The password change is the one alert about what it ended.
  const explained = new Set(changesInApplication(trail).flatMap((change) => endedWith(change, trail)));
  const ended = trail.filter((event) => event.kind === 'session_deleted' && !explained.has(event));
  return [
    ...[...groupBy(ended.filter(isOutsideApplication), connectionOf)].flatMap(([connection, events]) =>
      bursts(events, { minimumEvents: limits.endedSessionsOutsideApp, windowMillis }).map((run) =>
        endedSessionsFinding(run, true, connection),
      ),
    ),
    ...[
      ...groupBy(
        ended.filter((event) => !isOutsideApplication(event)),
        ({ initiatorUserId }) => `initiator:${initiatorUserId ?? ''}`,
      ),
    ].flatMap(([initiator, events]) =>
      bursts(
        events,
        { minimumEvents: limits.endedSessions, minimumKeys: limits.endedSessionAccounts, windowMillis },
        ({ userId }) => userId ?? '',
      ).map((run) => endedSessionsFinding(run, false, initiator)),
    ),
  ];
};

const truncatedTables: Rule = ({ trail }, { truncations }) =>
  bursts(
    trail.filter(({ kind }) => kind === 'sessions_truncated' || kind === 'credentials_truncated'),
    { minimumEvents: truncations, windowMillis: HOUR },
  )
    .flat()
    .map((event) => ({
      accountId: null,
      details: known({ ...databaseDetails(event), changes: [event.kind] }),
      ...spanOf([event]),
      incident: `database:${connectionOf(event)}`,
      learning: false,
      rule: 'auth-table-truncated',
      sessionId: null,
      severity: 'critical',
      subject: event.id,
    }));

/**
 * An account with no known device yet learns its first one. Without a device ID only a browser and system the account
 * never used count, because first visits, cleared cookies and API clients have none either.
 */
const newDevices: Rule = (observed, limits) => {
  const clientsOf = groupBy(observed.knownClients, ({ userId }) => userId);
  const judge = (event: TrailEvent, userId: string, client: SeenClient): Judged | null => {
    const earlier = (clientsOf.get(userId) ?? []).filter(({ firstAt }) => firstAt < event.at);
    const automated = earlier.filter(isAutomated).length >= limits.automatedSignIns;
    const familiar = earlier.some((candidate: KnownClient) => isSameKind(candidate, client));
    if (
      earlier.every(({ deviceId }) => deviceId === null) ||
      (isAutomated(client) && automated) ||
      (client.deviceId === null ? familiar : earlier.some(({ deviceId }) => deviceId === client.deviceId))
    ) {
      return null;
    }
    return {
      accountId: userId,
      details: known(clientDetails(client)),
      ...spanOf([event]),
      incident: `account:${userId}`,
      learning: isLearning(event.at, observed, limits),
      rule: 'new-device',
      sessionId: null,
      severity: familiar ? 'medium' : 'high',
      subject: [userId, client.deviceId ?? clientKind(client)].join(':'),
    };
  };
  return observed.trail.flatMap((event) =>
    event.kind === 'sign_in_succeeded' && event.userId !== null && event.client !== null
      ? (judge(event, event.userId, event.client) ?? [])
      : [],
  );
};

const isCookieRace = (first: SessionClient, later: SessionClient) =>
  isSameKind(first, later) &&
  later.firstAt - first.firstAt <= COOKIE_RACE &&
  first.lastAt <= later.firstAt + COOKIE_RACE;
const isOtherDevice = (first: SessionClient, later: SessionClient) =>
  first.deviceId !== null &&
  later.deviceId !== null &&
  first.deviceId !== later.deviceId &&
  !isCookieRace(first, later);
/** Both must differ: a desktop view on a phone changes the system alone, and an update changes the version alone. */
const isOtherBrowser = (first: SessionClient, later: SessionClient) =>
  first.browser !== null &&
  later.browser !== null &&
  first.platform !== null &&
  later.platform !== null &&
  browserFamily(first.browser) !== browserFamily(later.browser) &&
  first.platform !== later.platform;

/** One device across its rows, which an update of its browser splits. */
const sessionDevices = (clients: readonly SessionClient[]): readonly SessionClient[] =>
  [...groupBy(clients, (seen) => seen.deviceId ?? clientKind(seen)).values()]
    .flatMap((rows) => {
      const [first] = rows.toSorted((left, right) => left.firstAt - right.firstAt);
      return first === undefined ? [] : [{ ...first, lastAt: Math.max(...rows.map(({ lastAt }) => lastAt)) }];
    })
    .toSorted((left, right) => left.firstAt - right.firstAt);

const movedSessions: Rule = ({ accountBySession, sessionClients }) =>
  [...groupBy(sessionClients, ({ sessionId }) => sessionId)].flatMap(([sessionId, clients]) => {
    const [first, ...others] = sessionDevices(clients);
    return others.flatMap((later): readonly Judged[] => {
      if (first === undefined || !(isOtherDevice(first, later) || isOtherBrowser(first, later))) {
        return [];
      }
      const accountId = accountBySession.get(sessionId) ?? null;
      return [
        {
          accountId,
          details: known(clientDetails({ ...later, fingerprint: null, kind: null })),
          eventCount: 1,
          firstAt: later.firstAt,
          incident: accountIncident(accountId, `session:${sessionId}`),
          lastAt: later.lastAt,
          learning: false,
          rule: 'session-moved',
          sessionId,
          severity: 'high',
          subject: [sessionId, later.deviceId ?? clientKind(later)].join(':'),
        },
      ];
    });
  });

/** A shared address says nothing alone: the device, or the same browser build behind that address, must match too. */
const sourceOf = ({ client }: TrailEvent) => {
  if (client === null) {
    return null;
  }
  if (client.deviceId !== null) {
    return `device:${client.deviceId}`;
  }
  return client.fingerprint === null || client.address === null
    ? null
    : `browser:${client.fingerprint}@${client.address}`;
};

const failedSignIns: Rule = ({ accountByDigest, trail }, limits) => {
  const windowMillis = limits.failureWindowMinutes * MINUTE;
  const failures = trail.filter(
    ({ failureCode, kind, subjectDigest }) =>
      kind === 'sign_in_failed' && subjectDigest !== null && FAILURES.has(failureCode ?? ''),
  );
  const successes = groupBy(
    trail.filter(({ kind }) => kind === 'sign_in_succeeded'),
    ({ subjectDigest }) => subjectDigest,
  );
  const ofAccounts = [...groupBy(failures, ({ subjectDigest }) => subjectDigest)].flatMap(([digest, events]) => {
    const accountId = accountByDigest.get(digest) ?? null;
    return bursts(events, { minimumEvents: limits.failedSignIns, windowMillis }).flatMap((run) => {
      const span = spanOf(run);
      const attack: Judged = {
        accountId,
        details: known(clientDetails(run.at(-1)?.client)),
        ...span,
        incident: accountIncident(accountId, `sign-in:${digest}`),
        learning: false,
        rule: 'failed-sign-ins-account',
        sessionId: null,
        severity: 'medium',
        subject: digest,
      };
      const success = successes.get(digest)?.find(({ at }) => at >= span.lastAt && at - span.lastAt <= windowMillis);
      return success === undefined
        ? [attack]
        : [
            attack,
            {
              ...attack,
              details: known({ ...clientDetails(success.client), signedInAfter: true }),
              lastAt: success.at,
              severity: 'high' as const,
              subject: `${digest}:signed-in`,
            },
          ];
    });
  });
  const ofSources = [...groupBy(failures, sourceOf)].flatMap(([source, events]) =>
    bursts(
      events,
      { minimumEvents: 1, minimumKeys: limits.failedAccountsPerSource, windowMillis },
      ({ subjectDigest }) => subjectDigest ?? '',
    ).map((run): Judged => ({
      accountId: null,
      details: known({
        ...clientDetails(run.at(-1)?.client),
        accounts: distinct(run.map(({ subjectDigest }) => subjectDigest)).size,
      }),
      ...spanOf(run),
      incident: `source:${source}`,
      learning: false,
      rule: 'failed-sign-ins-source',
      sessionId: null,
      severity: 'high',
      subject: source,
    })),
  );
  return [...ofAccounts, ...ofSources];
};

const KEY_REFUSALS: ReadonlySet<string> = new Set([
  'api_key_expired',
  'api_key_malformed',
  'api_key_revoked',
  'api_key_unknown',
]);

const refusalFinding = (
  run: readonly TrailEvent[],
  source: string | null,
  weightOf: (event: TrailEvent) => number,
): Judged => ({
  accountId: null,
  details: known({
    ...clientDetails(source === null ? null : run.at(-1)?.client),
    refusals: [...distinct(run.map(({ failureCode }) => failureCode))],
  }),
  ...spanOf(run),
  eventCount: Num.sumAll(run.map(weightOf)),
  incident: source === null ? 'refusals' : `source:${source}`,
  learning: false,
  rule: 'refused-access-burst',
  sessionId: null,
  severity: source === null ? 'high' : 'medium',
  subject: source ?? 'many-sources',
});
const standsFor = ({ weight }: TrailEvent) => weight;
const dropped = ({ overflow }: TrailEvent) => overflow;

/**
 * Guessed or withdrawn keys, and dead sessions tried far more often than an open tab asks. Each event is a sample that
 * stands for `weight` refusals of its source. Refusals of OAuth, MCP and gateway assertions belong to normal
 * negotiation, and `api_key_refused` and `api_key_unauthorized` to a key that is known; none of them is counted.
 */
const refusedAccess: Rule = ({ trail }, limits) => {
  const windowMillis = limits.failureWindowMinutes * MINUTE;
  const refused = trail.filter(({ kind }) => kind === 'access_refused');
  const fromOneSource = (reasons: ReadonlySet<string>, minimumEvents: number) => {
    const ofReason = refused.filter(({ failureCode }) => reasons.has(failureCode ?? ''));
    return [...groupBy(ofReason, sourceOf)].flatMap(([source, events]) =>
      bursts(events, { minimumEvents, weightOf: standsFor, windowMillis }).map((run) =>
        refusalFinding(run, source, standsFor),
      ),
    );
  };
  return [
    ...fromOneSource(KEY_REFUSALS, limits.refusedKeys),
    ...fromOneSource(new Set(['session_refused']), limits.refusedSessions),
    // Rotating sources are not sampled one by one any more; their number alone is the sign.
    ...bursts(
      refused.filter((event) => dropped(event) > 0),
      { minimumEvents: limits.refusedKeys * 10, weightOf: dropped, windowMillis },
    ).map((run) => refusalFinding(run, null, dropped)),
  ];
};

/** Every export by a person. A machine exports on a schedule, so only one it never ran before stands out. */
const personalDataExports: Rule = (observed, limits) =>
  observed.exports.flatMap((exported): readonly Judged[] => {
    const machine = !PEOPLE.has(exported.authMethod);
    // Opening a stored document is a download too; only many of them in a day look like taking them away.
    const tooFew = exported.exportKey.startsWith('core.media.')
      ? exported.events < limits.downloadedFiles
      : exported.records < limits.exportedRecords;
    if (tooFew || (machine && exported.repeated)) {
      return [];
    }
    const accountId = exported.sessionId === null ? null : (observed.accountBySession.get(exported.sessionId) ?? null);
    return [
      {
        accountId,
        details: known({
          customerRecords: exported.records,
          exportKey: exported.exportKey,
          machine,
          principalId: accountId === null ? exported.principalId : null,
        }),
        eventCount: exported.events,
        firstAt: exported.firstAt,
        incident: accountIncident(accountId, `principal:${exported.principalId}`),
        lastAt: exported.lastAt,
        learning: machine && isLearning(exported.firstAt, observed, limits),
        rule: 'personal-data-export',
        sessionId: exported.sessionId,
        // What the person exported before is probably their work.
        severity: exported.repeated ? 'medium' : 'high',
        // A machine's every run has its own context; the export is the same one.
        subject: `${machine ? exported.principalId : exported.contextRef}|${exported.exportKey}`,
      },
    ];
  });

/** Too few earlier days say little about what is usual, so a newcomer is judged by a multiple of the limit itself. */
const ENOUGH_DAYS = 5;
const daysBefore = (day: string, days: number) =>
  DateTime.makeUnsafe(`${day}T00:00:00Z`).pipe(DateTime.subtract({ days }), DateTime.formatIsoDateUtc);

const unusualCustomerReads: Rule = (observed, limits) => {
  const historyOf = groupBy(observed.customerReadHistory, ({ principalId, tenantId }) => `${tenantId}:${principalId}`);
  const judge = (reads: CustomerReads): readonly Judged[] => {
    const oldest = daysBefore(reads.day, limits.historyDays);
    const history = (historyOf.get(`${reads.tenantId}:${reads.principalId}`) ?? []).filter(
      ({ day }) => day >= oldest && day < reads.day,
    );
    const knowsUsual = new Set(history.map(({ day }) => day)).size >= ENOUGH_DAYS;
    const exceeds = (value: number, limit: number, usual: number) =>
      value >= limit && value >= limits.historyFactor * (knowsUsual ? usual : limit);
    const usualRecords = Math.max(0, ...history.map(({ records }) => records));
    const usualDetails = Math.max(0, ...history.map(({ details }) => details));
    if (
      !exceeds(reads.records, limits.customerRecords, usualRecords) &&
      !exceeds(reads.details, limits.customerDetails, usualDetails)
    ) {
      return [];
    }
    const accountId = reads.sessionId === null ? null : (observed.accountBySession.get(reads.sessionId) ?? null);
    return [
      {
        accountId,
        details: known({
          customerDetails: reads.details,
          customerRecords: reads.records,
          principalId: accountId === null ? reads.principalId : null,
          usualCustomerDetails: knowsUsual ? usualDetails : null,
          usualCustomerRecords: knowsUsual ? usualRecords : null,
        }),
        eventCount: 1,
        firstAt: reads.firstAt,
        incident: accountIncident(accountId, `principal:${reads.principalId}`),
        lastAt: reads.lastAt,
        learning: isLearning(reads.lastAt, observed, limits),
        rule: 'unusual-customer-reads',
        sessionId: reads.sessionId,
        severity: 'high',
        subject: `${reads.sessionId ?? reads.principalId}:${reads.day}`,
      },
    ];
  };
  return observed.customerReads.flatMap(judge);
};

const lostEvidence: Rule = ({ trail }, { lostEvidence: minimumEvents }) =>
  bursts(
    trail.filter(({ kind }) => kind === 'audit_evidence_lost'),
    { minimumEvents, windowMillis: HOUR },
  ).map((run) => ({
    accountId: null,
    details: {},
    ...spanOf(run),
    incident: 'audit',
    learning: false,
    rule: 'audit-evidence-lost',
    sessionId: null,
    severity: 'high',
    subject: 'staff-security-events',
  }));

const RULES: readonly Rule[] = [
  credentialChanges,
  endedSessions,
  truncatedTables,
  newDevices,
  movedSessions,
  failedSignIns,
  refusedAccess,
  personalDataExports,
  unusualCustomerReads,
  lostEvidence,
];

/**
 * What looks like a stolen account or a data leak after `since`. It depends on the observations alone, so the live
 * worker and the dry run judge the same events alike.
 */
export const judgeSecurity = (
  observed: SecurityObservations,
  limits: SecurityAlertThresholds,
  since: number,
): readonly SecurityFinding[] =>
  RULES.flatMap((rule) =>
    rule(observed, limits).flatMap((judged): readonly SecurityFinding[] => {
      if (judged.lastAt <= since || limits.disabledRules.includes(judged.rule)) {
        return [];
      }
      const concerns = Arr.dedupe(judged.concerns ?? [judged.accountId]);
      const quiet =
        judged.severity !== 'critical' &&
        concerns.every((accountId) => accountId !== null && limits.quietAccounts.includes(accountId));
      return [{ ...judged, concerns, quiet }];
    }),
  );
