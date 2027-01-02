import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Array as Arr, Duration, Effect, Predicate } from 'effect';

import type { SecurityAlertThresholds } from '../configuration.ts';
import { SecurityAlertDatabase } from './database.ts';
import type { SecurityAlertExecutor } from './database.ts';
import type { SecurityFinding } from '../finding.ts';
import type {
  CustomerReads,
  KnownClient,
  PersonalDataExport,
  SecurityObservations,
  SeenClient,
  SessionClient,
  TrailEvent,
} from './observations.ts';
import { SECURITY_RULE_LOOKBACK } from '../rules.ts';
import { staffSecurityEvents, user } from '../../db/schema.ts';

type SecurityEvidenceReader = Pick<SecurityAlertExecutor, 'execute'>;

export interface SecurityRange {
  readonly since: number;
  readonly until: number;
}

/** The columns of one answer, in the shape `execute` takes. */
type Row<Value> = { readonly [Column in keyof Value]: Value[Column] };

/** Owners whose records describe customers or staff. An export from any of them, or of a stored file, is reported. */
const PERSONAL_DATA_MODULES = [
  'party.registry',
  'commerce.customer-context',
  'commerce.order',
  'communications.core',
  'crm.activities',
  'demo.crm',
  'demo.merchandise',
  'demo.sales-pipeline',
  'demo.workforce',
  'privacy.core',
  'core.media',
];
/** Owners whose lists and details are customer records. `demo.merchandise` is left out: it serves products too. */
const CUSTOMER_MODULES = [
  'party.registry',
  'commerce.customer-context',
  'commerce.order',
  'communications.core',
  'crm.activities',
  'demo.crm',
];
/**
 * The events the rules know. The others are left out on purpose: `session_created` repeats a sign-in or an
 * impersonation, `session_expired` is a cleanup, `sign_out_requested` is a person leaving, and a kind added later means
 * nothing here until a rule is written for it. A sign-in refused because its password was replaced meanwhile is stored
 * as `sign_in_failed` like a wrong password, and counts as one.
 */
const JUDGED_KINDS = [
  'access_refused',
  'audit_evidence_lost',
  'credential_changed',
  'credential_created',
  'credential_removed',
  'credentials_truncated',
  'session_deleted',
  'sessions_truncated',
  'sign_in_failed',
  'sign_in_succeeded',
];
const SESSION_REF = 'better-auth-session:';

const at = (millis: number) => sql`to_timestamp(${millis / 1000}::float8)`;
const millisOf = (column: SQL | SQL.Aliased) => sql`(extract(epoch from ${column}) * 1000)::float8`;
const OCCURRED_MILLIS = millisOf(sql`occurred_at`);
const SEPARATOR = sql`, `;
const anyOf = (values: readonly string[]) =>
  sql.join([
    sql`(`,
    sql.join(
      values.map((value) => sql.param(value)),
      sql`, `,
    ),
    sql`)`,
  ]);
const arrayOf = (values: readonly string[], type: 'text' | 'uuid') =>
  sql`array[${sql.join(
    values.map((value) => sql.param(value)),
    SEPARATOR,
  )}]::${sql.raw(type)}[]`;
/** Whole days in Prague, so that one session and day gives the same totals whenever it is counted. */
const startOfDay = (millis: number) =>
  sql`(date_trunc('day', ${at(millis)} at time zone 'Europe/Prague') at time zone 'Europe/Prague')`;
const sessionOf = (reference: SQL) =>
  sql`case when starts_with(${reference}, ${SESSION_REF}) then substr(${reference}, ${SESSION_REF.length + 1}::int) end`;

