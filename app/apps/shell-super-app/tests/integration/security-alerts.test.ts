import { loadDatabaseConnectionPair } from '@app/core-runtime';
import type { RequestEvidence } from '@app/core-runtime/http/request-evidence';
import { and, eq, gte, sql } from 'drizzle-orm';
import {
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Order,
  Redacted,
  Ref,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { account, securityAlerts, staffSecurityEvents, user } from '../../api/auth/db/schema.ts';
import { auditStaffSignIn } from '../../api/auth/db/staff-security-events.ts';
import { InvalidCredentialsError } from '../../api/auth/errors.ts';
import type { securityAlertThresholds } from '../../api/auth/security-alerts/configuration.ts';
import { SecurityAlertDatabase } from '../../api/auth/security-alerts/db/database.ts';
import { SECURITY_ALERT_IDENTITY } from '../../api/auth/security-alerts/login.ts';
import { SecurityAlertMailer, securityAlertRecipient } from '../../api/auth/security-alerts/mailer.ts';
import type { SecurityAlertMessage } from '../../api/auth/security-alerts/mailer.ts';
import { SecurityAlertNotSent } from '../../api/auth/security-alerts/not-sent-error.ts';
import type { SeenClient } from '../../api/auth/security-alerts/db/observations.ts';
import { replayLines, replaySecurityAlerts } from '../../api/auth/security-alerts/replay.ts';
import { findSuspicions, runSecurityAlerts } from '../../api/auth/security-alerts/worker.ts';
import { SecurityAlertDatabaseOnOwnLoginLive } from '../../../../scripts/postgres/security-alert-database.mts';
import { provisionSecurityAlertLogin } from '../../../../scripts/postgres/security-alert-login.mts';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const LIMITS: Effect.Success<typeof securityAlertThresholds> = {
  automatedSignIns: 3,
  credentialChanges: 1,
  customerDetails: 100,
  customerRecords: 1000,
  disabledRules: [],
  downloadedFiles: 20,
  endedSessionAccounts: 2,
  endedSessions: 25,
  endedSessionsOutsideApp: 5,
  exportedRecords: 1,
  failedAccountsPerSource: 5,
  failedSignIns: 10,
  failureWindowMinutes: 15,
  historyDays: 30,
  historyFactor: 3,
  learningDays: 14,
  lostEvidence: 1,
  quietAccounts: [],
  refusedKeys: 20,
  refusedSessions: 1000,
  sharedAddressDevices: 5,
  truncations: 1,
};
/** One address stands for an office proxy that thousands of unrelated visitors share. */
const PROXY = '192.0.2.10';
const uuid = () => SecureRandom.uuidV4Unsafe();

const client = (device: string | null, overrides: Partial<SeenClient> = {}): SeenClient => ({
  address: PROXY,
  browser: 'Chrome/140',
  deviceId: device,
  fingerprint: 'build-a',
  kind: 'browser',
  platform: 'Windows',
  ...overrides,
});
/** A null kind stands for evidence version 1, which every rule still reads. */
const evidenceOf = (seen: SeenClient | null, more: Partial<RequestEvidenceV2> = {}): RequestEvidence | null => {
  if (seen === null) {
    return null;
  }
  const details = {
    acceptLanguage: null,
    browser: seen.browser,
    clientHints: {},
    deviceId: seen.deviceId,
    fetchMetadata: {},
    fingerprint: seen.fingerprint,
    forwardedFor: [],
    method: 'POST',
    path: '/test',
    peerIp: null,
    platform: seen.platform,
    realIp: seen.address,
    refererPath: null,
    requestId: more.requestId ?? uuid(),
    userAgent: null,
  };
  return seen.kind === null
    ? { ...details, version: 1 }
    : {
        ...details,
        accept: null,
        acceptEncoding: null,
        clientKind: seen.kind,
        clientReason: 'test',
        headerFingerprint: 'headers',
        httpVersion: null,
        sdk: null,
        ...more,
        version: 2,
      };
};
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const timestamp = (millis: number) => DateTime.toDateUtc(DateTime.makeUnsafe(millis));

type RequestEvidenceV2 = Extract<RequestEvidence, { readonly version: 2 }>;
type EventInput = Partial<Omit<typeof staffSecurityEvents.$inferInsert, 'occurredAt' | 'requestEvidence'>> & {
  readonly at: number;
  readonly evidence?: Partial<RequestEvidenceV2>;
  readonly from?: SeenClient | null;
  readonly kind: (typeof staffSecurityEvents.$inferInsert)['kind'];
};
interface AccessInput {
  readonly at: number;
  readonly from?: SeenClient | null;
  readonly key?: string;
  readonly kind?: 'download' | 'export' | 'list' | 'read';
  readonly method?: string;
  readonly module?: string;
  readonly principalId?: string;
  readonly query?: string;
  readonly records?: number;
  readonly reference?: string;
  readonly session?: string;
  readonly target?: string;
}

/**
 * Evidence written straight into the real tables in a far future no other test uses, read back under the alert
 * worker's own login. Everything is removed again.
 */
const securityWorld = Effect.gen(function* securityEvidenceWorld() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = (yield* makeAuthDatabase(connections.admin)).executor;
  const runtime = (yield* makeAuthDatabase(connections.runtime)).executor;
  const password = uuid();
  const { role } = SECURITY_ALERT_IDENTITY;
  // The role stays when another database of the cluster still grants it something; it can do nothing here any more.
  yield* Effect.addFinalizer(() =>
    admin
      .execute(sql.raw(`drop owned by ${role}`), 'objects')
      .pipe(Effect.orDie, Effect.andThen(admin.execute(sql.raw(`drop role ${role}`), 'objects')), Effect.ignore),
  );
  yield* provisionSecurityAlertLogin(Redacted.make(password)).pipe(
    Effect.provideService(Reactivity.Reactivity, yield* Reactivity.make),
  );
  const configuration = ConfigProvider.fromUnknown({
    DATABASE_URL: connections.runtime.connectionString,
    SECURITY_ALERT_DATABASE_PASSWORD: password,
  });
  const alertDatabase = yield* Layer.build(
    SecurityAlertDatabaseOnOwnLoginLive.pipe(Layer.provide(ConfigProvider.layer(configuration))),
  );
  const worker = Context.get(alertDatabase, SecurityAlertDatabase);
  const start = Date.UTC(2040, 0, 10, 9);
  const tenantId = uuid();
  const principalId = uuid();
  const users: string[] = [];
  const clean = Effect.gen(function* removeEvidence() {
    yield* admin.delete(securityAlerts);
    yield* admin.execute(
      sql`delete from auth.staff_security_events where occurred_at < '2001-01-01' or occurred_at > '2039-01-01'`,
      'objects',
    );
    yield* admin.execute(sql`delete from core.data_access_events where tenant_id = ${tenantId}::uuid`, 'objects');
    yield* admin.execute(sql`delete from core.action_invocations where tenant_id = ${tenantId}::uuid`, 'objects');
    yield* admin.execute(sql`delete from core.principals where tenant_id = ${tenantId}::uuid`, 'objects');
    yield* admin.execute(sql`delete from core.tenants where tenant_id = ${tenantId}::uuid`, 'objects');
    for (const id of users) {
      yield* admin.execute(sql`delete from auth."user" where id = ${id}`, 'objects');
    }
  }).pipe(Effect.orDie);
  yield* clean;
  yield* Effect.addFinalizer(() => clean);

  const event = ({ at, evidence, from = null, ...values }: EventInput) =>
    admin.insert(staffSecurityEvents).values({
      databaseRole: values.kind.startsWith('sign_') || values.kind === 'access_refused' ? null : 'ontos_runtime',
      ...values,
      occurredAt: timestamp(at),
      requestEvidence: evidenceOf(from, evidence),
    });
  const signIn = (userId: string, from: SeenClient, at: number, more: Partial<EventInput> = {}) =>
    event({ at, from, kind: 'sign_in_succeeded', sessionId: uuid(), userId, ...more });
  const principal = (kind: 'human' | 'integration') => {
    const id = uuid();
    return admin
      .execute(
        sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
          values (${id}::uuid, ${tenantId}::uuid, ${kind}, 'Test', 'active')`,
        'objects',
      )
      .pipe(Effect.as(id));
  };
  const access = (input: AccessInput) =>
    admin.execute(
      sql`insert into core.data_access_events (tenant_id, principal_id, auth_method, auth_context_ref, access_kind,
          serving_module_key, target_module_key, target_resource_type, target_resource_id, query_hash, result_count,
          evidence_policy_key, evidence_capture_mode, occurred_at, outcome, outcome_stage, outcome_code, request_evidence)
        values (${tenantId}::uuid, ${input.principalId ?? principalId}::uuid, ${input.method ?? 'session'},
          ${input.reference ?? `better-auth-session:${input.session ?? ''}`}, ${input.kind ?? 'list'},
          ${input.module ?? 'party.registry'}, ${input.module ?? 'party.registry'}, 'party', ${input.target ?? null},
          ${input.query ?? null}, ${input.records ?? 0}, ${input.key ?? 'party.registry.api.customer-list.evidence.v2'},
          'metadata_only', to_timestamp(${input.at / 1000}::float8), 'allowed', 'execution', 'ok',
          ${input.from === undefined ? null : encodeJson(evidenceOf(input.from))}::jsonb)`,
      'objects',
    );
  const newAccount = Effect.gen(function* createAccount() {
    const id = uuid();
    users.push(id);
    yield* admin.insert(user).values({ email: `${id}@example.test`, id, name: 'Test' });
    return id;
  });

  yield* admin.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenantId}::uuid, ${tenantId}, 'Test', 'active', 'cs')`,
    'objects',
  );
  yield* admin.execute(
    sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values (${principalId}::uuid, ${tenantId}::uuid, 'human', 'Test', 'active')`,
    'objects',
  );
  // The trail began long ago, so nothing is still being learned unless a test says so.
  yield* signIn('first-user', client('first-device'), Date.UTC(2000, 0, 1));

  const find = (overrides: Partial<typeof LIMITS> = {}, until = start + DAY / 2) =>
    findSuspicions({ since: start - MINUTE, until }, { ...LIMITS, ...overrides }).pipe(
      Effect.provideContext(alertDatabase),
    );
  const rules = find().pipe(Effect.map((findings) => findings.map(({ rule, severity }) => `${rule} ${severity}`)));
  return {
    access,
    account: newAccount,
    admin,
    alertDatabase,
    event,
    find,
    principal,
    rules,
    runtime,
    signIn,
    start,
    worker,
  };
});

const range = (length: number) => Array.from({ length }, (_, index) => index);

it.live('reports a password change, and one made outside the application as critical', () =>
  Effect.gen(function* credentials() {
    const { event, find, start } = yield* securityWorld;
    yield* event({ at: start, from: client('d1'), kind: 'credential_changed', userId: 'u1' });
    yield* event({
      at: start + 1,
      databaseApplication: 'ontos-stage-accounts-bootstrap',
      kind: 'credential_created',
      userId: 'u2',
    });
    for (const index of range(40)) {
      const byRole = { databaseApplication: 'psql', databaseRole: 'postgres' };
      yield* event({ at: start + index * 1000, kind: 'credential_changed', userId: `sql-${String(index)}`, ...byRole });
    }
    // The application's login without a request and without a tool's name is SQL too.
    yield* event({ at: start - 1000, kind: 'credential_removed', userId: 'u3' });

    const findings = yield* find();
    expect(
      findings.map(({ accountId, eventCount, rule, severity }) => [rule, severity, accountId, eventCount]),
    ).toEqual([
      ['credential-change', 'medium', 'u1', 1],
      ['credential-change', 'medium', 'u2', 1],
      ['credential-change-outside-app', 'critical', 'u3', 1],
      ['credential-change-outside-app', 'critical', null, 40],
    ]);
    expect(findings[3]?.details).toMatchObject({ accounts: 40, databaseApplication: 'psql', databaseRole: 'postgres' });
  }).pipe(Effect.scoped),
);

it.live('tells one story of a password set by invitation, however many sessions it ended', () =>
  Effect.gen(function* invitation() {
    const { event, find, signIn, start } = yield* securityWorld;
    const accepted = { evidence: { requestId: 'invitation' }, from: client('d1') };
    yield* event({ ...accepted, at: start, kind: 'credential_changed', userId: 'invited' });
    for (const index of range(40)) {
      // Their own sessions, and those they had opened as somebody else.
      yield* event({ ...accepted, at: start + 1, kind: 'session_deleted', userId: `as-${String(index % 4)}` });
    }
    const tool = { at: start, databaseApplication: 'ontos-stage-accounts-bootstrap' };
    for (const index of range(30)) {
      yield* event({ ...tool, kind: 'session_deleted', userId: `tool-${String(index % 3)}` });
    }
    for (const index of range(3)) {
      yield* event({ ...tool, at: start + index + 1, kind: 'credential_changed', userId: `tool-${String(index)}` });
    }
    const findings = yield* find();
    expect(findings.map(({ accountId, details, rule }) => [rule, accountId, details.endedSessions])).toEqual([
      ['credential-change', 'invited', 40],
      ['credential-change', 'tool-0', 10],
      ['credential-change', 'tool-1', 10],
      ['credential-change', 'tool-2', 10],
    ]);

    // A device that first appeared today changes the password: more serious than the owner's own.
    yield* signIn('robbed', client('own'), start - 30 * DAY);
    yield* signIn('robbed', client('thief'), start);
    yield* event({ at: start + MINUTE, from: client('thief'), kind: 'credential_changed', userId: 'robbed' });
    const robbed = (yield* find()).filter(({ accountId }) => accountId === 'robbed');
    expect(robbed.map(({ rule, severity }) => [rule, severity])).toEqual([
      ['credential-change', 'high'],
      ['new-device', 'medium'],
    ]);
  }).pipe(Effect.scoped),
);

it.live('reports refused keys and dead sessions by what each sample stands for', () =>
  Effect.gen(function* refusals() {
    const { event, find, start } = yield* securityWorld;
    const refuse = (failureCode: string, at: number, from: SeenClient, evidence: Partial<RequestEvidenceV2> = {}) =>
      event({ at, evidence, failureCode, from, kind: 'access_refused' });
    const script = client(null, { browser: null, fingerprint: 'script', kind: 'api', platform: null });
    for (const index of range(14)) {
      const at = start + index * MINUTE;
      // An open tab asking on after its session ended, negotiation, and strangers with one old key each.
      yield* refuse('session_refused', at, client('tab'), { suppressedCount: 40 });
      yield* refuse('mcp_refused', at, script, { suppressedCount: 500 });
      yield* refuse('api_key_unauthorized', at, script, { suppressedCount: 500 });
      yield* refuse('api_key_expired', at, { ...script, fingerprint: `old-${String(index)}` });
    }
    expect(yield* find()).toEqual([]);

    yield* refuse('api_key_unknown', start, script);
    yield* refuse('api_key_unknown', start + MINUTE, script, { suppressedCount: 30 });
    yield* refuse('session_refused', start, client('hammer'), { suppressedCount: 1200 });
    yield* refuse('api_key_unknown', start + 2 * MINUTE, client('other'), { overflowCount: 400 });
    const findings = yield* find();
    expect(
      findings.map(({ details, eventCount, rule, severity }) => [rule, severity, eventCount, details.refusals]),
    ).toEqual([
      ['refused-access-burst', 'medium', 32, ['api_key_unknown']],
      ['refused-access-burst', 'medium', 1201, ['session_refused']],
      ['refused-access-burst', 'high', 400, ['api_key_unknown']],
    ]);
  }).pipe(Effect.scoped),
);

it.live('keeps quiet accounts out of the post, but never a critical alert', () =>
  Effect.gen(function* quietAccounts() {
    const { event, find, signIn, start } = yield* securityWorld;
    yield* signIn('tester', client('known'), start - DAY, { subjectDigest: 'tester' });
    yield* signIn('tester', client('private-window'), start);
    yield* event({ at: start, databaseRole: 'postgres', kind: 'credential_changed', userId: 'tester' });
    yield* event({ at: start, from: client('d'), kind: 'credential_changed', userId: 'person' });
    const findings = yield* find({ quietAccounts: ['tester'] });
    expect(findings.map(({ accountId, quiet, rule }) => [rule, accountId, quiet])).toEqual([
      ['credential-change', 'person', false],
      ['credential-change-outside-app', 'tester', false],
      ['new-device', 'tester', true],
    ]);
  }).pipe(Effect.scoped),
);

it.live('reports sessions ended in bulk and an erased table, not ordinary endings', () =>
  Effect.gen(function* endings() {
    const { event, rules, start } = yield* securityWorld;
    for (const index of range(30)) {
      // One person ending their own sessions, a cleanup, and a few people signing out.
      yield* event({
        at: start + index,
        from: client('d1'),
        initiatorUserId: 'own',
        kind: 'session_deleted',
        userId: 'own',
      });
      yield* event({ at: start + index, kind: 'session_expired', userId: `u${String(index)}` });
    }
    for (const index of range(20)) {
      const userId = `leaver-${String(index)}`;
      yield* event({ at: start + index, from: client('d2'), initiatorUserId: userId, kind: 'session_deleted', userId });
    }
    expect(yield* rules).toEqual([]);

    for (const index of range(30)) {
      const userId = `victim-${String(index % 3)}`;
      yield* event({
        at: start + index,
        from: client('d3'),
        initiatorUserId: 'admin',
        kind: 'session_deleted',
        userId,
      });
    }
    expect(yield* rules).toEqual(['sessions-ended-in-bulk high']);

    for (const index of range(5)) {
      yield* event({ at: start + index, databaseRole: 'postgres', kind: 'session_deleted', userId: 'victim' });
    }
    yield* event({ at: start, databaseRole: 'postgres', kind: 'sessions_truncated' });
    expect((yield* rules).toSorted(Order.String)).toEqual([
      'auth-table-truncated critical',
      'sessions-ended-in-bulk critical',
      'sessions-ended-in-bulk high',
    ]);
  }).pipe(Effect.scoped),
);

it.live('knows the devices of an account and stays quiet about them', () =>
  Effect.gen(function* knownDevices() {
    const { rules, signIn, start } = yield* securityWorld;
    const before = start - 5 * DAY;
    // A shared account on two known devices, both behind the proxy.
    yield* signIn('shared', client('front-desk'), before);
    yield* signIn('shared', client('back-office', { browser: 'Firefox/130' }), before);
    yield* signIn('shared', client('front-desk'), start);
    yield* signIn('shared', client('back-office', { browser: 'Firefox/130' }), start);
    // A browser update, and another address.
    yield* signIn('updated', client('laptop', { kind: null }), before);
    yield* signIn(
      'updated',
      client('laptop', { address: '198.51.100.7', browser: 'Chrome/141', fingerprint: 'build-b' }),
      start,
    );
    // A first visit has no device yet; the browser and system are the usual ones.
    yield* signIn('first-visit', client('desktop'), before);
    yield* signIn('first-visit', client(null), start);
    // The first sign-in of a new account has nothing to compare with.
    yield* signIn('newcomer', client('new-laptop'), start);
    // Test automation starts from an empty headless browser every time.
    for (const run of ['run-1', 'run-2', 'run-3']) {
      yield* signIn('robot', client(run, { browser: 'HeadlessChrome/140', platform: 'Linux' }), before);
    }
    yield* signIn('robot', client('run-4', { browser: 'HeadlessChrome/140', platform: 'Linux' }), start);
    expect(yield* rules).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('reports a device the account never used, whatever its address, and only records it while learning', () =>
  Effect.gen(function* newDevices() {
    const { find, signIn, start } = yield* securityWorld;
    for (const userId of ['a', 'b', 'c', 'd']) {
      yield* signIn(userId, client(`known-${userId}`), start - 5 * DAY);
    }
    // The known address does not clear it.
    yield* signIn('a', client('thief'), start);
    yield* signIn('b', client('thief', { browser: 'Firefox/130', platform: 'Linux' }), start + 1000);
    // A script that sends no device cookie, and a headless browser on an account that never used one.
    yield* signIn('c', client(null, { browser: null, platform: null }), start + 2000);
    yield* signIn('d', client('bot', { browser: 'HeadlessChrome/140', platform: 'Linux' }), start + 3000);
    const findings = yield* find();
    expect(findings.map(({ accountId, learning, rule, severity }) => [accountId, rule, severity, learning])).toEqual([
      ['a', 'new-device', 'medium', false],
      ['b', 'new-device', 'high', false],
      ['c', 'new-device', 'high', false],
      ['d', 'new-device', 'high', false],
    ]);
    expect(findings[0]?.details).toMatchObject({ address: PROXY, addressShared: true });
    expect((yield* find({ learningDays: 20_000 })).map(({ learning }) => learning)).toEqual([true, true, true, true]);
    expect(yield* find({ disabledRules: ['new-device'] })).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('reports a session used from a second device or browser, not its updates or its end', () =>
  Effect.gen(function* movedSessions() {
    const { access, event, find, signIn, start } = yield* securityWorld;
    const open = (session: string, from = client('own')) =>
      signIn(`user-of-${session}`, from, start, { sessionId: session });
    const calm = { moved: uuid(), race: uuid(), revoked: uuid(), update: uuid() };
    yield* open(calm.update);
    yield* access({ at: start + MINUTE, from: client('own', { browser: 'Chrome/141' }), session: calm.update });
    yield* open(calm.moved);
    yield* access({ at: start + MINUTE, from: client('own', { address: '198.51.100.9' }), session: calm.moved });
    yield* access({ at: start + MINUTE, from: client('own', { platform: 'Linux' }), session: calm.moved });
    yield* open(calm.race, client('first-tab'));
    yield* access({ at: start + 1000, from: client('second-tab'), session: calm.race });
    yield* open(calm.revoked);
    yield* access({ at: start + MINUTE, from: client('own'), session: calm.revoked });
    yield* event({
      at: start + MINUTE,
      from: client('admin'),
      kind: 'session_deleted',
      sessionId: calm.revoked,
      userId: 'x',
    });
    expect(yield* find()).toEqual([]);

    const stolen = uuid();
    yield* open(stolen);
    yield* access({ at: start + 30 * MINUTE, from: client('thief'), session: stolen });
    const nameless = uuid();
    yield* open(nameless, client(null));
    yield* access({
      at: start + MINUTE,
      from: client(null, { browser: 'Firefox/130', platform: 'Linux' }),
      session: nameless,
    });
    const findings = yield* find();
    expect(findings.map(({ rule }) => rule)).toEqual(['session-moved', 'session-moved']);
    expect(new Set(findings.map(({ accountId }) => accountId))).toEqual(
      new Set([`user-of-${stolen}`, `user-of-${nameless}`]),
    );
  }).pipe(Effect.scoped),
);

it.live('reports guessed passwords for one account and from one source, never for a shared address', () =>
  Effect.gen(function* failures() {
    const { event, find, rules, signIn, start } = yield* securityWorld;
    const fail = (subjectDigest: string, at: number, from = client('d1'), failureCode = 'InvalidCredentialsError') =>
      event({ at, failureCode, from, kind: 'sign_in_failed', subjectDigest });
    for (const index of range(9)) {
      yield* fail('forgetful', start + index * MINUTE);
    }
    for (const index of range(30)) {
      // An outage, and thirty strangers behind the proxy mistyping once.
      yield* fail('outage', start + index, client('d2'), 'AuthenticationUnavailableError');
      yield* fail(`stranger-${String(index)}`, start + index, client(null, { fingerprint: `build-${String(index)}` }));
    }
    expect(yield* rules).toEqual([]);

    yield* signIn('victim', client('usual'), start - DAY, { subjectDigest: 'guessed' });
    for (const index of range(12)) {
      yield* fail('guessed', start + index * 1000, client('attacker'), index > 4 ? 'StaffSignInThrottled' : undefined);
    }
    yield* signIn('victim', client('usual'), start + MINUTE, { subjectDigest: 'guessed' });
    for (const index of range(5)) {
      yield* fail(`leaked-${String(index)}`, start + index, client(null, { browser: null, fingerprint: 'script' }));
    }
    const findings = yield* find();
    expect(findings.map(({ accountId, rule, severity }) => [rule, severity, accountId])).toEqual([
      ['failed-sign-ins-account', 'medium', 'victim'],
      ['failed-sign-ins-account', 'high', 'victim'],
      ['failed-sign-ins-source', 'high', null],
    ]);
    expect(findings[2]?.details.accounts).toBe(5);
  }).pipe(Effect.scoped),
);

it.live('reports an export by a person and a machine’s first one, not its schedule', () =>
  Effect.gen(function* exports() {
    const { access, find, principal, signIn, start } = yield* securityWorld;
    const scheduled = yield* principal('integration');
    const newMachine = yield* principal('integration');
    const exported = {
      key: 'party.registry.api.customer-profile-export.evidence.v2',
      kind: 'read' as const,
      records: 40,
    };
    const byMachine = { ...exported, method: 'api_key' };
    yield* access({ ...byMachine, at: start - DAY, principalId: scheduled, reference: 'key:1' });
    yield* access({ ...byMachine, at: start, principalId: scheduled, reference: 'key:2' });
    yield* access({ ...exported, at: start, module: 'catalog', session: uuid() });
    yield* access({ ...exported, at: start, records: 0, session: uuid() });
    expect(yield* find()).toEqual([]);

    const session = uuid();
    yield* signIn('clerk', client('office'), start, { sessionId: session });
    yield* access({ ...exported, at: start + MINUTE, session });
    yield* access({ ...exported, at: start + 2 * MINUTE, session });
    yield* access({ ...byMachine, at: start + 3 * MINUTE, principalId: newMachine, reference: 'key:3' });
    const findings = yield* find();
    expect(findings.map(({ accountId, details, rule }) => [rule, accountId, details.customerRecords])).toEqual([
      ['personal-data-export', 'clerk', 80],
      ['personal-data-export', null, 40],
    ]);
    // The sign-in of the session says from where.
    expect(findings[0]?.details).toMatchObject({ browser: 'Chrome/140', deviceId: 'office' });
  }).pipe(Effect.scoped),
);

it.live('compares customer reads with what the account usually reads', () =>
  Effect.gen(function* customerReads() {
    const { access, find, principal, signIn, start } = yield* securityWorld;
    const history = Effect.fnUntraced(function* history(principalId: string, records: number) {
      for (const day of range(6)) {
        yield* access({ at: start - (day + 1) * DAY, principalId, records, session: uuid() });
      }
    });
    const heavy = yield* principal('human');
    yield* history(heavy, 1500);
    yield* access({ at: start, principalId: heavy, records: 2000, session: uuid() });
    // A list that refreshes itself is one list.
    const idle = yield* principal('human');
    const idleSession = uuid();
    for (const index of range(50)) {
      yield* access({
        at: start + index * MINUTE,
        principalId: idle,
        query: 'same',
        records: 50,
        session: idleSession,
      });
    }
    const newcomer = yield* principal('human');
    yield* access({ at: start, principalId: newcomer, records: 1200, session: uuid() });
    expect(yield* find()).toEqual([]);

    const calm = yield* principal('human');
    yield* history(calm, 100);
    const session = uuid();
    yield* signIn('copier', client('desk'), start, { sessionId: session });
    for (const index of range(120)) {
      const target = `party-${String(index)}`;
      yield* access({ at: start + index * 1000, kind: 'read', principalId: calm, records: 1, session, target });
    }
    for (const index of range(25)) {
      const query = `page-${String(index)}`;
      yield* access({ at: start + index * 1000, principalId: calm, query, records: 50, session });
    }
    const findings = yield* find();
    expect(findings).toMatchObject([
      {
        accountId: 'copier',
        details: { customerDetails: 120, customerRecords: 1250, usualCustomerRecords: 100 },
        rule: 'unusual-customer-reads',
        severity: 'high',
      },
    ]);
    expect((yield* find({ learningDays: 20_000 })).map(({ learning }) => learning)).toEqual([true]);
  }).pipe(Effect.scoped),
);

const settings = {
  delivery: {
    emailsPerHour: 3,
    followUp: Duration.minutes(30),
    reservedForCritical: 1,
    settle: Duration.minutes(2),
  },
  limits: LIMITS,
  restartLookback: Duration.hours(24),
};

/** The worker at a chosen time, with a mail provider that only remembers. Each `start` is a new process. */
const office = Effect.gen(function* alertOffice() {
  const world = yield* securityWorld;
  const live = yield* Clock.Clock;
  const time = { now: world.start };
  const clock: Clock.Clock = Object.assign(Object.create(live), {
    currentTimeMillis: Effect.sync(() => time.now),
    currentTimeMillisUnsafe: () => time.now,
  });
  const sent: (SecurityAlertMessage & { readonly deliveryId: string })[] = [];
  const provider = { broken: false };
  const send = (deliveryId: string, message: SecurityAlertMessage) =>
    Effect.suspend(() => {
      sent.push({ ...message, deliveryId });
      return provider.broken ? Effect.fail(new SecurityAlertNotSent({ reason: 'provider_unavailable' })) : Effect.void;
    });
  const startWorker = Effect.fnUntraced(function* startWorker(recipient: 'configured' | 'missing' = 'configured') {
    const judgedUntil = yield* Ref.make(Option.none<number>());
    const services = Context.add(world.alertDatabase, SecurityAlertMailer, { recipient, send });
    return (at: number) =>
      Effect.sync(() => {
        time.now = at;
      }).pipe(
        Effect.andThen(runSecurityAlerts(judgedUntil, settings)),
        Effect.provideContext(services),
        Effect.provideService(Clock.Clock, clock),
      );
  });
  const states = world.admin
    .select({ state: securityAlerts.deliveryState })
    .from(securityAlerts)
    .pipe(Effect.map((rows) => rows.map(({ state }) => state).toSorted(Order.String)));
  const newDevice = Effect.fnUntraced(function* newDevice(userId: string, at: number, from?: Partial<SeenClient>) {
    yield* world.signIn(userId, client(`known-${userId}`), at - 5 * DAY);
    yield* world.signIn(userId, client(`new-${userId}`, from), at);
  });
  return { ...world, newDevice, provider, sent, startWorker, states };
});

it.live('sends one e-mail per incident, once, also after a restart', () =>
  Effect.gen(function* once() {
    const { access, account: makeAccount, event, newDevice, sent, signIn, start, startWorker, states } = yield* office;
    const userId = yield* makeAccount;
    yield* newDevice(userId, start);
    yield* event({
      at: start + 1000,
      from: client(`known-${userId}`),
      initiatorUserId: userId,
      kind: 'credential_changed',
      userId,
    });
    const first = yield* startWorker();
    yield* first(start + MINUTE);
    expect(sent).toEqual([]);
    yield* first(start + 4 * MINUTE);
    yield* first(start + 6 * MINUTE);
    const second = yield* startWorker();
    yield* second(start + 8 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(yield* states).toEqual(['sent', 'sent']);

    expect(sent[0]?.subject).toBe(`Přihlášení z nového zařízení: ${userId}@example.test`);
    expect(sent[0]?.text.split('\n')).toEqual([
      'Někdo se přihlásil ze zařízení, které tento účet ještě nepoužil.',
      '',
      `Účet: ${userId}@example.test`,
      'Kdy: 10. ledna 2040 v 10:00',
      'Odkud: Chrome, Windows, adresa 192.0.2.10',
      'Stalo se také:',
      `- 10. 1. 10:00, Změna hesla, ${userId}@example.test`,
      '',
      'Co udělat: Zeptejte se držitele účtu, zda to byl on. Pokud ne, změňte heslo a ukončete všechna přihlášení účtu.',
    ]);

    // More to check on the same account waits for the next day; something worse does not.
    yield* event({ at: start + 9 * MINUTE, from: client(`known-${userId}`), kind: 'credential_changed', userId });
    yield* second(start + 10 * MINUTE);
    yield* second(start + 13 * 60 * MINUTE);
    expect(sent).toHaveLength(1);
    const session = uuid();
    yield* signIn(userId, client(`known-${userId}`), start, { sessionId: session });
    yield* access({ at: start + 13 * 60 * MINUTE, from: client('thief'), session });
    yield* second(start + 13 * 60 * MINUTE + 1000);
    yield* second(start + 13 * 60 * MINUTE + 4 * MINUTE);
    expect(sent[1]?.subject).toContain('Přihlášení použito na dvou zařízeních');
    expect(sent).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.live('brings what waited the next day, in one e-mail for all accounts', () =>
  Effect.gen(function* nextDay() {
    const { event, sent, start, startWorker } = yield* office;
    const run = yield* startWorker();
    const change = (userId: string, at: number) => event({ at, from: client('d'), kind: 'credential_changed', userId });
    yield* change('a', start);
    yield* change('b', start);
    yield* run(start + MINUTE);
    yield* run(start + 4 * MINUTE);
    expect(sent.map(({ subject }) => subject)).toEqual(['Ke kontrole v OntOS, počet událostí: 2']);
    yield* change('a', start + 60 * MINUTE);
    yield* change('b', start + 60 * MINUTE);
    yield* run(start + 61 * MINUTE);
    // 23:55 and 00:05 in Prague.
    yield* run(start + 835 * MINUTE);
    expect(sent).toHaveLength(1);
    yield* run(start + 845 * MINUTE);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text.split('\n')).toHaveLength(6);
  }).pipe(Effect.scoped),
);

it.live('tries a failed or interrupted e-mail again under the same ID', () =>
  Effect.gen(function* retried() {
    const { newDevice, provider, sent, start, startWorker, states } = yield* office;
    yield* newDevice('a', start);
    provider.broken = true;
    const first = yield* startWorker();
    yield* first(start + MINUTE);
    yield* first(start + 4 * MINUTE);
    yield* first(start + 5 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(yield* states).toEqual(['sending']);
    // The process that claimed the e-mail is gone; the next one takes over once the claim is due.
    provider.broken = false;
    const second = yield* startWorker();
    yield* second(start + 10 * MINUTE);
    yield* second(start + 30 * MINUTE);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.deliveryId).toBe(sent[0]?.deliveryId);
    expect(yield* states).toEqual(['sent']);
  }).pipe(Effect.scoped),
);

it.live('limits the e-mails of an hour, keeps room for a critical one and sums up the rest', () =>
  Effect.gen(function* limited() {
    const { event, newDevice, sent, start, startWorker, states } = yield* office;
    for (const userId of ['a', 'b', 'c', 'd', 'e']) {
      yield* newDevice(userId, start, { browser: 'Firefox/130', platform: 'Linux' });
    }
    const run = yield* startWorker();
    yield* run(start + MINUTE);
    yield* run(start + 4 * MINUTE);
    expect(sent.map(({ subject }) => subject.split(':')[0])).toEqual([
      'Přihlášení z nového zařízení',
      'Přihlášení z nového zařízení',
      'Další bezpečnostní upozornění',
    ]);
    yield* event({ at: start + 5 * MINUTE, databaseRole: 'postgres', kind: 'credentials_truncated' });
    yield* newDevice('f', start + 5 * MINUTE, { browser: 'Firefox/130', platform: 'Linux' });
    yield* run(start + 6 * MINUTE);
    yield* run(start + 9 * MINUTE);
    expect(sent).toHaveLength(4);
    expect(sent[3]?.subject).toBe('Smazána všechna přihlášení nebo hesla');
    expect((yield* states).filter((state) => state === 'suppressed')).toHaveLength(1);
    // The next summary waits for its hour.
    yield* run(start + 70 * MINUTE);
    expect(sent[4]?.subject).toBe('Další bezpečnostní upozornění: 1');
    expect(sent).toHaveLength(5);
  }).pipe(Effect.scoped),
);

const recipientOf = (value: string) =>
  securityAlertRecipient
    .parse(ConfigProvider.fromUnknown({ ONTOS_SECURITY_ALERT_RECIPIENT: value }, { preserveEmptyStrings: true }))
    .pipe(Effect.map(({ kind }) => kind));

it.live('records without a recipient and never sends those alerts later', () =>
  Effect.gen(function* withoutRecipient() {
    const { newDevice, sent, start, startWorker, states } = yield* office;
    yield* newDevice('a', start);
    const silent = yield* startWorker('missing');
    yield* silent(start + MINUTE);
    expect(yield* states).toEqual(['not_configured']);
    const configured = yield* startWorker();
    yield* configured(start + 5 * MINUTE);
    yield* configured(start + 10 * MINUTE);
    expect(sent).toEqual([]);

    expect(yield* recipientOf(' owner@alerts.test ')).toBe('configured');
    expect(yield* recipientOf('')).toBe('missing');
    for (const several of ['a@alerts.test,b@alerts.test', 'a@alerts.test b@alerts.test', 'Owner <a@alerts.test>']) {
      expect(yield* recipientOf(several)).toBe('invalid');
    }
  }).pipe(Effect.scoped),
);

it.live('replays a past range without writing or sending', () =>
  Effect.gen(function* replayed() {
    const { alertDatabase, newDevice, sent, start, states } = yield* office;
    yield* newDevice('a', start);
    yield* newDevice('b', start + 2 * DAY);
    const alerts = yield* replaySecurityAlerts({ since: start - DAY, until: start + 3 * DAY }, LIMITS).pipe(
      Effect.provideContext(alertDatabase),
    );
    expect(alerts.map(({ accountId, rule }) => [accountId, rule])).toEqual([
      ['a', 'new-device'],
      ['b', 'new-device'],
    ]);
    const lines = yield* replayLines(alerts, settings.delivery).pipe(Effect.provideContext(alertDatabase));
    expect(lines.at(-1)).toBe('2 alerts, about 2 e-mails before the hourly limit. Nothing was written or sent.');
    expect(yield* states).toEqual([]);
    expect(sent).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live('marks the trail once it can be written again after a loss', () =>
  Effect.gen(function* lostEvidence() {
    const { admin, runtime } = yield* securityWorld;
    const started = DateTime.toDateUtc(yield* DateTime.now);
    // Another suite can lose an event too, so only this test's own marks count.
    const marks = and(
      eq(staffSecurityEvents.kind, 'audit_evidence_lost'),
      gte(staffSecurityEvents.occurredAt, started),
    );
    const digest = uuid();
    yield* Effect.addFinalizer(() => admin.delete(staffSecurityEvents).where(marks).pipe(Effect.orDie));
    const allow = admin.execute(sql`grant insert on auth.staff_security_events to ontos_runtime`, 'objects');
    yield* Effect.addFinalizer(() => allow.pipe(Effect.orDie));
    yield* admin.execute(sql`revoke insert on auth.staff_security_events from ontos_runtime`, 'objects');
    const refused = Effect.fail(new InvalidCredentialsError()).pipe(auditStaffSignIn(runtime, digest), Effect.flip);
    yield* refused;
    yield* refused;
    expect(yield* admin.$count(staffSecurityEvents, marks)).toBe(0);
    yield* allow;
    yield* Effect.sleep('7 seconds');
    expect(yield* admin.$count(staffSecurityEvents, marks)).toBe(1);
  }).pipe(Effect.scoped),
);

it.live('sees a real password change made by SQL, and reads and writes nothing beyond its grants', () =>
  Effect.gen(function* rights() {
    const { account: makeAccount, admin, alertDatabase, runtime, worker } = yield* securityWorld;
    const userId = yield* makeAccount;
    yield* Effect.addFinalizer(() =>
      admin.delete(staffSecurityEvents).where(eq(staffSecurityEvents.userId, userId)).pipe(Effect.orDie),
    );
    yield* admin.insert(account).values({
      accountId: userId,
      id: uuid(),
      password: 'first',
      providerId: 'credential',
      updatedAt: sql`now()`,
      userId,
    });
    yield* admin.update(account).set({ password: 'second' }).where(eq(account.userId, userId));
    const now = yield* Clock.currentTimeMillis;
    const judgedUntil = yield* Ref.make(Option.none<number>());
    const silent = Context.add(alertDatabase, SecurityAlertMailer, { recipient: 'missing', send: () => Effect.void });
    const run = runSecurityAlerts(judgedUntil, { ...settings, restartLookback: Duration.minutes(1) }).pipe(
      Effect.provideContext(silent),
    );
    yield* run;
    yield* run;
    // The administrator's login also changed other accounts lately; all of it is one alert.
    const alerts = yield* worker.select().from(securityAlerts).where(eq(securityAlerts.severity, 'critical'));
    expect(alerts.map(({ rule }) => rule)).toContain('credential-change-outside-app');
    expect(alerts[0]?.raisedAt.getTime()).toBeGreaterThanOrEqual(now - MINUTE);

    const denied = [
      runtime.select({ id: securityAlerts.id }).from(securityAlerts).pipe(Effect.asVoid, Effect.exit),
      runtime.update(securityAlerts).set({ deliveryState: 'sent' }).pipe(Effect.asVoid, Effect.exit),
      worker.select({ password: account.password }).from(account).pipe(Effect.asVoid, Effect.exit),
      worker.select({ name: user.name }).from(user).pipe(Effect.asVoid, Effect.exit),
      worker.delete(staffSecurityEvents).pipe(Effect.asVoid, Effect.exit),
      worker.delete(securityAlerts).pipe(Effect.asVoid, Effect.exit),
      worker.execute(sql`select token from auth.session`, 'objects').pipe(Effect.asVoid, Effect.exit),
      worker
        .execute(sql`select evidence_payload_json from core.data_access_events`, 'objects')
        .pipe(Effect.asVoid, Effect.exit),
    ];
    for (const attempt of denied) {
      expect(Exit.isFailure(yield* attempt)).toBe(true);
    }
  }).pipe(Effect.scoped),
);