const readTrail = (reader: SecurityEvidenceReader, { since, until }: SecurityRange) =>
  reader
    .execute<
      Omit<TrailEvent, 'client'> & {
        readonly address: string | null;
        readonly browser: string | null;
        readonly clientKind: SeenClient['kind'];
        readonly deviceId: string | null;
        readonly fingerprint: string | null;
        readonly fromRequest: boolean;
        readonly platform: string | null;
      }
    >(
      sql`select id::text as "id", ${OCCURRED_MILLIS} as "at", kind as "kind",
          failure_code as "failureCode", subject_digest as "subjectDigest", user_id as "userId",
          session_id as "sessionId", initiator_user_id as "initiatorUserId", database_role as "databaseRole",
          database_application as "databaseApplication", request_evidence is not null as "fromRequest",
          request_evidence ->> 'realIp' as "address", request_evidence ->> 'browser' as "browser",
          request_evidence ->> 'deviceId' as "deviceId", request_evidence ->> 'fingerprint' as "fingerprint",
          request_evidence ->> 'platform' as "platform", request_evidence ->> 'clientKind' as "clientKind",
          request_evidence ->> 'requestId' as "requestId",
          1 + coalesce((request_evidence ->> 'suppressedCount')::int, 0) as "weight",
          coalesce((request_evidence ->> 'overflowCount')::int, 0) as "overflow"
        from ${staffSecurityEvents}
        where occurred_at > ${at(since)} and occurred_at <= ${at(until)} and kind in ${anyOf(JUDGED_KINDS)}
        order by occurred_at, id`,
      'objects',
    )
    .pipe(
      Effect.map((rows) =>
        rows.map(
          ({ address, browser, clientKind, deviceId, fingerprint, fromRequest, platform, ...event }): TrailEvent => ({
            ...event,
            client: fromRequest ? { address, browser, deviceId, fingerprint, kind: clientKind, platform } : null,
          }),
        ),
      ),
    );

const readKnownClients = (reader: SecurityEvidenceReader, { since, until }: SecurityRange) =>
  reader.execute<Row<KnownClient>>(
    sql`select user_id as "userId", request_evidence ->> 'deviceId' as "deviceId",
        request_evidence ->> 'browser' as "browser", request_evidence ->> 'platform' as "platform",
        ${millisOf(sql`min(occurred_at)`)} as "firstAt"
      from ${staffSecurityEvents}
      where kind = 'sign_in_succeeded' and request_evidence is not null and occurred_at <= ${at(until)}
        and user_id in (
          select user_id from ${staffSecurityEvents}
          where kind in ('sign_in_succeeded', 'credential_changed', 'credential_created', 'credential_removed')
            and occurred_at > ${at(since)} and occurred_at <= ${at(until)}
        )
      group by 1, 2, 3, 4`,
    'objects',
  );

const readRecordedSince = (reader: SecurityEvidenceReader) =>
  reader
    .execute<{ readonly since: number }>(
      sql`select ${OCCURRED_MILLIS} as "since" from ${staffSecurityEvents}
        where kind = 'sign_in_succeeded' and request_evidence ->> 'deviceId' is not null
        order by occurred_at limit 1`,
      'objects',
    )
    .pipe(Effect.map(([first]) => first?.since ?? null));

/**
 * The browsers of every session that acted in the range from more than one: what it did then, and its sign-in, however
 * long ago. An ended session is left out, because that evidence belongs to whoever ended it.
 */
const readSessionClients = (reader: SecurityEvidenceReader, { since, until }: SecurityRange) =>
  reader.execute<Row<SessionClient>>(
    sql`with activity as materialized (
        select session_id, device_id, browser, platform, address, first_at, last_at
        from auth.security_alert_session_clients(${at(since)}, ${at(until)})
      ), seen as (
        select * from activity
        union all
        select session_id, request_evidence ->> 'deviceId', request_evidence ->> 'browser',
          request_evidence ->> 'platform', request_evidence ->> 'realIp', occurred_at, occurred_at
        from ${staffSecurityEvents}
        where session_id in (select session_id from activity) and occurred_at <= ${at(until)}
          and kind in ('sign_in_succeeded', 'session_created') and request_evidence is not null
      ), clients as (
        select session_id as "sessionId", device_id as "deviceId", browser as "browser", platform as "platform",
          min(address) as "address", ${millisOf(sql`min(first_at)`)} as "firstAt",
          ${millisOf(sql`max(last_at)`)} as "lastAt",
          count(*) over (partition by session_id) as clients
        from seen group by session_id, 2, 3, 4
      )
      select "sessionId", "deviceId", "browser", "platform", "address", "firstAt", "lastAt"
      from clients where clients > 1`,
    'objects',
  );

interface ReadSelection {
  readonly atLeast?: Pick<SecurityAlertThresholds, 'customerDetails' | 'customerRecords'>;
  readonly principalIds?: readonly string[];
}
const readCustomerReads = (
  reader: SecurityEvidenceReader,
  { since, until }: SecurityRange,
  { atLeast, principalIds }: ReadSelection,
) => {
  const principals = principalIds === undefined ? sql`null::uuid[]` : arrayOf(principalIds, 'uuid');
  const enough =
    atLeast === undefined
      ? sql`true`
      : sql`(totals.details >= ${atLeast.customerDetails} or lists.records >= ${atLeast.customerRecords})`;
  return reader.execute<Row<CustomerReads>>(
    sql`with reads as materialized (
        select tenant_id, principal_id, ${sessionOf(sql`auth_context_ref`)} as session_id,
          (occurred_at at time zone 'Europe/Prague')::date as day, occurred_at, access_kind, evidence_policy_key,
          query_hash, result_count, target_module_key, target_resource_type, target_resource_id
        from auth.security_alert_reads(
          ${startOfDay(since)}, ${at(until)}, ${arrayOf(CUSTOMER_MODULES, 'text')}, ${principals}
        )
        where access_kind in ('list', 'read', 'search') and starts_with(auth_context_ref, ${SESSION_REF})
      ), lists as (
        select tenant_id, principal_id, session_id, day, sum(records) as records from (
          select tenant_id, principal_id, session_id, day, max(result_count) as records from reads
          where access_kind in ('list', 'search')
          group by tenant_id, principal_id, session_id, day, evidence_policy_key, query_hash
        ) as pages group by tenant_id, principal_id, session_id, day
      ), totals as (
        select tenant_id, principal_id, session_id, day, min(occurred_at) as first_at, max(occurred_at) as last_at,
          count(distinct (target_module_key, target_resource_type, target_resource_id))
            filter (where access_kind = 'read' and target_resource_id is not null) as details
        from reads group by tenant_id, principal_id, session_id, day
      )
      select totals.tenant_id::text as "tenantId", totals.principal_id::text as "principalId",
        totals.session_id as "sessionId", totals.day::text as "day", totals.details::int as "details",
        coalesce(lists.records, 0)::int as "records", ${millisOf(sql`totals.first_at`)} as "firstAt",
        ${millisOf(sql`totals.last_at`)} as "lastAt"
      from totals left join lists using (tenant_id, principal_id, session_id, day)
      where totals.last_at > ${at(since)} and ${enough}`,
    'objects',
  );
};

const readExports = (
  reader: SecurityEvidenceReader,
  { since, until }: SecurityRange,
  { historyDays }: Pick<SecurityAlertThresholds, 'historyDays'>,
) =>
  reader.execute<Row<PersonalDataExport>>(
    sql`with exported as (
        select tenant_id, principal_id, auth_method, coalesce(auth_context_ref, '') as context_ref,
          evidence_policy_key, sum(result_count) as records, count(*) as events,
          min(occurred_at) as first_at, max(occurred_at) as last_at
        from auth.security_alert_reads(
          ${startOfDay(since)}, ${at(until)}, ${arrayOf(PERSONAL_DATA_MODULES, 'text')}, null::uuid[]
        )
        where serving_module_key in ${anyOf(PERSONAL_DATA_MODULES)}
          and (access_kind in ('export', 'download') or evidence_policy_key ~ '[.-]export[.-]')
        group by 1, 2, 3, 4, 5
      )
      select tenant_id::text as "tenantId", principal_id::text as "principalId", auth_method as "authMethod",
        context_ref as "contextRef", ${sessionOf(sql`context_ref`)} as "sessionId",
        evidence_policy_key as "exportKey", records::int as "records", events::int as "events",
        ${millisOf(sql`first_at`)} as "firstAt", ${millisOf(sql`last_at`)} as "lastAt",
        auth.security_alert_known_export(
          tenant_id, principal_id, evidence_policy_key, first_at, ${historyDays}::int
        ) as "repeated"
      from exported where last_at > ${at(since)} order by first_at`,
    'objects',
  );

const readAccounts = (
  reader: SecurityEvidenceReader,
  column: 'session_id' | 'subject_digest',
  keys: readonly string[],
) =>
  keys.length === 0
    ? Effect.succeed(new Map<string, string>())
    : reader
        .execute<{ readonly key: string; readonly userId: string }>(
          sql`select distinct ${sql.identifier(column)} as "key", user_id as "userId" from ${staffSecurityEvents}
            where ${sql.identifier(column)} in ${anyOf(keys)} and user_id is not null
              and kind in ('sign_in_succeeded', 'session_created')`,
          'objects',
        )
        .pipe(Effect.map((rows) => new Map(rows.map(({ key, userId }) => [key, userId]))));

const unique = (values: readonly (string | null | undefined)[]) => Arr.dedupe(values.filter(Predicate.isNotNullish));

/** Everything the rules need to judge one range. It only reads. */
export const observeSecurity = Effect.fn('SecurityAlerts.observe')(function* observe(
  range: SecurityRange,
  limits: SecurityAlertThresholds,
) {
  const reader = yield* SecurityAlertDatabase;
  const lookback = Math.max(
    Duration.toMillis(SECURITY_RULE_LOOKBACK),
    Duration.toMillis(Duration.minutes(limits.failureWindowMinutes)),
  );
  const recent = { since: range.since - lookback, until: range.until };
  const [trail, knownClients, sessionClients, exports, customerReads, recordedSince] = yield* Effect.all(
    [
      readTrail(reader, recent),
      readKnownClients(reader, recent),
      readSessionClients(reader, range),
      readExports(reader, range, limits),
      readCustomerReads(reader, range, { atLeast: limits }),
      readRecordedSince(reader),
    ],
    { concurrency: 1 },
  );
  const customerReadHistory =
    customerReads.length === 0
      ? []
      : yield* readCustomerReads(
          reader,
          { since: range.since - Duration.toMillis(Duration.days(limits.historyDays + 1)), until: range.until },
          { principalIds: unique(customerReads.map(({ principalId }) => principalId)) },
        );
  const failures = trail.filter(({ kind }) => kind === 'sign_in_failed');
  const observations: SecurityObservations = {
    accountByDigest: yield* readAccounts(
      reader,
      'subject_digest',
      unique(failures.map(({ subjectDigest }) => subjectDigest)),
    ),
    accountBySession: yield* readAccounts(
      reader,
      'session_id',
      unique([...sessionClients, ...exports, ...customerReads].map(({ sessionId }) => sessionId)),
    ),
    customerReadHistory,
    customerReads,
    exports,
    knownClients,
    recordedSince,
    sessionClients,
    trail,
  };
  return observations;
});

/** Adds what the e-mail shows but no rule needs: the sign-in of the session, and whether its address is shared. */
export const describeFindings = Effect.fn('SecurityAlerts.describe')(function* describe(
  findings: readonly SecurityFinding[],
  { historyDays, sharedAddressDevices }: SecurityAlertThresholds,
) {
  const reader = yield* SecurityAlertDatabase;
  const sessions = unique(findings.map(({ details, sessionId }) => (details.browser === undefined ? sessionId : null)));
  const signIns =
    sessions.length === 0
      ? []
      : yield* reader.execute<{
          readonly address: string | null;
          readonly browser: string | null;
          readonly deviceId: string | null;
          readonly platform: string | null;
          readonly sessionId: string;
        }>(
          sql`select distinct on (session_id) session_id as "sessionId", request_evidence ->> 'realIp' as "address",
              request_evidence ->> 'browser' as "browser", request_evidence ->> 'deviceId' as "deviceId",
              request_evidence ->> 'platform' as "platform"
            from ${staffSecurityEvents}
            where session_id in ${anyOf(sessions)} and kind in ('sign_in_succeeded', 'session_created')
              and request_evidence is not null
            order by session_id, occurred_at`,
          'objects',
        );
  const clientOf = new Map(signIns.map(({ sessionId, ...client }) => [sessionId, client]));
  const placed = findings.map((finding): SecurityFinding => {
    const client = finding.sessionId === null ? undefined : clientOf.get(finding.sessionId);
    const known = Object.fromEntries(Object.entries(client ?? {}).filter(([, value]) => value !== null));
    return { ...finding, details: { ...known, ...finding.details } };
  });
  const addresses = unique(placed.map(({ details }) => details.address));
  const shared =
    addresses.length === 0
      ? []
      : yield* reader.execute<{ readonly address: string }>(
          sql`select request_evidence ->> 'realIp' as "address" from ${staffSecurityEvents}
            where request_evidence ->> 'realIp' in ${anyOf(addresses)}
              and occurred_at > now() - make_interval(days => ${historyDays}::int)
            group by 1 having count(distinct request_evidence ->> 'deviceId') >= ${sharedAddressDevices}`,
          'objects',
        );
  const sharedAddresses = new Set(shared.map(({ address }) => address));
  return placed.map((finding): SecurityFinding =>
    finding.details.address !== undefined && sharedAddresses.has(finding.details.address)
      ? { ...finding, details: { ...finding.details, addressShared: true } }
      : finding,
  );
});

/** The sign-in address of each account, to name it in an e-mail. A deleted account has none. */
export const readAccountNames = Effect.fn('SecurityAlerts.accountNames')(function* accountNames(
  accountIds: readonly string[],
) {
  if (accountIds.length === 0) {
    return new Map<string, string>();
  }
  const reader = yield* SecurityAlertDatabase;
  const rows = yield* reader.execute<{ readonly email: string; readonly id: string }>(
    sql`select id as "id", email as "email" from ${user} where id in ${anyOf(accountIds)}`,
    'objects',
  );
  return new Map(rows.map(({ email, id }) => [id, email]));
});
